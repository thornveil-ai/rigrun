// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// The transport for the one download RigRun performs for the user.
// FINISH.md P0-2020.
//
// `ipc/setup.ts` used Node's `https` for the installer size probe and for the
// installer download. `net-fetch.ts`, in this directory, already records why
// that is wrong: Node's stack "does not consult the session at all", so it is
// outside the verify proc, outside the OS trust store and -- the part that
// costs a user the product -- outside the session's proxy.
//
// MEASURED, not inferred. One Electron main process, one instant, one URL,
// with `session.setProxy` pointed at a local proxy that logs every transit:
//
//   net.fetch    -> proxy log: CONNECT ollama.com:443, github.com:443,
//                   release-assets.githubusercontent.com:443
//   https.request-> proxy log: NOTHING. It answered 200 anyway, direct.
//
// And with the proxy pointed at a port where nothing listens, which is what a
// locked-down machine looks like from inside the app:
//
//   net.fetch    -> net::ERR_PROXY_CONNECTION_FAILED
//   https.request-> 200, Content-Length 1569993232. Straight past the policy.
//
// The consequence is not "slower". On a host reachable ONLY through the proxy
// (measured against a blackholed `.invalid` name, so no direct route exists):
//
//   net.fetch    -> 200, Content-Length present
//   probeInstallerSize (Node https) -> { sizeBytes: null, reached: false }
//
// which the product renders as *"Nothing answered at ollama.com ... Check this
// computer's connection"* -- a diagnosis that is false, about a network that
// is working, while Chromium in the same process is talking to that exact host.
//
// WHY THIS IS NOT `pinnedFetch`. `pinnedFetch` issues on `session.defaultSession`,
// which carries cert-pinning.ts's verify proc. Measured: a verify proc on the
// default session is asked about `ollama.com`, `github.com` and
// `release-assets.githubusercontent.com` for this download. cert-pinning.ts's
// production branch is
//
//     if (!isDev && !isLocalhost && state.pins.size > 0) { ...refuse unless
//     the fingerprint is in the pin set }
//
// and the pin set describes the user's REMOTE RIGRUN BACKEND, not a vendor CDN.
// So moving this download to `pinnedFetch` would refuse all three hops for
// every user who has configured a pin -- the enterprise user this change is
// for. The pins are not scoped to a host, so there is no version of that fix
// that works today.
//
// Instead this issues on its OWN session, the same shape electron-updater
// already uses in this app (`session.fromPartition('electron-updater')`).
// Measured: a partition session inherits the process/system proxy
// configuration with no `setProxy` call of its own, and does NOT reach the
// default session's verify proc. So it gains the proxy and the OS trust store
// and inherits no pin set it was never meant to satisfy.
//
// WHAT STILL GUARDS THE BINARY. Nothing here is the attribution control and
// nothing here claims to be. `installer-signature.ts` verifies the Authenticode
// signature before the installer is executed, and that is unchanged -- it was
// always the control that binds those bytes to the vendor, because TLS only
// says they were not altered between the CDN and here.
//
// SHAPE. Deliberately the `https` module's shape (`request(url, opts, cb)`,
// `get(url, cb)`, a handle with `on('error')` / `setTimeout` / `destroy` /
// `end`) so the call sites read the same and a redirect is delivered to the
// caller as a 3xx response rather than followed invisibly. `ipc/setup.ts`
// validates every hop is https and caps the chain; a transport that followed
// redirects for it would delete that check, and Electron's `net.fetch` cannot
// give it back -- `Response.url` is the EMPTY STRING after a followed chain
// (measured), and `redirect: 'manual'` fails the request outright with
// "Redirect was cancelled" instead of handing over the Location.
// ---------------------------------------------------------------------------

import { net, session, type Session } from 'electron';

/** The partition the component downloads use. In-memory: no 1.5 GB disk cache. */
export const COMPONENT_DOWNLOAD_PARTITION = 'rigrun-component-download';

let cached: Session | null = null;

/**
 * The session component downloads issue on.
 *
 * MUST be called after `app.whenReady()`; `fromPartition` is not available
 * before it. Every caller is inside an IPC handler, which is.
 */
export function componentDownloadSession(): Session {
  if (cached === null) {
    cached = session.fromPartition(COMPONENT_DOWNLOAD_PARTITION, { cache: false });
  }
  return cached;
}

/** Test seam: forget the cached session between suites. */
export function __resetComponentDownloadSessionForTests(): void {
  cached = null;
}

