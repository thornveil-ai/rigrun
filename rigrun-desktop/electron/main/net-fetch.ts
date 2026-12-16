// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Pinned fetch for the main process (FINISH.md P0-95(c)).
//
// `session.setCertificateVerifyProc()` — the whole of cert-pinning.ts — only
// governs requests issued through Chromium's network stack. The main process
// was calling Node's global `fetch` (undici) for the backend health probe, the
// login POST, the token refresh and the OAuth token exchange, and undici does
// not consult the session at all. The result was backwards: the renderer was
// refused for failing a pin, while the process holding the credentials was not
// checked against it.
//
// Electron's `net.fetch` issues through Chromium using `session.defaultSession`
// by default, so it is subject to the verify proc, the session's proxy
// configuration and the OS trust store. It takes the same arguments as global
// fetch, so this is a drop-in.
//
// Loopback callers (the local-port probe) are deliberately left on global
// fetch: they are plain http to 127.0.0.1, no TLS is involved, and routing
// them through Chromium would subject a local IPC-ish call to proxy resolution
// for no gain.
//
// FINISH.md P0-2021 -- THIS EXEMPTION USED TO NAME THE OLLAMA MANAGER, AND
// THAT PREMISE WAS RETIRED BY P0-213.
//
// `ollama-manager.getEngineEndpoint()` FOLLOWS THE ROUTER. `toEndpoint()`
// explicitly accepts `https:` and sets `onThisMachine` from `isLoopbackHost()`,
// so the resolved engine can be a remote HTTPS host BY DESIGN, on three paths:
// `router-adopted`, `router-configured` and `OLLAMA_HOST`. Three call sites
// were on undici's global `fetch`, which consults no session -- no verify
// proc, no OS trust store, no session proxy -- while this comment asserted
// that no TLS was involved. One of the three is `/api/pull`, the OTHER
// multi-gigabyte download RigRun performs for the user.
//
// FIXED IN THE CALLERS, not here, and the split is deliberate: those sites now
// choose per call from the endpoint they just resolved (`engineFetch` in
// ollama-manager.ts). Loopback keeps global fetch for exactly the reason above;
// a remote engine goes through Chromium.
//
// AND THE OBVIOUS BLANKET FIX WAS CHECKED FIRST, because wave 64 refused it on
// a different row: routing EVERYTHING through pinnedFetch would put a
// loopback call through proxy resolution for nothing, and pinning a host the
// pin set does not describe is how 64B's installer download came to refuse the
// vendor CDN. Under this product's default posture (`pinRequired()` off, no
// pins configured) `pinnedFetch` performs ordinary CA validation, so a remote
// engine still connects; when the user HAS pinned their backend, the engine is
// their backend and the pin is the point.
// ---------------------------------------------------------------------------

import { net } from 'electron';

/**
 * Fetch through Chromium's network stack, so certificate pinning applies.
 *
 * Requires the app to be ready — every current caller is inside an IPC handler
 * or runs after `app.whenReady()`.
 */
export function pinnedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return net.fetch(input as never, init as never) as unknown as Promise<Response>;
}
