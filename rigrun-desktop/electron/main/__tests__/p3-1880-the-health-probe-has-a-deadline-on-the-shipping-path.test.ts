// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1880 — the health probe's deadline was armed on the branch that
 * does not ship.
 *
 * Audit `SHELL-H01` added an `AbortController` with a 5 s timeout, and it was
 * passed only to the browser-fallback `fetch` in `use-backend-status.ts`. The
 * ELECTRON path — the one a packaged build takes — is
 * `getHealth: () => ipcRenderer.invoke('backend:health')` -> `pinnedFetch(...)`
 * with no signal and no timeout. The hook's own comment concedes it: *"notably
 * the Electron IPC path has no abort signal"*. A backend that accepts the
 * connection and never answers stalls the poll loop with no deadline.
 *
 * The evidence that this was an oversight rather than a decision is fifty lines
 * below the defect, in the SAME FILE: `backend:test-connection` builds an
 * `AbortController`, arms a 5 s timer and passes the signal. Two probes to the
 * same endpoint through the same client, one bounded and one not.
 *
 * WHAT THIS MEASURES. The row's weakest half was stated at filing: the
 * mechanism was proven by code path and there was no measured hang. This is
 * the measurement — a `pinnedFetch` that never settles, driven through the
 * REGISTERED HANDLER, which must still answer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Handler = (event: unknown, ...args: never[]) => unknown;
const handlers = new Map<string, Handler>();

const pinnedFetchMock = vi.fn();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      handlers.set(channel, fn);
    },
    emit: vi.fn(),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  app: { getPath: () => '/tmp', isPackaged: false, getAppPath: () => '/app' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from('enc:' + v),
    decryptString: (b: Buffer) => b.toString('utf8').slice(4),
  },
  shell: { openExternal: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) {
      return this.m.has(k) ? this.m.get(k) : d;
    }
    set(k: string, v: unknown) {
      this.m.set(k, v);
    }
    has(k: string) {
      return this.m.has(k);
    }
    delete(k: string) {
      this.m.delete(k);
    }
  }
  return { default: MockStore };
});

vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));
vi.mock('../net-fetch', () => ({
  pinnedFetch: (...args: unknown[]) => pinnedFetchMock(...args),
}));

const FAKE_EVENT = { senderFrame: { url: 'file:///fake' } };

function call(channel: string, ...args: unknown[]) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler registered for ${channel}`);
  return (fn as (e: unknown, ...a: unknown[]) => unknown)(FAKE_EVENT, ...args);
}

beforeEach(async () => {
  handlers.clear();
  pinnedFetchMock.mockReset();
  vi.resetModules();
  const mod = await import('../ipc/backend');
  mod.registerBackendHandlers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('P3-1880 the health probe is bounded on the path that ships', () => {
  it('passes an abort signal to the fetch', async () => {
    pinnedFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', version: '1.2.3' }),
    });

    await call('backend:health');

    expect(pinnedFetchMock).toHaveBeenCalledTimes(1);
    const init = pinnedFetchMock.mock.calls[0][1] as RequestInit | undefined;
    expect(
      init && init.signal,
      'the Electron path reaches pinnedFetch with no signal, so a server that ' +
        'accepts and never answers stalls the poll loop forever',
    ).toBeTruthy();
  });

  it('a backend that accepts and never answers still gets an answer back', async () => {
    vi.useFakeTimers();
    // Never settles on its own. Only a deadline can end this.
    let abortSignal: AbortSignal | undefined;
    pinnedFetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      abortSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        if (!init?.signal) return; // unbounded: nothing will ever end this
        init.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    });

    const pending = call('backend:health') as Promise<Record<string, unknown>>;
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.resolve();

    expect(abortSignal, 'no signal was passed, so nothing can end the probe').toBeTruthy();
    expect(settled, 'the probe never returned; the poll loop is stalled').toBe(true);
    const result = await pending;
    expect(result.status, 'a probe that timed out is not a healthy backend').toBe('unreachable');
  });

  it('a healthy backend is still reported healthy', async () => {
    pinnedFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', version: '1.2.3' }),
    });
    const result = (await call('backend:health')) as Record<string, unknown>;
    expect(result.status).not.toBe('unreachable');
  });
});
