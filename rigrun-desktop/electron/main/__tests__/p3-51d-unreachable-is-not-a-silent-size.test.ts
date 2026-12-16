// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 51D — AN OFFLINE MACHINE WAS TOLD WHAT A SERVER HAD SAID.
 *
 * Found while building the degradation dimension of an internal feature
 * round-trip review (section S23): for each condition a stranger's machine can
 * be in, what does the product DO, and does the person in that state ever see
 * it. 66A removed the path that used to stand where that sentence is -- the
 * review is in a gitignored directory, so naming it sent every reader of this
 * file to a document no clone contains, and the question it asked is the whole
 * of what this header needed to carry.
 *
 * `probeInstallerSize` returned a bare `number | null`, and SEVEN distinct
 * outcomes resolved to the same `null`:
 *
 *   a DNS failure, a socket error, the 15 s timeout, a redirect chain over
 *   MAX_REDIRECTS, a non-HTTPS redirect, a 4xx, and a 200 with no
 *   `Content-Length`.
 *
 * The confirmation then printed one sentence over all seven —
 * `engineConfirm.sizeUnknown`, *"From {host}. The server did not say how large
 * the file is..."* — which on a machine with no network at all is a claim about
 * a conversation that never took place. And because `source` stayed
 * `'download'`, **Start stayed enabled**: the one screen a stranger with no
 * Ollama is forced through offered them a 1.57 GB transfer that could not
 * begin.
 *
 * This is the fabricated-answer class the `sizeBytes` field's own comment
 * already refuses one line above ("a count is measured or absent, never
 * inferred") — it was the SIZE that was honest, and the REACHABILITY that was
 * invented.
 *
 * WHY THE DISTINCTION IS EXACTLY "DID AN HTTP STATUS LINE COME BACK" and not
 * "will the download work": a 4xx is reached and still doomed, and treating it
 * as unreachable would be a second guess of the same kind. `reached` is the
 * narrow observed fact, and it is the one that separates the two REMEDIES — a
 * connection to check, versus a download that can start anyway.
 *
 * These drive the real `setup:install-plan` handler, not a helper.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';

const h = vi.hoisted(() => ({
  state: {
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    /** URLs the HEAD probe was pointed at. */
    probed: [] as string[],
    /**
     * What the synthesised transport does when asked.
     *
     *   'answers-no-length'  200, no Content-Length  -> a server DID speak
     *   'answers-length'     200 with Content-Length -> the happy path
     *   'socket-error'       the request emits 'error' -> NOTHING answered
     *   'redirect-then-dead' a 307 lands, the next hop errors -> reached
     */
    probeBehaviour: 'answers-no-length' as
      | 'answers-no-length'
      | 'answers-length'
      | 'socket-error'
      | 'redirect-then-dead',
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  shell: { openPath: vi.fn(async () => '') },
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
  findOllamaBinary: () => 'C:\\Program Files\\Ollama\\ollama.exe',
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
  verifyWindowsInstaller: vi.fn(async () => ({
    trusted: true, status: 'Valid', subject: 'CN=Ollama Inc.',
  })),
}));

vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: () => ({ status: 'absent' }),
  readPreferenceSafe: () => null,
}));

/**
 * The transport, synthesised so that "a server answered" and "nothing
 * answered" are two DIFFERENT events on the wire rather than two names for one
 * absent number. That distinction is the whole subject of this file, so it has
 * to exist in the fixture before it can be asserted in the product.
 */
// P0-2020: the transport moved from Node's `https` to `component-net.ts`, which
// issues on Chromium's stack and therefore honours the session's proxy. A
// `vi.mock('https')` left here would be consulted by nobody — the fake would
// look like the transport while the real one ran beneath it. Bodies unchanged.
vi.mock('../component-net', () => {
  const makeReq = () => {
    const handlers: Record<string, ((e: unknown) => void) | undefined> = {};
    const req: Record<string, unknown> = {};
    req.on = (event: string, cb: (e: unknown) => void) => { handlers[event] = cb; return req; };
    req.destroy = () => {};
    req.setTimeout = () => req;
    req.end = () => { (req as { _fire?: () => void })._fire?.(); return req; };
    (req as { _handlers?: unknown })._handlers = handlers;
    return req;
  };

  return {
    componentGet: vi.fn(() => makeReq()),
    componentRequestUrl: vi.fn((url: string, _opts: unknown, onResponse?: (res: unknown) => void) => {
        const hop = h.state.probed.length;
        h.state.probed.push(url);
        const req = makeReq();
        const handlers = (req as { _handlers: Record<string, (e: unknown) => void> })._handlers;

        const fail = () => setTimeout(() => handlers.error?.(new Error('ENOTFOUND')), 0);
        const answer = (statusCode: number, headers: Record<string, string>) => {
          const res = Readable.from([]) as unknown as Record<string, unknown>;
          res.statusCode = statusCode;
          res.headers = headers;
          setTimeout(() => onResponse?.(res), 0);
        };

        switch (h.state.probeBehaviour) {
          case 'socket-error':
            fail();
            break;
          case 'answers-length':
            answer(200, { 'content-length': '1574272976' });
            break;
          case 'redirect-then-dead':
            // Hop 0 answers a redirect; hop 1 never connects. The host WAS
            // reached, and a per-hop flag would wrongly call this unreachable.
            if (hop === 0) answer(307, { location: 'https://example.invalid/next' });
            else fail();
            break;
          case 'answers-no-length':
          default:
            answer(200, {});
            break;
        }
        return req;
    }),
  };
});

