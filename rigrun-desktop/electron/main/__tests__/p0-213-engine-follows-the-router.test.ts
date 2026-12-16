// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-213 — the lifecycle manager and the router disagreed about which
 * engine is "the" engine.
 *
 * WHAT WAS WRONG
 * --------------
 * `electron/main/ollama-manager.ts` opened with
 *
 *     const OLLAMA_API = 'http://127.0.0.1:11434';
 *
 * and every function in the file addressed it: the readiness probe, the model
 * list, the pull, and `ensureOllamaRunning()`, which decides whether to spawn
 * `ollama serve`. Nothing in it ever read `chat_backend.base_url` — the field
 * go-server publishes on /health precisely to say which model server chat was
 * retargeted at (internal/server/chat_backend_status.go: it probes its
 * configured address, and when that does not answer it sweeps and ADOPTS
 * whatever does).
 *
 * So on a machine where the engine is not loopback — the owner's own RTX PRO
 * 6000 box over Tailscale is exactly this case — the desktop supervised one
 * process while the router talked to another. Every status it reported was
 * about the wrong machine, and each half was internally honest, which is why
 * nothing looked broken. Same shape as the rolling-alias defect (P3-82).
 *
 * WHAT THESE ASSERT
 * -----------------
 * The discriminator is never "does it return the right boolean" — the old code
 * returned a perfectly correct boolean about 127.0.0.1. It is WHICH ADDRESS WAS
 * DIALLED, and WHETHER A PROCESS WAS SPAWNED. Both are observed directly: fetch
 * is captured, and `child_process.spawn` is mocked to record every call so that
 * "it started a second engine nobody will use" is a visible event rather than
 * an inference.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    /** Every URL fetch() was called with, in order. */
    fetched: [] as string[],
    /** Every command child_process.spawn() was asked to start. */
    spawned: [] as string[],
    /** Hosts whose /api/tags should answer 200. Everything else refuses. */
    reachable: new Set<string>(),
    /** Paths fs.existsSync should report as present. */
    presentPaths: new Set<string>(),
  },
}));

