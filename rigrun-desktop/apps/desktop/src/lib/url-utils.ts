// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// URL helpers for the /c/{id} virtual conversation route (dumb-user audit A3).
//
// The route is client-side only: setActiveConversation pushes it via
// history.pushState and the root page syncs store state back out of it on
// mount/popstate. There is deliberately NO src/app/c filesystem route — a
// dynamic segment cannot be statically exported (output:'export' for the
// Electron build requires generateStaticParams, and conversation ids are
// runtime data). Hard loads of /c/* are served the SPA shell by ALL THREE
// deployment modes:
//   1. dev        — /c/:id* rewrite in next.config.mjs
//   2. packaged   — the Electron app:// protocol handler maps /c/* to
//                   index.html (electron/main/index.ts)
//   3. static web — scripts/spa-fallback.mjs copies index.html over
//                   404.html at build time, so hosts like GitHub Pages
//                   (the demo deployment) boot the shell for unknown
//                   paths while preserving the requested URL

/** basePath configured for demo (GitHub Pages) builds; '' everywhere else. */
export const APP_BASE_PATH =
  process.env.NEXT_PUBLIC_DEMO_MODE === 'true' ? '/rigrun' : '';

function stripBasePath(pathname: string): string {
  if (APP_BASE_PATH && pathname.startsWith(APP_BASE_PATH)) {
    return pathname.slice(APP_BASE_PATH.length);
  }
  return pathname;
}

/**
 * Canonical URL for a conversation. trailingSlash: true means the server
 * 308s the slash-less form, so push the slashed form directly to avoid
 * duplicate history entries for the same view.
 */
export function conversationPath(id: string): string {
  return `${APP_BASE_PATH}/c/${encodeURIComponent(id)}/`;
}

/**
 * Extract the conversation id from a pathname, tolerating the demo basePath
 * and an optional trailing slash. Returns null for non-conversation paths.
 */
export function conversationIdFromPath(pathname: string): string | null {
  const m = stripBasePath(pathname).match(/^\/c\/([^/]+)\/?$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/** Canonical home URL (basePath-aware) for pushState/replaceState use. */
export function homePath(): string {
  return APP_BASE_PATH ? `${APP_BASE_PATH}/` : '/';
}

/**
 * True when the pathname is the app home, tolerating basePath. The packaged
 * Electron app's initial history entry is app://…/index.html (window.ts
 * loads the file directly), so '/index.html' must count as home or
 * back-navigation to the first entry silently no-ops in production while
 * working in dev.
 */
export function isHomePath(pathname: string): boolean {
  const p = stripBasePath(pathname);
  return p === '/' || p === '' || p === '/index.html';
}

/**
 * Canonical URL for the cross-conversation artifact gallery.
 *
 * Unlike /c/{id} this IS a real filesystem route (src/app/artifacts/page.tsx)
 * and is emitted by the static export as artifacts/index.html, so all three
 * deployment modes can serve it directly. It is still reached by a hard
 * navigation rather than router.push: the export has no RSC payload endpoint
 * behind app://, and the gallery is a full-page view rather than an overlay,
 * so there is no client state worth preserving across the hop. trailingSlash
 * is on, so push the slashed form to avoid a 308 and a duplicate history entry.
 *
 * FINISH.md P3-1028. `returnToConversationId` is how the gallery's "Back to
 * chat" link knows which chat that was. The hop is a HARD navigation -- the
 * comment above says so, and says nothing in the shell survives it -- so the
 * gallery cannot read the active conversation out of a store. It was therefore
 * sending every visitor to the home empty state, and a user who opened the
 * gallery mid-conversation lost their place for looking.
 *
 * The id travels in the query string rather than in storage deliberately.
 * `command-palette.tsx`'s F-61 note records that this product removed
 * sessionStorage persistence on purpose; a query parameter needs no such
 * decision, is scoped to exactly this navigation, and is discarded by the
 * browser the moment the user leaves. `/artifacts/` is a real emitted file in
 * all three deployment modes, so a query suffix changes nothing about how it
 * is served.
 */
export function artifactsPath(returnToConversationId?: string | null): string {
  const base = `${APP_BASE_PATH}/artifacts/`;
  if (!returnToConversationId) return base;
  return `${base}?from=${encodeURIComponent(returnToConversationId)}`;
}

/**
 * The conversation a gallery visitor came from, read back out of a URL written
 * by `artifactsPath`. Returns null when there is none, when it is unreadable,
 * or when the value is not a plausible id -- the caller falls back to home,
 * which is the pre-P3-1028 behaviour, so a malformed parameter degrades to the
 * old destination rather than to a broken one.
 */
export function returnToConversationFromSearch(search: string): string | null {
  let raw: string | null = null;
  try {
    raw = new URLSearchParams(search).get('from');
  } catch {
    return null;
  }
  if (!raw) return null;
  const id = raw.trim();
  // Same shape as conversationIdFromPath's capture: one path segment, no
  // slashes. This is the only validation a link into our own router needs, and
  // it is what stops `?from=//evil.example` becoming a protocol-relative URL.
  if (!id || id.includes('/') || id.includes('\\') || id.length > 256) return null;
  return id;
}
