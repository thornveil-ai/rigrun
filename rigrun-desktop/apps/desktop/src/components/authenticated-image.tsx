// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

/**
 * An image the product renders is one the browser can fetch — FINISH.md
 * P0-241, closing P3-67 / P3-76(5) / P3-99(2).
 *
 * THE DEFECT. `/v1/files/{id}` requires a bearer token. Every image the app
 * displays after a message is sent was a bare `<img src="{backend}/v1/files/
 * {id}">`, and **an `<img>` tag cannot send an Authorization header**. Measured
 * in the packaged build: plain fetch -> 401 "Include a Bearer token in the
 * Authorization header"; identical URL with the token -> 200 image/png, 7,858
 * bytes. The file was there, the auth was correct, and the one consumer that
 * could not comply was the one the product used.
 *
 * THE REPAIR THAT WAS REFUSED, and why it matters that it was. The obvious
 * smaller diff is to add "/v1/files/" to the server's `publicPathPrefixes`.
 * That is measurably WRONG, not merely riskier, and `go-server/internal/server/
 * p0_241_files_are_not_public_test.go` is the tripwire that says so:
 * JWTAuthMiddleware answers `isPublicPath` BEFORE it parses the Authorization
 * header and stamps the request anonymous, so a public /v1/files/ makes every
 * download anonymous even when a good token is sent — and the ownership check
 * in `fileapi.handleDownloadFile` then refuses the owner their own file. The
 * 401 would have become a 404, with every stored file readable by anything that
 * could name an id as the consolation prize.
 *
 * THE REPAIR TAKEN. Fetch the bytes with the token, hand the blob to an object
 * URL, revoke it on unmount. `blob:` is ALREADY in `img-src` in both the dev
 * and the production CSP, so **this needs no CSP change at all** — which also
 * means `shell-security-controls.test.ts`'s assertion that the backend origin
 * stays out of `img-src` remains correct and is deliberately left standing.
 *
 * WHAT THIS COSTS, stated rather than hidden: one extra copy of every image in
 * renderer memory for as long as it is mounted, and a revoke lifecycle that
 * must not leak. Both are handled below; the leak is what the tests pin.
 *
 * NO FALLBACK. If the bytes cannot be fetched this renders a visible, readable
 * reason. It never silently degrades to the bare URL, because the bare URL is
 * the defect — a "fallback" here would restore exactly the broken-icon-with-no-
 * error behaviour this module exists to delete.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { apiFetchRaw, getBackendUrl } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// URL resolution — pure, and tested without React.
// ---------------------------------------------------------------------------

export type ResolvedImageSource =
  /** Already a renderable source (blob:/data:). Use it verbatim. */
  | { kind: 'direct'; url: string }
  /**
   * A backend resource. `url` is ready to hand to `apiFetchRaw` WITH
   * `baseUrl: ''` -- absolute when a backend origin is configured, and a bare
   * same-origin path when it is not.
   *
   * It is deliberately not a bare path with the default base. `apiFetchRaw`'s
   * default base is `${backend}/api/v1` (the chat-engine prefix), and files
   * live under `/v1/` -- passing "/v1/files/x" without `baseUrl: ''` requests
   * "/api/v1/v1/files/x", which 404s. `lib/download-file.ts` already had to
   * learn this; it is recorded here so the next caller does not.
   */
  | { kind: 'backend'; url: string }
  /** Nothing to render yet. */
  | { kind: 'empty' }
  /** A source we will not fetch. `reason` is shown to the user. */
  | { kind: 'refused'; reason: string };

/**
 * Decide how a `src` should be obtained.
 *
 * The rule that matters is the last one: an absolute URL whose origin is not
 * the configured backend is REFUSED rather than fetched. Without it this helper
 * would be a general-purpose credentialed fetcher pointed at whatever origin
 * appeared in a store field — i.e. it would send the user's bearer token to a
 * third party. That is a worse defect than the one being fixed.
 *
 * @param src      the value a call site was going to put in `<img src>`
 * @param backend  the configured backend origin (from getBackendUrl())
 */
