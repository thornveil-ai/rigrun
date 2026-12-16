// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-112 — the silent local-owner sign-in survives a slow backend.
//
// WHAT THIS GUARDS. The credential is written by the local server during its
// own startup. `index.ts` waits for `/health` before showing a window, so on a
// normal launch it is already on disk when the renderer mounts. But that wait
// gives up after `BACKEND_HEALTH_TIMEOUT_MS`, a limit whose own comment says it
// exists "to accommodate slow laptops on first run" — and the window is created
// anyway. On a machine that crosses it, a single-shot sign-in fires against a
// server that has not provisioned yet.
//
// Before P0-112 that cost nothing: the desktop forced `-no-auth`, so
// `loginLocal()` was expected to fail and the app ran regardless. Now it is the
// difference between the app having authority and the user staring at a sign-in
// form for a server on their own computer, with no account to type into it,
// until they restart. So the attempt is retried once, when the backend's own
// auth probe reaches 'required' — which it can only do once the server is up,
// which is when the credential exists.
//
// SAFETY. No request leaves jsdom: `fetch` is stubbed, and the desktop-config
// probe is answered locally with a 401.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests } from '@/hooks/useAuth';

const SESSION = {
  accessToken: 'access-token-from-local-owner',
  refreshToken: 'refresh-token',
  userId: 'local-owner-id',
  role: 'admin',
  expiresAt: Date.now() + 3_600_000,
  mfaRequired: false,
};

let loginLocalCalls = 0;
/** How many of the first calls report "no credential yet". */
let failuresBeforeSuccess = 0;

function installMatchMedia() {
  if (typeof window.matchMedia === 'function') return;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

/**
 * The backend is up but requires authentication: `/v1/desktop/config` is not a
 * public path, so a 401 IS the answer. That is the state removing `-no-auth`
 * puts every install into, and the signal the retry keys on.
 */
function installFetchThatDemandsAuth() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v1/desktop/config')) {
        return new Response('', { status: 401 });
      }
      throw new Error(`network blocked in tests: ${url}`);
    }),
  );
}

function installElectronBridge() {
  loginLocalCalls = 0;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        if (loginLocalCalls <= failuresBeforeSuccess) {
          // Exactly what the main process returns when the server has not
          // provisioned the credential yet: a named failure, not a throw.
          return {
            success: false,
            reason: 'missing',
            error: 'RigRun could not sign in to its own server: no local credential at ...',
          };
        }
        return { success: true, session: SESSION };
      },
      refreshToken: async () => ({ success: false }),
    },
    setup: { isFirstRun: async () => false },
  };
}

describe('P0-112: the local-owner sign-in is retried when the backend was slow', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    setTokenAccessor(() => null);
    installMatchMedia();
    installFetchThatDemandsAuth();
    installElectronBridge();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
  });

  it('signs in on the second attempt when the credential was not there yet', async () => {
    failuresBeforeSuccess = 1;
    render(<Home />);

    // The retry is driven by the auth probe reaching a conclusion, so this is
    // not a poll and does not depend on a timer being advanced.
    await waitFor(() => expect(loginLocalCalls).toBeGreaterThanOrEqual(2), { timeout: 5000 });
  });

  it('does not keep retrying forever', async () => {
    // A bounded retry, not a loop. A server that genuinely has no credential
    // must not be hammered on every render.
    failuresBeforeSuccess = 99;
    render(<Home />);

    await waitFor(() => expect(loginLocalCalls).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    const settled = loginLocalCalls;
    await new Promise((r) => setTimeout(r, 300));
    expect(loginLocalCalls).toBe(settled);
    expect(loginLocalCalls).toBeLessThanOrEqual(2);
  });

  it('stops attempting once it has succeeded', async () => {
    failuresBeforeSuccess = 0;
    render(<Home />);

    await waitFor(() => expect(loginLocalCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(loginLocalCalls, 'a successful sign-in was repeated').toBe(1);
  });
});
