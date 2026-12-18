// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

/**
 * FINISH.md P0-271 — an in-app PDF preview, rendered to `<canvas>` by pdf.js.
 *
 * OWNER DECISION TAKEN 2026-09-21 (Jesse): ADOPT pdf.js. Apache-2.0, no
 * runtime dependencies of its own, and — the reason it is cheap — it needs no
 * iframe, no `frame-src` change and no Electron `plugins` flag.
 *
 * WHAT IT REPLACES, and the refusal was in good order. `content-panel-file.tsx`
 * used to render a `pdf-preview-unavailable` note, because the `<iframe>` that
 * was there could never have worked: `frame-src 'none'` in the shipped policy,
 * and an `<iframe>` can no more send a bearer token than an `<img>` could.
 * P0-249 then MEASURED the proposed repair and refused it — `frame-src blob:`
 * WEDGES the main process in real Electron 40 with `plugins` either way, and
 * the frame becomes a download this app installs no handler for. That refusal
 * stands; this route is the one it named as relaxing nothing.
 *
 * THREE THINGS THIS DOES THAT THE IFRAME COULD NOT
 *
 *   1. The bytes are fetched WITH the user's credentials, by
 *      `useAuthenticatedPdfBytes` below, which is `useAuthenticatedObjectUrl`'s
 *      sibling and shares its origin refusal: an absolute URL that is not the
 *      configured backend is not fetched, because a general-purpose
 *      credentialed fetcher pointed at a store field sends the bearer token to
 *      a stranger (P0-241).
 *   2. `isEvalSupported: false`. The production CSP has NO `'unsafe-eval'` and
 *      that is not being spent here. pdf.js uses `eval` for some font
 *      programs when allowed; told not to, it takes its slower interpreted
 *      path instead of throwing in a way nobody sees.
 *   3. The worker, the standard fonts and the CMaps are STATIC FILES under the
 *      export (`/pdfjs/...`), staged by `scripts/copy-pdfjs-assets.mjs`. They
 *      are same-origin, so `worker-src` (-> `child-src` -> `default-src 'self'
 *      app:`) and `connect-src 'self' app:` already cover them. No policy
 *      change, and `shell-security-controls.test.ts`'s "keeps the sinks shut"
 *      assertion is untouched.
 *
 * WHAT IT DOES NOT DO, said here rather than discovered later:
 *   - no text selection layer, no search, no annotations. A rendered page is
 *     an image; the Download button is still the route to a real reader, and
 *     it is still in the header.
 *   - encrypted PDFs that need a password are REFUSED with a reason. pdf.js
 *     can prompt; a prompt for a password is a credential surface and it is
 *     not being added on the way past.
 *   - pages render at a fixed scale against the container width. There is no
 *     zoom control yet.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetchRaw, getBackendUrl } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import { resolveImageSource } from '@/components/authenticated-image';

/** Where `scripts/copy-pdfjs-assets.mjs` stages the runtime assets. */
export const PDFJS_ASSET_BASE = '/pdfjs/';
export const PDFJS_WORKER_SRC = `${PDFJS_ASSET_BASE}pdf.worker.min.mjs`;
export const PDFJS_STANDARD_FONTS = `${PDFJS_ASSET_BASE}standard_fonts/`;
export const PDFJS_CMAPS = `${PDFJS_ASSET_BASE}cmaps/`;

/**
 * The options every `getDocument` call in this product uses.
 *
 * Exported so a test can assert them without rendering React: the two that
 * matter are security decisions rather than tuning, and a silent change to
 * either is the kind of regression no screenshot shows.
 */
export const PDF_DOCUMENT_OPTIONS = {
  /** No `'unsafe-eval'` in the production CSP, and none is being asked for. */
  isEvalSupported: false,
  /** The base-14 fonts. Without this, glyphs go missing and pdf.js warns. */
  standardFontDataUrl: PDFJS_STANDARD_FONTS,
  /** CID maps, for CJK and complex-script documents. */
  cMapUrl: PDFJS_CMAPS,
  cMapPacked: true,
} as const;

