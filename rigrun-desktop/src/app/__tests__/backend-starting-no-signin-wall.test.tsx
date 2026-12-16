// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-161 — the first-run wall.
//
// WHAT WENT WRONG, MEASURED. The desktop waited 30 seconds for the backend's
// /health and then created the window regardless. Cold starts of the real
// server were measured at 47s and 175s. So on a cold first run the automatic
// local-owner sign-in fired against a server that was not listening, failed,
// and the app rendered an EMAIL AND PASSWORD FORM — for a server on the user's
// own machine, whose only account is `local-owner` with a 47-character random
// password in a JSON file, with no "create account" and no "continue as the
// owner of this machine". There was nothing to type. The only recovery anyone
// found was reloading the window; a full app restart did not clear it.
//
// TWO PROPERTIES, AND BOTH HAVE TO HOLD:
//
//  1. While the server says it is STARTING, the sign-in form is not rendered at
//     all. Not rendered with a warning — not rendered. What is shown instead is
//     the phase the server named.
//  2. When the server says READY, the app signs itself in, with no reload and
//     no user action, EVEN AFTER PREVIOUS ATTEMPTS FAILED. The old code capped
//     the attempts at two and spent both before the server existed.
//
// SAFETY. No request leaves jsdom: `fetch` is stubbed and the desktop-config
// probe is answered locally.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';

const SESSION = {
  accessToken: 'access-token-from-local-owner',
  refreshToken: 'refresh-token',
  userId: 'local-owner-id',
  role: 'admin',
  expiresAt: Date.now() + 3_600_000,
  mfaRequired: false,
};

const STARTING: BackendReadiness = {
  state: 'starting',
  phase: 'resolving-chat-backend',
  detail: 'looking for a model server that answers, starting with http://127.0.0.1:8000',
  serverElapsedMs: 23_000,
  watchedMs: 23_100,
  url: 'http://localhost:8901/health',
};

const READY: BackendReadiness = {
  state: 'ready',
  watchedMs: 55_000,
  version: '0.2.0',
  url: 'http://localhost:8901/health',
};

let loginLocalCalls = 0;
/** How many of the first calls report "no credential yet". */
let failuresBeforeSuccess = 0;
let pushReadiness: ((r: BackendReadiness) => void) | null = null;
let initialReadiness: BackendReadiness | null = null;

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
 * The backend requires authentication and says so with a 401, which is the
 * state removing `-no-auth` puts every install into.
 *
 * Deliberately the SAME fixture the old two-attempt test uses: the point is
 * that the readiness signal, not this probe, is what drives the sign-in now.
 */
function installFetchThatDemandsAuth() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v1/desktop/config')) return new Response('', { status: 401 });
      throw new Error(`network blocked in tests: ${url}`);
    }),
  );
}

function installElectronBridge() {
  loginLocalCalls = 0;
  pushReadiness = null;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        if (loginLocalCalls <= failuresBeforeSuccess) {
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
    backend: {
      getReadiness: async () => initialReadiness,
      onReadinessChange: (cb: (r: BackendReadiness) => void) => {
        pushReadiness = cb;
        return () => {
          pushReadiness = null;
        };
      },
    },
    setup: { isFirstRun: async () => false },
  };
}

describe('P0-161: a starting server never produces a sign-in wall', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
    setTokenAccessor(() => null);
    installMatchMedia();
    installFetchThatDemandsAuth();
    installElectronBridge();
    initialReadiness = STARTING;
    failuresBeforeSuccess = 0;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
  });

  it('shows the phase the server named, and no email field, while it is starting', async () => {
    render(<Home />);

    await waitFor(() => expect(screen.getByTestId('backend-starting-screen')).toBeTruthy(), {
      timeout: 5000,
    });

    expect(
      screen.queryByLabelText(/email address/i),
      'an email/password form was rendered for a server that is still starting. ' +
        'There is no account to type into it: the only credential is local-owner with a ' +
        'random password in local-credential.json.',
    ).toBeNull();

    // The server's own words, not a paraphrase.
    expect(screen.getByText(/looking for a model server that answers/i)).toBeTruthy();
    expect(screen.getByTestId('backend-starting-elapsed').textContent).toBe('23s');
  });

  it('signs in when the server reports ready, with no reload and no user action', async () => {
    render(<Home />);
    await waitFor(() => expect(screen.getByTestId('backend-starting-screen')).toBeTruthy(), {
      timeout: 5000,
    });
    expect(loginLocalCalls, 'signed in against a server that was still starting').toBe(0);

    // The transition the main process pushes. No reload, no remount.
    await waitFor(() => expect(pushReadiness).not.toBeNull(), { timeout: 5000 });
    pushReadiness!(READY);

    await waitFor(() => expect(loginLocalCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 });
    await waitFor(() => expect(screen.queryByTestId('backend-starting-screen')).toBeNull(), {
      timeout: 5000,
    });
    expect(screen.queryByLabelText(/email address/i)).toBeNull();
  });

  it('keeps trying past the old two-attempt cap when the credential lands late', async () => {
    // Three failures then a success. The code this replaces stopped at two, and
    // spent both against a server that had not started — which is exactly how a
    // user ended up on a sign-in form with no way out but reloading the window.
    failuresBeforeSuccess = 3;
    render(<Home />);

    await waitFor(() => expect(pushReadiness).not.toBeNull(), { timeout: 5000 });

    for (let i = 0; i < 4; i++) {
      pushReadiness!({ ...READY, watchedMs: READY.watchedMs + i });
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => expect(loginLocalCalls).toBeGreaterThanOrEqual(i + 1), { timeout: 5000 });
    }

    expect(
      loginLocalCalls,
      'the sign-in stopped being attempted before it could succeed',
    ).toBeGreaterThanOrEqual(4);
  });
});
