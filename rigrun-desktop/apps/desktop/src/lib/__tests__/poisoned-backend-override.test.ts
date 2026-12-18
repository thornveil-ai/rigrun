// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-106 / P3-144 — the profiles that are ALREADY poisoned.
//
// backend-url-resolution.test.ts holds the P0-61 line: with nothing configured,
// the browser emits same-origin relative paths. It passed throughout, because
// something WAS configured — src/app/onboarding.tsx pre-filled its backend field
// with `http://localhost:8787` and wrote it unconditionally, in every mode, so
// finishing the wizard left an "explicit override" nobody had typed. api.ts kept
// its side of the bargain and emitted absolute URLs from it.
//
// The write is fixed at the writer (see src/app/__tests__/onboarding-backend-url
// .test.tsx). That does nothing for a machine that already ran the old wizard —
// which is every machine the defect was found on. So the browser read path
// declines this one signature: the Electron default address, stored while the
// chosen mode is local. It only ever NARROWS where a request goes; with no
// override the dev server's rewrites decide, and they default to the same
// address anyway when RIGRUN_SERVER_URL is unset.
//
// SAFETY: no request is issued from this file. It asks api.ts what base it would
// use; it never uses it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/** The address the old wizard wrote on everyone's behalf. */
const POISONED = 'http://localhost:8787';

async function loadApi() {
  vi.resetModules();
  return import('@/lib/api');
}

describe('a backend override the user never typed (P0-106 / P3-144)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('ignores the old wizard\'s stored default when the mode is local', async () => {
    localStorage.setItem('rigrun_backend_url', POISONED);
    localStorage.setItem('rigrun_backend_mode', 'local');

    const api = await loadApi();

    // Same-origin, so the paths stay relative and the proxy routes them.
    expect(api.getBackendUrl()).toBe('');
    expect(api.getApiBaseLive()).toBe('/api/v1');
    expect(api.getApiBaseLive()).not.toContain('8787');

    // And the knock-on that made this worse than one wrong port. Rolling Memory
    // 'auto' derives a SECOND origin by swapping the backend's port to 8096, so
    // a poisoned override put chat completions on :8096 too -- another port that
    // on a developer machine belongs to somebody else's server. There is no port
    // to swap on a same-origin base, so the derivation cannot fire.
    expect(api.getChatCompletionsBase()).toBe('');
    expect(api.getChatCompletionsBase()).not.toContain('8096');
  });

  it('ignores it when no mode was ever recorded either', async () => {
    // A half-written profile: the wizard crashed, or storage was partly cleared.
    // The address is still not one anybody chose.
    localStorage.setItem('rigrun_backend_url', POISONED);

    const api = await loadApi();
    expect(api.getBackendUrl()).toBe('');
  });

  it('ignores a blank override rather than treating "" as a configured address', async () => {
    localStorage.setItem('rigrun_backend_url', '   ');

    const api = await loadApi();
    expect(api.getBackendUrl()).toBe('');
    expect(api.getApiBaseLive()).toBe('/api/v1');
  });

  it('HONOURS the same address when the user chose remote — that is a decision', async () => {
    // Someone running a remote-mode UI against a local tunnel endpoint typed
    // this. The guard is narrow on purpose: it must not become "api.ts second-
    // guesses the user".
    localStorage.setItem('rigrun_backend_url', POISONED);
    localStorage.setItem('rigrun_backend_mode', 'remote');

    const api = await loadApi();
    expect(api.getBackendUrl()).toBe(POISONED);
    expect(api.getApiBaseLive()).toBe(`${POISONED}/api/v1`);
  });

  it('honours any OTHER address in local mode, including another localhost port', async () => {
    // The guard keys on the exact default. A dev who pointed local mode at the
    // backend they started on :8799 gets what they asked for — the point of the
    // whole exercise is that the configured target wins.
    localStorage.setItem('rigrun_backend_url', 'http://localhost:8799');
    localStorage.setItem('rigrun_backend_mode', 'local');

    const api = await loadApi();
    expect(api.getBackendUrl()).toBe('http://localhost:8799');
  });

  it('does not apply the guard in Electron, where that address is the app\'s own backend', async () => {
    // The packaged app spawns its backend on this port; declining it there would
    // break the product to fix a browser-only hazard.
    (window as unknown as Record<string, unknown>).rigrun = {
      preferences: {
        get: async (key: string) => (key === 'backend_url' ? POISONED : null),
        set: async () => {},
        delete: async () => {},
        isAvailable: async () => true,
      },
    };
    localStorage.setItem('rigrun_backend_mode', 'local');

    const api = await loadApi();
    await expect(api.getBackendUrlAsync()).resolves.toBe(POISONED);
  });
});