/** How many pages are rendered. A 900-page PDF is not a preview. */
export const PDF_PREVIEW_PAGE_LIMIT = 25;

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

export interface PdfBytes {
  data: Uint8Array | null;
  loading: boolean;
  /** A reason, never a silent empty panel. */
  error: string | null;
  /**
   * The raw `content-type` the backend served these bytes with.
   *
   * FINISH.md P0-3023. Kept because the panel's Download button now writes
   * THESE bytes instead of fetching the file a second time, and P0-363's
   * rule is that the served type outranks whatever the caller asserts. Drop
   * this field and the save falls back to the caller's `mimeType`, which is
   * the assertion-over-measurement shape P0-363 exists to stop.
   */
  contentType: string | null;
}

/**
 * Fetch a backend PDF with the caller's credentials as raw bytes.
 *
 * Deliberately NOT an object URL. pdf.js would then fetch the `blob:` itself,
 * which adds a second CSP surface (`connect-src blob:`) for no gain — the
 * bytes are already in the renderer by then.
 */
export function useAuthenticatedPdfBytes(src: string | null | undefined): PdfBytes {
  const resolved = useMemo(() => resolveImageSource(src, getBackendUrl()), [src]);
  const url = resolved.kind === 'backend' ? resolved.url : null;

  const [fetched, setFetched] = useState<{
    for: string;
    data: Uint8Array | null;
    error: string | null;
    contentType: string | null;
  } | null>(null);

  useEffect(() => {
    if (url === null) return;
    let alive = true;
    const controller = new AbortController();

    apiFetchRaw(url, { method: 'GET', baseUrl: '', signal: controller.signal })
      .then(async (res) => {
        // FINISH.md P0-3023. This used to go straight to `arrayBuffer()`.
        // A 404 has a body, so the error page was stored AS THE PDF: the
        // panel then reported whatever pdf.js says about malformed input
        // -- 'Invalid PDF structure' -- for a file that simply was not
        // there. It only became load-bearing when Download started writing
        // these bytes, at which point an unchecked status would have
        // written an error page to disk under the .pdf name the user
        // asked for.
        if (!res.ok) {
          throw new Error(`Preview failed (${res.status})`);
        }
        return {
          buf: await res.arrayBuffer(),
          contentType: res.headers.get('content-type'),
        };
      })
      .then(({ buf, contentType }) => {
        if (!alive) return;
        setFetched({ for: url, data: new Uint8Array(buf), error: null, contentType });
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setFetched({
          for: url,
          data: null,
          error: e instanceof Error ? e.message : String(e),
          contentType: null,
        });
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [url]);

  if (resolved.kind === 'refused') {
    return { data: null, loading: false, error: resolved.reason, contentType: null };
  }
  if (resolved.kind === 'empty' || resolved.kind === 'direct') {
    // `direct` is a blob:/data: source, which this panel never produces. It is
    // not silently downgraded to "loading forever".
    return {
      data: null,
      loading: false,
      error: resolved.kind === 'empty' ? null : 'unsupported-source',
      contentType: null,
    };
  }

  const current = fetched && fetched.for === url ? fetched : null;
  return {
    data: current?.data ?? null,
    loading: current === null,
    error: current?.error ?? null,
    contentType: current?.contentType ?? null,
  };
}

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

export interface PdfPreviewProps {
  /**
   * The already-fetched bytes, from `useAuthenticatedPdfBytes`.
   *
   * FINISH.md P0-3023. This component used to call that hook ITSELF from
   * `src`, which meant the panel around it had no access to the bytes and
   * its Download button fetched the identical url a second time. The fetch
   * moved up to `content-panel-file.tsx`, which is the component that owns
   * both the preview and the Download button, so one request serves both.
   *
   * The cost, stated rather than discovered: the preview's bytes now live
   * as long as the panel rather than as long as this component. For a file
   * panel those are the same lifetime -- the preview is the panel's only
   * body -- but a future caller that renders a PDF inside something longer
   * lived is holding the whole document in memory for that whole time.
   */
  bytes: PdfBytes;
  /** Shown in the error region so a failure names the file. */
  filename?: string;
}

export function PdfPreview({ bytes }: PdfPreviewProps) {
  const { t } = useTranslation('chat');
  const { data, loading, error } = bytes;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<{
    pages: number;
    rendered: number;
    error: string | null;
  }>({ pages: 0, rendered: 0, error: null });

  useEffect(() => {
    if (!data) return;
    const container = containerRef.current;
    if (!container) return;

    let alive = true;
    let doc: { destroy: () => Promise<void>; numPages: number } | null = null;

    (async () => {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

      // pdf.js TRANSFERS the buffer it is given, which would leave `data`
      // detached and make a re-render render nothing. Copy.
      const task = pdfjs.getDocument({ data: data.slice(), ...PDF_DOCUMENT_OPTIONS });
      let loaded;
      try {
        loaded = await task.promise;
      } catch (e: unknown) {
        if (!alive) return;
        setState({
          pages: 0,
          rendered: 0,
          error: e instanceof Error ? e.message : String(e),
        });
        return;
      }
      if (!alive) {
        void loaded.destroy();
        return;
      }
      doc = loaded as unknown as { destroy: () => Promise<void>; numPages: number };

      const total = loaded.numPages;
      const shown = Math.min(total, PDF_PREVIEW_PAGE_LIMIT);
      setState({ pages: total, rendered: 0, error: null });
      container.replaceChildren();

      for (let n = 1; n <= shown; n++) {
        if (!alive) return;
        const page = await loaded.getPage(n);
        const width = container.clientWidth || 800;
        const base = page.getViewport({ scale: 1 });
        // Render at device pixel ratio so text is not soft on a HiDPI screen,
        // then let CSS size it back down.
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const scale = (Math.max(240, width - 48) / base.width) * dpr;
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = '100%';
        canvas.style.height = 'auto';
        canvas.style.display = 'block';
        canvas.style.marginBottom = '12px';
        canvas.style.borderRadius = '4px';
        canvas.style.boxShadow = '0 1px 6px rgba(0,0,0,0.25)';
        canvas.setAttribute('data-testid', 'pdf-page');
        canvas.setAttribute('data-page-number', String(n));
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', t('filePreview.pdf.pageLabel', { page: n, total }));

        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        container.appendChild(canvas);
        await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        page.cleanup();
        if (!alive) return;
        setState((s) => ({ ...s, rendered: n }));
      }
    })().catch((e: unknown) => {
      if (!alive) return;
      setState({ pages: 0, rendered: 0, error: e instanceof Error ? e.message : String(e) });
    });

    return () => {
      alive = false;
      void doc?.destroy();
    };
  }, [data, t]);

  if (error) {
    return (
      <div
        role="alert"
        data-testid="pdf-preview-error"
        data-pdf-preview=""
        className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs"
        style={{ color: 'var(--c-danger)' }}
      >
        <span>{t('filePreview.pdf.loadFailed', { reason: error })}</span>
        <span>{t('filePreview.pdf.useDownload')}</span>
      </div>
    );
  }

  return (
    <div className="p-5" data-pdf-preview="">
      {(loading || (state.pages === 0 && !state.error)) && (
        <div
          data-testid="pdf-preview-loading"
          role="status"
          className="flex h-24 items-center justify-center text-xs"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {t('filePreview.pdf.loading')}
        </div>
      )}

      {state.error && (
        <div
          role="alert"
          data-testid="pdf-preview-error"
          className="flex flex-col items-center gap-2 px-6 py-8 text-center text-xs"
          style={{ color: 'var(--c-danger)' }}
        >
          <span>{t('filePreview.pdf.loadFailed', { reason: state.error })}</span>
          <span>{t('filePreview.pdf.useDownload')}</span>
        </div>
      )}

      <div ref={containerRef} data-testid="pdf-pages" />

      {state.pages > PDF_PREVIEW_PAGE_LIMIT && (
        <div
          data-testid="pdf-preview-truncated"
          role="note"
          className="px-2 py-3 text-center text-xs"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {t('filePreview.pdf.truncated', {
            shown: PDF_PREVIEW_PAGE_LIMIT,
            total: state.pages,
          })}
        </div>
      )}
    </div>
  );
}
