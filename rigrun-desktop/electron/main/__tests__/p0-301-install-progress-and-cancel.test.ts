// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-301 — `setup:install-ollama` downloaded 1.57 GB with no stated
 * size, no progress and no cancel.
 *
 * MEASURED BY 49A, 2026-09-11: 1,574,272,976 bytes, two `setup:install-status`
 * events for the whole transfer — `downloading` at t=0 and `error` at t=37.
 * That is 37 s of silence on a fast line and roughly 21 minutes on 10 Mbit,
 * with nothing on screen and no way to stop it.
 *
 * PREMISE CHECKED BEFORE ANY OF THIS WAS BUILT. The row asserted the size can
 * come from `Content-Length`. Measured against the live URL on 2026-09-13:
 *
 *   https://ollama.com/download/OllamaSetup.exe
 *     -> 307 github.com/.../releases/latest/download/OllamaSetup.exe   (chunked)
 *     -> 302 github.com/.../releases/download/v0.34.0/OllamaSetup.exe  (CL: 0)
 *     -> 302 release-assets.githubusercontent.com/...                  (CL: 0)
 *     -> 200 Content-Length: 1574272976, Accept-Ranges: bytes
 *
 * So the header exists, and the two hops in between carry `Content-Length: 0`
 * — which is why the denominator is taken from the TERMINAL response only. A
 * progress bar fed by a redirect hop would read 0 forever. The tests below pin
 * that, and pin the `null` case for a chunked transfer: no denominator was
 * sent, so none is invented (P3-297).
 *
 * These drive the real IPC handlers, not helpers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({
  state: {
    prefs: new Map<string, string>(),
    requested: [] as string[],
    /** URLs passed to https.request (the HEAD size probe). */
    probed: [] as string[],
    executed: [] as string[],
    signatureTrusted: true,
    installedBinary: null as string | null,
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    sentStatuses: [] as { status: string; received?: number; total?: number | null }[],
    /** Header the synthesised 200 declares. `null` = send none (chunked). */
    contentLength: null as number | null,
    /** Bytes the synthesised 200 delivers, as a list of chunks. */
    chunks: [] as Buffer[],
    /** Content-Length the HEAD probe reports on its final 200. */
    probeContentLength: null as number | null,
    /** Resolved with the live response stream so a test can stall it. */
    onBodyStarted: null as ((res: Readable) => void) | null,
    /** Requests handed out by https.get, so a cancel can be observed. */
    destroyedRequests: 0,
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  shell: {
    openPath: vi.fn((p: string) => {
      h.state.executed.push(p);
      return Promise.resolve('');
    }),
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      h.state.handlers.set(channel, fn);
    },
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) { return this.m.has(k) ? this.m.get(k) : d; }
    set(k: string, v: unknown) { this.m.set(k, v); }
    delete(k: string) { this.m.delete(k); }
  }
  return { default: MockStore };
});

vi.mock('./security', () => ({ assertTrustedSender: vi.fn() }));
vi.mock('../ipc/security', () => ({ assertTrustedSender: vi.fn() }));

vi.mock('../ollama-manager', () => ({
  findOllamaBinary: () => h.state.installedBinary,
  isOllamaRunning: async () => false,
  ensureOllamaRunning: async () => false,
  listModels: async () => [],
  pullModel: async () => false,
  getModelStoreInfo: () => ({ path: '', confirmed: false, source: 'home', freeBytes: null }),
  freeBytesFor: () => 500_000_000_000,
}));

vi.mock('../constants', () => ({ getBackendBaseUrl: () => 'http://127.0.0.1:8787' }));
vi.mock('../net-fetch', () => ({ pinnedFetch: vi.fn() }));

vi.mock('../installer-signature', () => ({
  verifyWindowsInstaller: vi.fn(async () =>
    h.state.signatureTrusted
      ? { trusted: true, status: 'Valid', subject: 'CN=Ollama Inc.' }
      : { trusted: false, status: 'NotSigned', subject: '', reason: 'file is not signed' },
  ),
}));

vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: (key: string) => {
    const stored = h.state.prefs.get(key);
    return stored === undefined ? { status: 'absent' } : { status: 'ok', value: stored };
  },
  readPreferenceSafe: (key: string) => h.state.prefs.get(key) ?? null,
}));

/**
 * The transport, synthesised.
 *
 * `get` produces the real shape the live URL produces: a 302 with
 * `content-length: 0` and then the 200 that carries the file. That ordering is
 * the point — it is what makes "read the denominator off the final response"
 * a testable claim rather than a comment.
 */
// P0-2020: the transport moved from Node's `https` to `component-net.ts`, which
// issues on Chromium's stack and therefore honours the session's proxy. A
// `vi.mock('https')` left here would be consulted by nobody — the fake would
// look like the transport while the real one ran beneath it. Bodies unchanged.
vi.mock('../component-net', () => {
  const makeReq = () => {
    const req: Record<string, unknown> = {};
    req.on = (event: string, cb: (err: Error) => void) => {
      if (event === 'error') (req as { _err?: unknown })._err = cb;
      return req;
    };
    req.destroy = () => { h.state.destroyedRequests += 1; };
    req.setTimeout = () => req;
    req.end = () => req;
    return req;
  };

  return {
    componentGet: vi.fn((url: string, onResponse?: (res: unknown) => void) => {
        h.state.requested.push(url);
        const req = makeReq();
        if (!onResponse) return req;

        if (h.state.requested.length === 1) {
          // Hop 1: a redirect that declares content-length: 0, exactly as
          // github.com does. A consumer that reads the denominator here gets 0.
          const hop = Readable.from([]) as unknown as Record<string, unknown>;
          hop.statusCode = 302;
          hop.headers = { location: 'https://example.invalid/final/OllamaSetup.exe', 'content-length': '0' };
          setTimeout(() => onResponse(hop), 0);
          return req;
        }

        // Hop 2: the file.
        let pushed = 0;
        const body = new Readable({
          read() {
            if (pushed < h.state.chunks.length) {
              this.push(h.state.chunks[pushed++]);
            } else if (h.state.onBodyStarted === null) {
              this.push(null);
            }
            // When a test registered `onBodyStarted` the stream is left open
            // so a cancel can arrive mid-transfer.
          },
        }) as unknown as Record<string, unknown>;
        body.statusCode = 200;
        body.headers =
          h.state.contentLength === null ? {} : { 'content-length': String(h.state.contentLength) };
        setTimeout(() => {
          onResponse(body);
          h.state.onBodyStarted?.(body as unknown as Readable);
        }, 0);
        return req;
      }),
    componentRequestUrl: vi.fn((url: string, _opts: unknown, onResponse?: (res: unknown) => void) => {
      h.state.probed.push(url);
      const req = makeReq();
      const res = Readable.from([]) as unknown as Record<string, unknown>;
      res.statusCode = 200;
      res.headers =
        h.state.probeContentLength === null
          ? {}
          : { 'content-length': String(h.state.probeContentLength) };
      if (onResponse) setTimeout(() => onResponse(res), 0);
      return req;
    }),
  };
});

const AIR_GAP_VARS = ['RIGRUN_OFFLINE', 'RIGRUN_NO_NETWORK', 'RIGRUN_PARANOID'];
const savedEnv: Record<string, string | undefined> = {};

const fakeEvent = {
  sender: {
    isDestroyed: () => false,
    send: (_channel: string, payload: unknown) => {
      h.state.sentStatuses.push(payload as { status: string });
    },
    once: vi.fn(),
    removeListener: vi.fn(),
  },
};

async function load() {
  vi.resetModules();
  h.state.handlers.clear();
  const mod = await import('../ipc/setup');
  mod.registerSetupHandlers();
  const call = async (channel: string) => {
    const fn = h.state.handlers.get(channel);
    if (!fn) throw new Error(`${channel} was never registered`);
    return fn(fakeEvent);
  };
  return { call };
}

function tempInstallers(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((f) => /^OllamaSetup-\d+\.exe$/.test(f));
}

