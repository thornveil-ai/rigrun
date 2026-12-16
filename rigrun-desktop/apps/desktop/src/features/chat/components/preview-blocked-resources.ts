// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// A generated preview reports what the security policy refused it.
//
// FINISH.md P0-268 — "a blocked resource that reports success needs an external
// check." This is that check for the one surface where the blocked resource is
// not ours to fix: an `<iframe srcDoc>` carrying HTML a MODEL wrote.
//
// THE PROBLEM, MEASURED RATHER THAN ARGUED, in real headless Chromium against
// the byte-exact policy from `buildCspPolicy(false, [])`:
//
//   - a `srcdoc` frame INHERITS the parent document's CSP. An `<audio>` inside
//     one reported `networkState=3 err=4` from inside the frame, and the
//     violation appeared in the parent's console and nowhere else;
//   - the frame fires `load` with `firedError: false` regardless. The renderer
//     around it cannot tell a rendered document from a gutted one;
//   - and `sandbox="allow-scripts"` gives the frame an OPAQUE origin, so its
//     `'self'` matches nothing at all. Everything remote is refused, silently.
//
// WHY A REPORTER RATHER THAN A `naturalWidth > 0`-STYLE PROBE. P0-241's probe
// asks "did this element paint?", which needs a fixture behind it to mean
// anything — and the row records the trap: the one `/v1/files/**` e2e mock
// answered 200 with an EMPTY BODY, so that probe would have passed the bug and
// failed the fix. This asks the browser directly instead. There is no fixture
// to get wrong: `securitypolicyviolation` fires from the enforcement point.
//
// MEASURED WORKING, same rig, sandboxed opaque-origin frame, four directives
// in one document, all four delivered to the parent:
//
//   img-src          <- https://example.invalid/a.png
//   script-src-elem  <- https://unpkg.com/react@18/umd/react.production.min.js
//   media-src        <- https://example.invalid/a.mp4
//   object-src       <- https://example.invalid
//
// WHAT IT CANNOT DO, stated rather than discovered later:
//
//   1. It only sees documents WE generate, because it works by injecting a
//      script. A frame whose document we do not build cannot be instrumented
//      this way — and there are none, which the P0-268 source gate holds.
//   2. It only sees CSP refusals. A resource that 404s, times out, or is
//      malformed produces no violation, and this will say nothing about it.
//   3. `blockedURI` is reported at origin granularity for some directives
//      (`object-src` gave the bare origin above), so the note names what was
//      refused, not always exactly which file.
//   4. It needs scripting in the frame. A `sandbox` without `allow-scripts`
//      reports nothing — the caller gets an empty list, which is the same
//      answer as "nothing was blocked". That ambiguity is real and is why the
//      reporter is only injected into frames that do allow scripts.
// ---------------------------------------------------------------------------

export interface BlockedResource {
  /** The CSP directive that refused it, e.g. `media-src`, `script-src-elem`. */
  directive: string;
  /** What was refused. May be an origin rather than a full URL. */
  blockedURI: string;
}

/** Upper bound on reported entries, so a loop in the preview cannot grow the UI without limit. */
const MAX_REPORTED = 25;

/**
 * The script to inject at the very top of a generated preview document.
 *
 * Placed first on purpose: `securitypolicyviolation` is an event, not a log, so
 * a listener registered after the offending tag has already been parsed misses
 * it. Written as a plain string because the destination is `srcDoc`, not a
 * module graph.
 *
 * `parent.postMessage(..., '*')` is correct here and not lax: the frame has an
 * opaque origin, so it has no origin to target with, and the receiving side
 * authenticates on `event.source` being this exact frame plus a per-mount
 * token — which is strictly stronger than an origin check against `null`.
 */
export function previewCspReporterScript(token: string): string {
  // The token is minted by `useCrypto`-free `randomToken()` below and is
  // therefore always [a-z0-9-]; the guard keeps that true if a caller passes
  // its own, because this string is concatenated into a document.
  const safe = token.replace(/[^a-zA-Z0-9-]/g, '');
  return (
    '<script>(function(){try{' +
    'document.addEventListener("securitypolicyviolation",function(e){' +
    'try{parent.postMessage({' +
    '__rigrunPreviewBlocked:"' +
    safe +
    '",' +
    'directive:String(e.effectiveDirective||e.violatedDirective||"").slice(0,64),' +
    'blockedURI:String(e.blockedURI||"").slice(0,300)' +
    '},"*");}catch(err){}});' +
    '}catch(err){}})();</script>'
  );
}

