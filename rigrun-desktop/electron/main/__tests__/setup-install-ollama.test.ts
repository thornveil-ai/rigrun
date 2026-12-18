// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `setup:install-ollama` — FINISH.md P0-96 path 2.
 *
 * The handler downloaded an .exe from ollama.com into %TEMP% and handed it to
 * `shell.openPath`. Two things were wrong with that beyond the obvious: it is
 * a main-process `https.get`, so neither the renderer's egress fences nor the
 * certificate-pinning verify proc apply to it, and nothing checked what the
 * downloaded file actually was before executing it.
 *
 * These tests drive the real IPC handler. The discriminator for the gate is
 * whether `https.get` was reached at all — a policy that only produces a nicer
 * error message after the bytes are already moving is not a gate.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';

const h = vi.hoisted(() => ({
  state: {
    prefs: new Map<string, string>(),
    /** URLs passed to https.get. Non-empty means egress was attempted. */
    requested: [] as string[],
    /** Paths passed to shell.openPath. Non-empty means a binary was executed. */
    executed: [] as string[],
    /** Verdict the signature check should return. */
    signatureTrusted: true,
    /** When true, https.get synthesises a successful 200 download. */
    downloadSucceeds: false,
    /** What findOllamaBinary() reports after the installer runs. */
    installedBinary: null as string | null,
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    sentStatuses: [] as unknown[],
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

// `componentGet(url, cb).on('error', cb)` — record the URL, then either fail
// the request (default; no test ever reaches the real network) or synthesise a
// successful 200 so the code path AFTER the download can be exercised.
//
// P0-2020. THIS USED TO MOCK `https`, AND MOCKING `https` HERE IS NOW A MOCK OF
// NOTHING. `ipc/setup.ts` no longer imports Node's `https`: the installer probe
// and the installer download issue through `component-net.ts`, on Chromium's
// stack, so they are subject to the session's proxy. A stale `vi.mock('https')`
// would not be consulted by the product at all — the fake would sit there
// looking like an egress fence while the real transport ran underneath it,
// which is this ledger's vacuous-pass shape inside the test that exists to
// prove the fence. The fake bodies are unchanged; only the module moved.
vi.mock('../component-net', () => ({
  componentRequestUrl: vi.fn(() => {
    const handle = {
      on: () => handle,
      setTimeout: () => handle,
      destroy: () => undefined,
      end: () => undefined,
    };
    return handle;
  }),
  componentGet: vi.fn((url: string, onResponse?: (res: unknown) => void) => {
    h.state.requested.push(url);
    if (h.state.downloadSucceeds && onResponse) {
      const body = Readable.from([Buffer.from('MZ pretend installer')]) as unknown as Record<
        string,
        unknown
      >;
      body.statusCode = 200;
      body.headers = {};
      setTimeout(() => onResponse(body), 0);
      return { on: () => ({ on: () => undefined }) };
    }
    const handle = {
      on: (event: string, cb: (err: Error) => void) => {
        if (event === 'error') setTimeout(() => cb(new Error('network disabled in test')), 0);
        return handle;
      },
    };
    return handle;
  }),
}));

const AIR_GAP_VARS = ['RIGRUN_OFFLINE', 'RIGRUN_NO_NETWORK', 'RIGRUN_PARANOID'];
const savedEnv: Record<string, string | undefined> = {};

const fakeEvent = {
  sender: {
    isDestroyed: () => false,
    send: (_channel: string, payload: unknown) => {
      h.state.sentStatuses.push(payload);
    },
    once: vi.fn(),
    removeListener: vi.fn(),
  },
};

async function installOllama() {
  vi.resetModules();
  h.state.handlers.clear();
  const mod = await import('../ipc/setup');
  mod.registerSetupHandlers();
  const handler = h.state.handlers.get('setup:install-ollama');
  if (!handler) throw new Error('setup:install-ollama was never registered');
  return (await handler(fakeEvent)) as { success: boolean; error?: string };
}

describe('setup:install-ollama egress gate (P0-96)', () => {
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    for (const v of AIR_GAP_VARS) {
      savedEnv[v] = process.env[v];
      delete process.env[v];
    }
    h.state.prefs.clear();
    h.state.requested.length = 0;
    h.state.executed.length = 0;
    h.state.sentStatuses.length = 0;
    h.state.signatureTrusted = true;
    h.state.downloadSucceeds = false;
    h.state.installedBinary = null;

    // The download path is win32-only; pin the platform so the test means the
    // same thing on every developer machine and in CI.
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

  it('attempts the download at UNCLASSIFIED with no air-gap flag', async () => {
    const result = await installOllama();
    // The request fails (no network in tests) but the gate let it through,
    // which is what this asserts.
    expect(h.state.requested).toHaveLength(1);
    expect(h.state.requested[0]).toContain('ollama.com');
    expect(result.success).toBe(false);
  });

  it.each(['CUI', 'FOUO', 'SECRET'])('does not reach the network at %s', async (level) => {
    h.state.prefs.set('rigrun.prefs.classification', level);
    const result = await installOllama();

    expect(h.state.requested, 'a classified session still downloaded an installer').toEqual([]);
    expect(result.success).toBe(false);
    expect(result.error).toContain(level);
  });

  it.each(AIR_GAP_VARS)('does not reach the network when %s is set', async (v) => {
    process.env[v] = '1';
    const result = await installOllama();

    expect(h.state.requested, 'an air-gapped deployment still called out to ollama.com').toEqual([]);
    expect(result.success).toBe(false);
    expect(result.error).toContain('air-gapped');
  });

  it('points a blocked user at the offline install route', async () => {
    process.env.RIGRUN_OFFLINE = '1';
    const result = await installOllama();
    expect(result.error).toContain('resources/ollama');
  });

  it('executes the installer once it is downloaded AND correctly signed', async () => {
    // Establishes the control for the test below: with a successful download
    // and a trusted signature, the installer IS launched. Without this the
    // "does not execute" assertion would pass for the wrong reason.
    h.state.downloadSucceeds = true;
    h.state.signatureTrusted = true;
    h.state.installedBinary = 'C:\Program Files\Ollama\ollama.exe';
    const result = await installOllama();
    expect(h.state.requested).toHaveLength(1);
    expect(h.state.executed).toHaveLength(1);
    expect(result.success).toBe(true);
  }, 20_000);

  it('never executes a downloaded binary that fails its signature check', async () => {
    h.state.downloadSucceeds = true;
    h.state.signatureTrusted = false;
    // Set so that code which DOES launch the installer finishes promptly and
    // fails on the assertion below rather than on a polling timeout.
    h.state.installedBinary = 'C:\Program Files\Ollama\ollama.exe';
    const result = await installOllama();

    expect(h.state.requested).toHaveLength(1);
    expect(
      h.state.executed,
      'an installer that failed Authenticode verification was handed to the shell',
    ).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.error).toContain('code-signature');
  }, 20_000);
});