describe('P0-301 — the engine download states its size, reports progress and can be stopped', () => {
  let originalPlatform: PropertyDescriptor | undefined;
  let before: string[] = [];

  beforeEach(() => {
    for (const v of AIR_GAP_VARS) {
      savedEnv[v] = process.env[v];
      delete process.env[v];
    }
    h.state.prefs.clear();
    h.state.requested.length = 0;
    h.state.probed.length = 0;
    h.state.executed.length = 0;
    h.state.sentStatuses.length = 0;
    h.state.chunks = [];
    h.state.contentLength = null;
    h.state.probeContentLength = null;
    h.state.onBodyStarted = null;
    h.state.destroyedRequests = 0;
    h.state.signatureTrusted = true;
    h.state.installedBinary = 'C:\\Program Files\\Ollama\\ollama.exe';

    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    before = tempInstallers();
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    for (const v of AIR_GAP_VARS) {
      if (savedEnv[v] === undefined) delete process.env[v];
      else process.env[v] = savedEnv[v] as string;
    }
    for (const f of tempInstallers()) {
      if (!before.includes(f)) {
        try { fs.unlinkSync(path.join(os.tmpdir(), f)); } catch { /* ignore */ }
      }
    }
  });

  // -------------------------------------------------------------------------
  // The confirmation's number
  // -------------------------------------------------------------------------

  it('setup:install-plan reports the size it MEASURED, not one typed into the source', async () => {
    h.state.probeContentLength = 1_574_272_976;
    const { call } = await load();
    const plan = (await call('setup:install-plan')) as {
      source: string; sizeBytes: number | null; host: string | null; freeBytes: number | null;
    };

    expect(h.state.probed, 'the size was produced without asking the server').not.toEqual([]);
    expect(plan.source).toBe('download');
    expect(plan.sizeBytes).toBe(1_574_272_976);
    expect(plan.host).toBe('ollama.com');
    expect(plan.freeBytes).toBe(500_000_000_000);
    // Nothing downloaded. A plan that fetched the file would be the defect.
    expect(h.state.requested).toEqual([]);
  });

  it('reports a null size rather than a guess when the server declares none', async () => {
    h.state.probeContentLength = null;
    const { call } = await load();
    const plan = (await call('setup:install-plan')) as { sizeBytes: number | null };
    expect(plan.sizeBytes).toBeNull();
  });

  it('does not reach the network to price an install an air-gapped session may not make', async () => {
    process.env.RIGRUN_OFFLINE = '1';
    const { call } = await load();
    const plan = (await call('setup:install-plan')) as { source: string; reason?: string };
    expect(h.state.probed, 'an air-gapped session probed ollama.com for a size').toEqual([]);
    expect(plan.source).toBe('blocked');
    expect(plan.reason).toContain('resources/ollama');
  });

  // -------------------------------------------------------------------------
  // The progress stream
  // -------------------------------------------------------------------------

  it('streams received/total taken from the FINAL response, not the redirect hop', async () => {
    h.state.contentLength = 1_574_272_976;
    h.state.chunks = [Buffer.alloc(4096, 1), Buffer.alloc(2048, 2)];

    const { call } = await load();
    await call('setup:install-ollama');

    const counted = h.state.sentStatuses.filter(
      (s) => s.status === 'downloading' && typeof s.received === 'number',
    );
    expect(counted.length, 'no counted progress frame was ever sent').toBeGreaterThan(0);

    // The redirect hop declared `content-length: 0`. If the denominator were
    // read there, every frame would carry total 0 and the bar would sit at 0%
    // for 1.5 GB — which is the defect, one indirection deeper.
    for (const frame of counted) {
      expect(frame.total, 'the denominator came from the redirect hop').toBe(1_574_272_976);
    }

    const last = counted[counted.length - 1];
    expect(last.received, 'the final frame did not account for every byte written').toBe(6144);
  });

  it('sends bytes with NO denominator when the transfer is chunked', async () => {
    // P3-297: a count is measured or absent, never inferred. A chunked
    // response declares no length, so there is no percentage to show and the
    // handler must not synthesise one.
    h.state.contentLength = null;
    h.state.chunks = [Buffer.alloc(1024, 3)];

    const { call } = await load();
    await call('setup:install-ollama');

    const counted = h.state.sentStatuses.filter(
      (s) => s.status === 'downloading' && typeof s.received === 'number',
    );
    expect(counted.length).toBeGreaterThan(0);
    for (const frame of counted) {
      expect(frame.total, 'a denominator was invented for a chunked transfer').toBeNull();
    }
    expect(counted[counted.length - 1].received).toBe(1024);
  });

  // -------------------------------------------------------------------------
  // The way out
  // -------------------------------------------------------------------------

  it('stops an in-flight download, deletes the partial, and does not call it a failure', async () => {
    h.state.contentLength = 1_574_272_976;
    h.state.chunks = [Buffer.alloc(8192, 7)];

    let live: Readable | null = null;
    h.state.onBodyStarted = (res) => { live = res; };

    const { call } = await load();
    const pending = call('setup:install-ollama') as Promise<{
      success: boolean; cancelled?: boolean; error?: string;
    }>;

    // Wait until bytes are actually moving — cancelling before the transfer
    // starts would prove nothing about stopping one.
    await vi.waitFor(() => {
      expect(live, 'the download never started').not.toBeNull();
      expect(
        h.state.sentStatuses.some((s) => s.status === 'downloading' && typeof s.received === 'number'),
      ).toBe(true);
    }, { timeout: 5000 });

    const cancel = (await call('setup:cancel-install')) as { cancelled: boolean };
    expect(cancel.cancelled, 'there was nothing to cancel mid-download').toBe(true);
    expect(h.state.destroyedRequests, 'the request was never destroyed').toBeGreaterThan(0);

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.cancelled, 'a user-cancelled download came back as a plain failure').toBe(true);
    expect(result.error, 'a cancel was dressed up as an error message').toBeUndefined();

    // Nothing partial left behind, and nothing executed.
    expect(tempInstallers().filter((f) => !before.includes(f))).toEqual([]);
    expect(h.state.executed, 'a cancelled install still launched an installer').toEqual([]);
  }, 20_000);

  it('says there was nothing to cancel when no download is in flight', async () => {
    const { call } = await load();
    const cancel = (await call('setup:cancel-install')) as { cancelled: boolean };
    expect(cancel.cancelled).toBe(false);
  });

  it('a retry after a cancel is not itself reported as cancelled', async () => {
    // The cancelled flag is per-attempt. If it leaked, the next install would
    // silently return `{ cancelled: true }` and the screen would look stuck.
    h.state.contentLength = 64;
    h.state.chunks = [Buffer.alloc(64, 9)];

    let live: Readable | null = null;
    h.state.onBodyStarted = (res) => { live = res; };

    const { call } = await load();
    const first = call('setup:install-ollama') as Promise<{ cancelled?: boolean }>;
    await vi.waitFor(() => { expect(live).not.toBeNull(); }, { timeout: 5000 });
    await call('setup:cancel-install');
    expect((await first).cancelled).toBe(true);

    // Second attempt runs to completion.
    h.state.requested.length = 0;
    h.state.onBodyStarted = null;
    const second = (await call('setup:install-ollama')) as { success: boolean; cancelled?: boolean };
    expect(second.cancelled, 'the previous attempt\'s cancel leaked into a retry').toBeUndefined();
    expect(second.success).toBe(true);
  }, 30_000);

  // -------------------------------------------------------------------------
  // What must not regress
  // -------------------------------------------------------------------------

  it('still refuses to execute an installer that fails its signature check', async () => {
    // P0-301 is a UX defect on a SECURE path. Progress reporting must not have
    // bought itself anything from the verification that was proven in both
    // directions in Wave 49.
    h.state.contentLength = 128;
    h.state.chunks = [Buffer.alloc(128, 4)];
    h.state.signatureTrusted = false;

    const { call } = await load();
    const result = (await call('setup:install-ollama')) as { success: boolean; error?: string };

    expect(h.state.executed).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.error).toContain('code-signature');
    expect(tempInstallers().filter((f) => !before.includes(f))).toEqual([]);
  }, 20_000);
});