const AIR_GAP_VARS = ['RIGRUN_OFFLINE', 'RIGRUN_NO_NETWORK', 'RIGRUN_PARANOID'];
const savedEnv: Record<string, string | undefined> = {};

const fakeEvent = {
  sender: { isDestroyed: () => false, send: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
};

interface Plan {
  source: string;
  sizeBytes: number | null;
  host: string | null;
  freeBytes: number | null;
  reason?: string;
}

async function plan(): Promise<Plan> {
  vi.resetModules();
  h.state.handlers.clear();
  const mod = await import('../ipc/setup');
  mod.registerSetupHandlers();
  const fn = h.state.handlers.get('setup:install-plan');
  if (!fn) throw new Error('setup:install-plan was never registered');
  return (await fn(fakeEvent)) as Plan;
}

describe('51D — "nothing answered" and "it answered and said nothing" are different plans', () => {
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    for (const v of AIR_GAP_VARS) { savedEnv[v] = process.env[v]; delete process.env[v]; }
    h.state.probed.length = 0;
    h.state.probeBehaviour = 'answers-no-length';
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    for (const v of AIR_GAP_VARS) {
      if (savedEnv[v] === undefined) delete process.env[v];
      else process.env[v] = savedEnv[v] as string;
    }
  });

  // -------------------------------------------------------------------------
  // The defect, in the direction it was found.
  // -------------------------------------------------------------------------

  it('a machine with no network gets source "unreachable", NOT a download with an unknown size', async () => {
    h.state.probeBehaviour = 'socket-error';
    const p = await plan();

    expect(h.state.probed, 'the plan never asked, so this proves nothing').not.toEqual([]);

    // REVERT-CHECK. With `probeInstallerSize` back to `number | null`, this is
    // the assertion that fails and the value it fails with is `'download'` —
    // the plan under which the renderer prints "The server did not say how
    // large the file is" and leaves Start enabled.
    expect(p.source).toBe('unreachable');

    // Nothing is quoted about a transaction that did not happen.
    expect(p.sizeBytes).toBeNull();
    // The host is still named: it is what the user checks, and it was read from
    // the URL rather than from any response.
    expect(p.host).toBe('ollama.com');
  });

  it('a server that answers without a Content-Length is still a DOWNLOAD, size unknown', async () => {
    h.state.probeBehaviour = 'answers-no-length';
    const p = await plan();

    // This is the sentence `engineConfirm.sizeUnknown` was written for, and it
    // is TRUE here: a server answered and declared no length. The fix must not
    // sweep this case into 'unreachable' — that would trade a false "the server
    // said" for a false "nothing answered", which is the same defect mirrored.
    expect(p.source).toBe('download');
    expect(p.sizeBytes).toBeNull();
  });

  it('a redirect that lands and then dies counts as REACHED, not unreachable', async () => {
    h.state.probeBehaviour = 'redirect-then-dead';
    const p = await plan();

    // REVERT-CHECK for the hoisting specifically. Declared per hop,
    // `sawResponse` is false on the failing hop and this reads 'unreachable' —
    // the seven-outcome collapse reintroduced one redirect later, on the exact
    // three-hop chain the live URL takes.
    expect(p.source).toBe('download');
    expect(p.sizeBytes).toBeNull();
    expect(h.state.probed.length, 'the redirect was not followed').toBeGreaterThan(1);
  });

  it('the happy path is untouched: a declared length still produces a priced download', async () => {
    h.state.probeBehaviour = 'answers-length';
    const p = await plan();
    expect(p.source).toBe('download');
    expect(p.sizeBytes).toBe(1_574_272_976);
  });

  it('an air-gapped session still never probes, and "blocked" outranks "unreachable"', async () => {
    process.env.RIGRUN_OFFLINE = '1';
    h.state.probeBehaviour = 'socket-error';
    const p = await plan();

    // The egress gate runs BEFORE the probe, so a classified session produces a
    // policy answer rather than a network one. If this ever reported
    // 'unreachable' it would mean an air-gapped session had dialled out to
    // discover it could not.
    expect(h.state.probed, 'an air-gapped session probed ollama.com').toEqual([]);
    expect(p.source).toBe('blocked');
  });
});