function randomToken(): string {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // No `Math.random()` fallback that pretends to be unique: this token is an
  // authentication factor, so if the platform has no CSPRNG the reporter is
  // given a token nothing will ever match and stays silent, rather than a weak
  // one that looks like it is working.
  return '';
}

export interface PreviewBlockedResources {
  /** Token for `previewCspReporterScript`. Stable for the life of this hook. */
  token: string;
  /** Distinct resources the policy refused inside the watched frame. */
  blocked: BlockedResource[];
  /** Attach to the `<iframe>`. Only messages from THIS frame are accepted. */
  frameRef: (el: HTMLIFrameElement | null) => void;
}

/** Stable identity, so a consumer memoised on `blocked` does not re-render for nothing. */
const NONE: BlockedResource[] = [];

export function usePreviewBlockedResources(resetKey?: unknown): PreviewBlockedResources {
  const [token] = useState(randomToken);
  const frameElRef = useRef<HTMLIFrameElement | null>(null);

  // What was collected, TAGGED with the content it describes.
  //
  // The obvious shape is `useState([])` plus an effect that clears it when the
  // content changes, and that is what this was. Two things are wrong with it:
  // `react-hooks/set-state-in-effect` refuses it, and — the real reason — it
  // clears one render LATE, so for one frame the note describes a preview the
  // user has already replaced. Tagging the collection with its key means the
  // stale value is never readable in the first place.
  const [record, setRecord] = useState<{ key: unknown; items: BlockedResource[] }>({
    key: resetKey,
    items: NONE,
  });
  const blocked = Object.is(record.key, resetKey) ? record.items : NONE;

  // The listener is installed once per token, so it cannot close over the
  // current `resetKey`. Written in an effect rather than during render, which
  // is the same rule `use-modal-layer.ts` follows for the same reason.
  const resetKeyRef = useRef(resetKey);
  useEffect(() => {
    resetKeyRef.current = resetKey;
  });

  const frameRef = useCallback((el: HTMLIFrameElement | null) => {
    frameElRef.current = el;
  }, []);

  useEffect(() => {
    if (!token) return;
    function onMessage(e: MessageEvent) {
      const frame = frameElRef.current;
      // Authentication, both halves. The token alone would accept a message
      // from any frame that had somehow seen it; `e.source` alone would accept
      // any message this frame sent, including one the previewed content wrote
      // itself. Requiring both means the message came from the document we
      // generated, in the frame we are watching.
      if (!frame || e.source !== frame.contentWindow) return;
      const data = e.data as Partial<Record<string, unknown>> | null;
      if (!data || typeof data !== 'object') return;
      if (data.__rigrunPreviewBlocked !== token) return;
      const directive = typeof data.directive === 'string' ? data.directive : '';
      const blockedURI = typeof data.blockedURI === 'string' ? data.blockedURI : '';
      if (!directive) return;
      const key = resetKeyRef.current;
      setRecord((prev) => {
        const items = Object.is(prev.key, key) ? prev.items : NONE;
        if (items.length >= MAX_REPORTED) return prev;
        if (items.some((b) => b.directive === directive && b.blockedURI === blockedURI)) return prev;
        return { key, items: [...items, { directive, blockedURI }] };
      });
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [token]);

  return { token, blocked, frameRef };
}

/**
 * Put the reporter into a generated document.
 *
 * Handles the three shapes a model's HTML actually arrives in: a full document
 * with a `<head>`, a full document without one, and a bare fragment. The
 * reporter goes as early as the shape allows — anything parsed before it is
 * not observed, and saying so is the point of this module.
 */
export function withPreviewCspReporter(html: string, token: string): string {
  if (!token) return html;
  const reporter = previewCspReporterScript(token);
  const headOpen = /<head[^>]*>/i.exec(html);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + reporter + html.slice(at);
  }
  const htmlOpen = /<html[^>]*>/i.exec(html);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return html.slice(0, at) + reporter + html.slice(at);
  }
  return reporter + html;
}