// The remote half of the choice above. `net-fetch.ts` imports `net` from
// electron, which does not exist outside a real Electron process.
vi.mock('electron', () => ({
  net: { fetch: vi.fn((url: string) => answer(url)) },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('child_process', () => {
  const api = {
  spawn: vi.fn((cmd: string) => {
    h.state.spawned.push(cmd);
    // A process object that never becomes ready. Nothing in these tests wants a
    // successful local start; the assertion is that no start is attempted.
    return {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn(),
      kill: vi.fn(),
      pid: 4242,
    };
  }),
  execFileSync: vi.fn(() => {
    throw new Error('not on PATH');
  }),
  ChildProcess: class {},
  };
  return { ...api, default: api };
});

vi.mock('fs', () => {
  const api = {
    existsSync: (p: string) => h.state.presentPaths.has(p),
    statSync: () => ({ isDirectory: () => true }),
    statfsSync: () => ({ bavail: 1000, bsize: 1_000_000 }),
  };
  return { ...api, default: api };
});

let manager: typeof import('../ollama-manager');

/**
 * One world, reachable from either network stack.
 *
 * FINISH.md P0-2021. `engineFetch` now CHOOSES: a loopback engine keeps
 * undici's global `fetch` (no TLS, no proxy resolution for an IPC-ish call),
 * and a remote engine goes through Chromium's `net.fetch` so the certificate
 * verify proc, the OS trust store and the session proxy apply. Every case in
 * this file is about WHICH HOST was probed, not which stack reached it, so the
 * harness answers identically on both and records into the same list. A
 * harness that only stubbed one would have reported P0-2021's fix as a P0-213
 * regression.
 */
async function answer(url: string): Promise<unknown> {
  h.state.fetched.push(String(url));
  const origin = new URL(String(url)).host;
  if (!h.state.reachable.has(origin)) throw new Error('ECONNREFUSED');
  return {
    ok: true,
    status: 200,
    json: async () => ({ models: [{ name: 'gemma4:26b', size: 18_604_148_513 }] }),
  };
}

function installFetch(): void {
  vi.stubGlobal('fetch', vi.fn(answer));
}

beforeEach(async () => {
  vi.resetModules();
  h.state.fetched = [];
  h.state.spawned = [];
  h.state.reachable = new Set();
  h.state.presentPaths = new Set();
  delete process.env.OLLAMA_HOST;
  installFetch();
  manager = await import('../ollama-manager');
  manager.resetRouterChatBackend();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OLLAMA_HOST;
});

// ---------------------------------------------------------------------------

describe('the engine address follows the router (P0-213)', () => {
  it('assumes 127.0.0.1 only when nothing has said otherwise, and says it is an assumption', () => {
    const ep = manager.getEngineEndpoint();
    expect(ep.url).toBe('http://127.0.0.1:11434');
    expect(ep.host).toBe('127.0.0.1:11434');
    expect(ep.onThisMachine).toBe(true);
    // The label is the point. The old constant made the same claim with no way
    // to tell it apart from a measured one.
    expect(ep.source).toBe('assumed-local');
  });

  it('adopts the address the router adopted', () => {
    manager.setRouterChatBackend({
      state: 'adopted',
      baseUrl: 'http://192.0.2.64:11434',
    });
    const ep = manager.getEngineEndpoint();
    expect(ep.host).toBe('192.0.2.64:11434');
    expect(ep.onThisMachine).toBe(false);
    expect(ep.source).toBe('router-adopted');
  });

  it('follows a configured remote address even while the router is still searching', () => {
    // `searching` and `none` name the address being RETRIED. Reporting on
    // 127.0.0.1 while the router retries a tailnet host is the same lie in a
    // quieter voice.
    manager.setRouterChatBackend({ state: 'none', baseUrl: 'http://rig.tail1234.ts.net:11434' });
    const ep = manager.getEngineEndpoint();
    expect(ep.host).toBe('rig.tail1234.ts.net:11434');
    expect(ep.onThisMachine).toBe(false);
    expect(ep.source).toBe('router-configured');
  });

  it("honours Ollama's own OLLAMA_HOST when the router has not spoken", () => {
    process.env.OLLAMA_HOST = '10.0.0.5:11434';
    const ep = manager.getEngineEndpoint();
    expect(ep.host).toBe('10.0.0.5:11434');
    expect(ep.source).toBe('ollama-host-env');
    expect(ep.onThisMachine).toBe(false);
  });

  it('prefers the router over OLLAMA_HOST, because the router is what chat uses', () => {
    process.env.OLLAMA_HOST = '10.0.0.5:11434';
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });
    expect(manager.getEngineEndpoint().host).toBe('192.0.2.64:11434');
  });

  it('treats a loopback router address as this machine, by the URL and not by the label', () => {
    manager.setRouterChatBackend({ state: 'ready', baseUrl: 'http://localhost:11434' });
    const ep = manager.getEngineEndpoint();
    expect(ep.source).toBe('router-configured');
    expect(ep.onThisMachine).toBe(true);
  });

  it('falls through rather than throwing on an address it cannot parse', () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'not a url' });
    const ep = manager.getEngineEndpoint();
    expect(ep.host).toBe('127.0.0.1:11434');
    expect(ep.source).toBe('assumed-local');
  });
});