/** The subset of a response `ipc/setup.ts` reads. Shaped like `IncomingMessage`. */
export interface ComponentResponse {
  statusCode: number;
  /**
   * Electron's `IncomingMessage.headers` gives `string | string[]`; Node's
   * gives `string | string[] | undefined`. Normalised to a single string here
   * so `content-length` and `location` are read the same way on both.
   */
  headers: Record<string, string | undefined>;
  resume(): void;
  destroy(): void;
  on(event: 'data', cb: (chunk: Buffer) => void): ComponentResponse;
  pipe<T extends NodeJS.WritableStream>(dest: T): T;
}

/** The subset of a request handle `ipc/setup.ts` drives. Shaped like `ClientRequest`. */
export interface ComponentRequest {
  on(event: 'error', cb: (err: Error) => void): ComponentRequest;
  setTimeout(ms: number, cb: () => void): ComponentRequest;
  destroy(): void;
  end(): void;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0];
  return v;
}

/**
 * Issue one request on the component-download session and deliver its response.
 *
 * A 3xx is delivered to `onResponse` as a response carrying `location`, and the
 * request is finished at that point -- the caller decides whether to follow it,
 * exactly as it does today with Node's `https`.
 */
export function componentRequestUrl(
  url: string,
  options: { method: 'GET' | 'HEAD' },
  onResponse: (res: ComponentResponse) => void,
): ComponentRequest {
  let errorCb: ((err: Error) => void) | null = null;
  let timer: NodeJS.Timeout | null = null;
  /**
   * Set as soon as an outcome has been handed to the caller. Everything after
   * it is noise from tearing the request down -- refusing a redirect raises
   * ERR_ABORTED, and so does the caller's own `destroy()` -- and reporting
   * that as a network error would turn a delivered response into a failure.
   */
  let settled = false;

  const clearTimer = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };

  const request = net.request({
    url,
    method: options.method,
    session: componentDownloadSession(),
    // The caller validates each hop. `follow` would hide them; `error` would
    // make a normal 307 look like a failure.
    redirect: 'manual',
    // A component download is not a user session: no cookies, no cache, and no
    // credentials of the user's attached to a vendor CDN request.
    useSessionCookies: false,
    credentials: 'omit',
  });

  request.on('redirect', (statusCode: number, _method: string, redirectUrl: string) => {
    if (settled) return;
    settled = true;
    clearTimer();
    // NOT followed. `redirect: 'manual'` cancels the hop unless
    // `followRedirect()` is called synchronously here, which is what makes the
    // 3xx observable to the caller at all.
    request.abort();
    onResponse({
      statusCode,
      headers: { location: redirectUrl },
      resume: () => {},
      destroy: () => {},
      on() { return this as unknown as ComponentResponse; },
      pipe<T extends NodeJS.WritableStream>(dest: T): T { return dest; },
    });
  });

  request.on('response', (response) => {
    if (settled) return;
    settled = true;
    clearTimer();
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(response.headers)) {
      headers[k.toLowerCase()] = firstHeader(v as string | string[] | undefined);
    }
    // Electron types `IncomingMessage` as a bare EventEmitter, but it IS a
    // Node Readable at runtime -- `resume()` and `pipe()` are both present and
    // both are driven end-to-end by
    // `__tests__/p0-2020-the-installer-download-uses-the-session.test.ts`.
    // The cast is narrowed to that one fact rather than applied to the object.
    const stream = response as unknown as NodeJS.ReadableStream;
    const wrapped: ComponentResponse = {
      statusCode: response.statusCode ?? 0,
      headers,
      resume: () => { stream.resume(); },
      destroy: () => { try { request.abort(); } catch { /* already gone */ } },
      on(event, cb) { response.on(event, cb as never); return wrapped; },
      pipe<T extends NodeJS.WritableStream>(dest: T): T { return stream.pipe(dest); },
    };
    onResponse(wrapped);
  });

  request.on('error', (err: Error) => {
    if (settled) return;
    settled = true;
    clearTimer();
    errorCb?.(err);
  });

  const handle: ComponentRequest = {
    on(_event, cb) { errorCb = cb; return handle; },
    setTimeout(ms, cb) {
      clearTimer();
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { request.abort(); } catch { /* already gone */ }
        cb();
      }, ms);
      return handle;
    },
    destroy() {
      settled = true;
      clearTimer();
      try { request.abort(); } catch { /* already gone */ }
    },
    end() { request.end(); },
  };
  return handle;
}

/** `https.get`-shaped convenience: issue a GET and end it immediately. */
export function componentGet(
  url: string,
  onResponse: (res: ComponentResponse) => void,
): ComponentRequest {
  const handle = componentRequestUrl(url, { method: 'GET' }, onResponse);
  // `end()` is deferred a turn so the caller can attach `.on('error')` first,
  // which is how every `https.get(url, cb).on('error', cb)` call site is
  // written and what `https.get` gets away with because it ends on nextTick.
  process.nextTick(() => handle.end());
  return handle;
}