export function resolveImageSource(
  src: string | null | undefined,
  backend: string,
): ResolvedImageSource {
  if (!src) return { kind: 'empty' };

  if (src.startsWith('blob:') || src.startsWith('data:')) {
    return { kind: 'direct', url: src };
  }

  // Relative path — already backend-relative by construction. Prefix the
  // configured origin when there is one; otherwise it stays same-origin, which
  // is what the browser/dev-proxy path wants.
  if (src.startsWith('/')) {
    return { kind: 'backend', url: backend ? `${backend}${src}` : src };
  }

  // Absolute. It is only fetchable if it is OUR backend.
  // `backend` is '' in the browser (same-origin via the dev rewrite), in which
  // case an absolute URL is compared against the page's own origin.
  let srcUrl: URL;
  try {
    srcUrl = new URL(src);
  } catch {
    return { kind: 'refused', reason: 'malformed-url' };
  }

  let backendOrigin: string | null = null;
  if (backend) {
    try {
      backendOrigin = new URL(backend).origin;
    } catch {
      backendOrigin = null;
    }
  } else if (typeof window !== 'undefined' && window.location?.origin) {
    backendOrigin = window.location.origin;
  }

  if (backendOrigin && srcUrl.origin === backendOrigin) {
    return { kind: 'backend', url: src };
  }

  return { kind: 'refused', reason: 'foreign-origin' };
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

export interface AuthenticatedObjectUrl {
  /** The value to put in `<img src>`, or null while loading / on failure. */
  objectUrl: string | null;
  /** True while bytes are in flight. */
  loading: boolean;
  /**
   * Why there is no image. One of the `refused` reasons above, or the message
   * from the failed fetch. Null when there is nothing wrong.
   */
  error: string | null;
}

/**
 * Fetch `src` with the caller's credentials and expose it as an object URL.
 *
 * The revoke lifecycle is the part that has to be right. Every URL this hook
 * creates is revoked when the src changes and again on unmount, and an
 * in-flight response that arrives after unmount is revoked immediately rather
 * than assigned to a dead component.
 */
export function useAuthenticatedObjectUrl(
  src: string | null | undefined,
): AuthenticatedObjectUrl {
  // The synchronous decisions are DERIVED, not stored. Writing them into state
  // from inside the effect is what `react-hooks/set-state-in-effect` objects to,
  // and the objection is right: a blob:/data: src or a refusal is a pure
  // function of the props and does not need a render pass to discover.
  const resolved = useMemo(
    () => resolveImageSource(src, getBackendUrl()),
    [src],
  );
  const url = resolved.kind === 'backend' ? resolved.url : null;

  // Only the fetch is stateful, and it carries the key it was fetched FOR.
  // Stale results are then ignored by comparison instead of being cleared with
  // a setState from the effect's cleanup -- same reason as above.
  const [fetched, setFetched] = useState<{
    for: string;
    url: string | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (url === null) return;

    let alive = true;
    let created: string | null = null;
    const controller = new AbortController();

    // baseUrl: '' — `url` is already complete. See ResolvedImageSource above.
    apiFetchRaw(url, { method: 'GET', baseUrl: '', signal: controller.signal })
      .then((res) => res.blob())
      .then((blob) => {
        const objUrl = URL.createObjectURL(blob);
        if (!alive) {
          // Arrived after unmount. Revoke instead of leaking.
          URL.revokeObjectURL(objUrl);
          return;
        }
        created = objUrl;
        setFetched({ for: url, url: objUrl, error: null });
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setFetched({
          for: url,
          url: null,
          error: e instanceof Error ? e.message : String(e),
        });
      });

    return () => {
      alive = false;
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [url]);

  const current = fetched && fetched.for === url ? fetched : null;

  if (resolved.kind === 'direct') {
    // Not ours to revoke -- the caller owns that blob's lifetime.
    return { objectUrl: resolved.url, loading: false, error: null };
  }
  if (resolved.kind === 'refused') {
    return { objectUrl: null, loading: false, error: resolved.reason };
  }
  if (resolved.kind === 'empty') {
    return { objectUrl: null, loading: false, error: null };
  }
  return {
    objectUrl: current?.url ?? null,
    loading: current === null,
    error: current?.error ?? null,
  };
}

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

export type AuthenticatedImageProps = Omit<
  React.ImgHTMLAttributes<HTMLImageElement>,
  'src'
> & {
  /** Backend URL or path, a blob:/data: URL, or null. */
  src: string | null | undefined;
  /** Required: this is an image, and a broken one must still be describable. */
  alt: string;
};

/**
 * A drop-in `<img>` for anything served by the RigRun backend.
 *
 * While loading it renders an `<img>` with no `src` so layout does not jump;
 * on failure it renders a readable reason in place of the image, because the
 * defect this component exists to fix presented as a broken icon and total
 * silence.
 */
export const AuthenticatedImage = React.forwardRef<
  HTMLImageElement,
  AuthenticatedImageProps
>(function AuthenticatedImage({ src, alt, className, style, ...rest }, ref) {
  const { objectUrl, loading, error } = useAuthenticatedObjectUrl(src);
  const { t } = useTranslation('chat');

  if (error) {
    return (
      <div
        role="alert"
        data-testid="authenticated-image-error"
        className={className}
        style={{
          ...style,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '8px 10px',
          borderRadius: 6,
          fontSize: 11,
          lineHeight: 1.4,
          textAlign: 'center',
          backgroundColor: 'var(--c-bg-surface)',
          color: 'var(--c-danger)',
        }}
      >
        {error === 'foreign-origin'
          ? t('image.refusedForeignOrigin')
          : error === 'malformed-url'
            ? t('image.refusedMalformedUrl')
            : t('image.loadFailed', { reason: error })}
      </div>
    );
  }

  return (
    // This IS the replacement for next/image here: the bytes are fetched with
    // the user's bearer token and handed over as an object URL, which no image
    // loader can do.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      {...rest}
      alt={alt}
      className={className}
      style={style}
      // While loading there is deliberately no `src` attribute at all: an
      // empty string is a request for the current document in several
      // browsers, which is how a "loading" placeholder becomes a second
      // page load.
      {...(objectUrl ? { src: objectUrl } : {})}
      data-loading={loading ? 'true' : undefined}
      data-testid="authenticated-image"
    />
  );
});