describe('status is reported about the machine that is answering (P0-213)', () => {
  it('probes the adopted host, not 127.0.0.1', async () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });
    h.state.reachable.add('192.0.2.64:11434');

    await expect(manager.isOllamaRunning()).resolves.toBe(true);
    expect(h.state.fetched).toEqual(['http://192.0.2.64:11434/api/tags']);
    // The old code dialled this and reported false while chat streamed.
    expect(h.state.fetched.join(' ')).not.toContain('127.0.0.1');
  });

  it('lists the models the ENGINE has, not the ones this machine has', async () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });
    h.state.reachable.add('192.0.2.64:11434');

    const models = await manager.listModels();
    expect(models).toEqual([{ name: 'gemma4:26b', size: 18_604_148_513 }]);
    expect(h.state.fetched).toContain('http://192.0.2.64:11434/api/tags');
  });

  it('names the host, the source, and who is supervising it', async () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });
    h.state.reachable.add('192.0.2.64:11434');

    const status = await manager.getEngineStatus();
    expect(status.running).toBe(true);
    expect(status.host).toBe('192.0.2.64:11434');
    expect(status.source).toBe('router-adopted');
    expect(status.onThisMachine).toBe(false);
    // The honest answer to "who is looking after this", and the question the
    // old code never asked.
    expect(status.supervised).toBe(false);
  });

  it('still supervises a genuinely local engine', async () => {
    h.state.reachable.add('127.0.0.1:11434');
    const status = await manager.getEngineStatus();
    expect(status.running).toBe(true);
    expect(status.onThisMachine).toBe(true);
    expect(status.supervised).toBe(true);
  });
});

describe('nothing is started on a machine the router is not using (P0-213)', () => {
  it('does not spawn a local engine when the remote one is down', async () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });
    // Nothing is reachable: the remote engine is off.
    h.state.presentPaths.add('C:\\Program Files\\Ollama\\ollama.exe');
    h.state.presentPaths.add('/usr/local/bin/ollama');

    await expect(manager.ensureOllamaRunning()).resolves.toBe(false);

    // THE assertion. A local `ollama serve` here is a second engine on a second
    // machine that the router will never send a token to, and the old code
    // would then have reported it as the engine.
    expect(h.state.spawned).toEqual([]);
    expect(h.state.fetched.join(' ')).toContain('192.0.2.64');
  }, 20_000);

  it('reports the remote engine as up without starting anything', async () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });
    h.state.reachable.add('192.0.2.64:11434');

    await expect(manager.ensureOllamaRunning()).resolves.toBe(true);
    expect(h.state.spawned).toEqual([]);
  });

  it('still starts a local engine when the engine really is local', async () => {
    // The control. Refusing to supervise must be about locality, not a blanket
    // refusal that would break the ordinary single-machine install.
    h.state.presentPaths.add('C:\\Program Files\\Ollama\\ollama.exe');
    h.state.presentPaths.add('/usr/local/bin/ollama');

    const started = manager.ensureOllamaRunning();
    // The mocked child never becomes ready, so this resolves false after the
    // readiness loop — but a spawn was attempted, which is the discriminator.
    await Promise.race([started, new Promise((r) => setTimeout(r, 1200))]);
    expect(h.state.spawned.length).toBeGreaterThan(0);
  }, 20_000);
});

describe('a pull is not promised against the wrong disk (P0-213)', () => {
  it('says which machine the bytes land on and measures no local volume', () => {
    manager.setRouterChatBackend({ state: 'adopted', baseUrl: 'http://192.0.2.64:11434' });

    const store = manager.getModelStoreInfo();
    expect(store.source).toBe('remote');
    expect(store.engineHost).toBe('192.0.2.64:11434');
    expect(store.confirmed).toBe(false);
    // Not a number read off THIS disk for a transfer landing on another. The
    // confirmation dialog puts this figure in front of a user before a
    // multi-gigabyte pull, so a plausible wrong one is worse than none.
    expect(store.freeBytes).toBeNull();
    expect(store.path).toBe('');
  });

  it('still reports this machine when the engine is on it', () => {
    const store = manager.getModelStoreInfo();
    expect(store.source).not.toBe('remote');
    expect(store.engineHost).toBeUndefined();
    expect(store.path).not.toBe('');
  });
});
