// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1762 -- the session the app itself destroyed is re-established
 * before the user spends a message on it.
 *
 * THE MECHANISM, which is P0-1659's. `cmd/serve/main.go:956` builds
 * `auth.NewJWTService` with no `PrivateKeyPath`, so `internal/auth/jwt.go:147`
 * reaches `rsa.GenerateKey` on every process start: two services built from the
 * same config share no key. Every access token AND every refresh token signed
 * by the previous process is therefore unverifiable, and the refresh path
 * cannot rescue the session because the refresh token carries the dead key too.
 * `backend-process.ts:838` auto-restarts the backend on any crash, so RigRun
 * guarantees this sign-out to itself.
 *
 * MEASURED ON THE PACKAGED APP, 63D: backend killed by PID, the supervisor
 * restarted it, `/health` answered again -- and `main.log` shows NO second
 * `auth:login-local`. The UI kept showing the composer with no gate, the next
 * message 401'd on `POST /api/v1/conversations`, the app fell to "Signed out on
 * this computer", and THE TYPED MESSAGE WAS LOST.
 *
 * THE TRAP IN THE OBVIOUS FIX, and the last case in this file exists only to
 * pin it. `LOGIN_START` is accepted from 'unauthenticated' and 'session_expired'
 * ONLY. From 'authenticated' -- which is exactly the state a window is in when
 * the backend restarts underneath it -- both it and the `LOGIN_SUCCESS` that
 * follows are no-ops. So "call loginLocal again on restart" fetches a perfectly
 * good session and then silently discards it, leaving the dead token in place
 * and the user still one message away from the same 401. The cure is to say the
 * true thing first: the session HAS expired.
 *
 * SAFETY. `fetch` is stubbed and answers nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import {
  __resetSharedAuthMachineForTests,
  getSharedAuthMachine,
} from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';

const url = 'http://localhost:8901/health';
const READY: BackendReadiness = { state: 'ready', watchedMs: 4_000, version: '0.2.0', url };
const GONE: BackendReadiness = { state: 'gone', watchedMs: 5_871, url };

function sessionSignedBy(generation: string) {
  return {
    accessToken: `access-token-signed-by-${generation}`,
    refreshToken: `refresh-token-signed-by-${generation}`,
    userId: 'local-owner-id',
    role: 'admin',
    expiresAt: Date.now() + 3_600_000,
    mfaRequired: false,
  };
}

let loginLocalCalls = 0;
let pushReadiness: ((r: BackendReadiness) => void) | null = null;
let pushRestart: ((e: { generation: number; reason: string }) => void) | null = null;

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

function installFetchThatNeverAnswers() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const u =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`connection refused (stubbed, nothing left jsdom): ${u}`);
    }),
  );
}

function installElectronBridge() {
  loginLocalCalls = 0;
  pushReadiness = null;
  pushRestart = null;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    credentials: { retrieve: async () => null },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        // The server re-registers the same account from the same credential
        // file on every boot, so the sign-in succeeds -- with tokens signed by
        // a DIFFERENT key. That is the whole point: the credential is fine and
        // the session is not.
        return { success: true, session: sessionSignedBy(`process-${loginLocalCalls}`) };
      },
      refreshToken: async () => ({ success: false }),
      onBackendRestarted: (cb: (e: { generation: number; reason: string }) => void) => {
        pushRestart = cb;
        return () => {
          pushRestart = null;
        };
      },
    },
    backend: {
      getReadiness: async () => READY,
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

function currentAccessToken(): string | null {
  return getSharedAuthMachine().getContext().session?.accessToken ?? null;
}

describe('a backend restart does not cost the user a message (P0-1762)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('rigrun_onboarding_completed', 'true');
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
    setTokenAccessor(() => null);
    installMatchMedia();
    installFetchThatNeverAnswers();
    installElectronBridge();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
  });

  it('subscribes to the restart notice at all', async () => {
    render(<Home />);
    await waitFor(() => expect(pushRestart).not.toBeNull(), { timeout: 10_000 });
  }, 20_000);

  it('re-signs in after the supervisor restarts the server, with nothing typed', async () => {
    render(<Home />);

    // Signed in by the machine credential, exactly as a returning user is.
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await waitFor(() => expect(screen.queryByTestId('local-owner-gate')).toBeNull(), {
      timeout: 10_000,
    });
    const dead = currentAccessToken();
    expect(dead).toBe('access-token-signed-by-process-1');

    await waitFor(() => expect(pushRestart).not.toBeNull(), { timeout: 5_000 });
    await waitFor(() => expect(pushReadiness).not.toBeNull(), { timeout: 5_000 });

    // The crash. The supervisor announces it at the moment the process dies,
    // which is earlier than the new one answering -- deliberately, because the
    // session is dead from that instant.
    pushRestart!({ generation: 1, reason: 'crash' });
    pushReadiness!(GONE);

    // And nothing happens yet: there is nothing to sign in to.
    expect(loginLocalCalls).toBe(1);

    // The new process answers.
    pushReadiness!(READY);

    await waitFor(
      () =>
        expect(
          loginLocalCalls,
          'the window never re-established its session. This is 63D verbatim: ' +
            '/health answered again from the new process and main.log shows no ' +
            'second auth:login-local.',
        ).toBe(2),
      { timeout: 10_000 },
    );

    // THE ASSERTION THAT MATTERS. A second call is not the fix -- the fix is
    // that the window is HOLDING the new token afterwards. A re-login that the
    // state machine ignores looks identical from the call count and leaves the
    // user exactly as badly off.
    await waitFor(
      () =>
        expect(
          currentAccessToken(),
          'loginLocal ran and the window is still holding the token signed by the ' +
            'dead process. LOGIN_START is a no-op from authenticated, so the fresh ' +
            'session was fetched and discarded.',
        ).toBe('access-token-signed-by-process-2'),
      { timeout: 10_000 },
    );

    // ...and the app never fell to a gate on the way through.
    expect(screen.queryByTestId('local-owner-gate')).toBeNull();
  }, 30_000);

  it('does NOT sign back in a user who deliberately signed out', async () => {
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await waitFor(() => expect(pushRestart).not.toBeNull(), { timeout: 5_000 });

    // What Sign out does. P0-171/P0-1200: this must survive a crash, or Sign
    // out stops meaning anything the moment the server hiccups.
    getSharedAuthMachine().dispatch({ type: 'LOGOUT' });
    await waitFor(() => expect(screen.getByTestId('local-owner-gate')).toBeTruthy(), {
      timeout: 10_000,
    });

    pushRestart!({ generation: 1, reason: 'crash' });
    pushReadiness!(READY);

    // Give the effect every chance to misbehave.
    await new Promise((r) => setTimeout(r, 300));
    expect(
      loginLocalCalls,
      'a backend crash signed the user back in. Sign out now means "until the ' +
        'server restarts".',
    ).toBe(1);
  }, 30_000);

  // -------------------------------------------------------------------------
  // THE TRAP, pinned. This is a statement about the state machine, and it is
  // the reason `loginLocal` says SESSION_EXPIRE before LOGIN_START.
  // -------------------------------------------------------------------------

  it('LOGIN_START is a no-op from authenticated, which is why the fix says SESSION_EXPIRE first', () => {
    const machine = getSharedAuthMachine();
    machine.dispatch({ type: 'LOGIN_START', email: 'local-owner' });
    machine.dispatch({
      type: 'LOGIN_SUCCESS',
      ...sessionSignedBy('process-1'),
    });
    expect(machine.getContext().state).toBe('authenticated');
    expect(currentAccessToken()).toBe('access-token-signed-by-process-1');

    // The obvious fix: just log in again.
    machine.dispatch({ type: 'LOGIN_START', email: 'local-owner' });
    machine.dispatch({
      type: 'LOGIN_SUCCESS',
      ...sessionSignedBy('process-2'),
    });
    expect(
      currentAccessToken(),
      'if this now reads process-2, the machine accepts a re-login from ' +
        'authenticated and the SESSION_EXPIRE step in useAuth.loginLocal is dead ' +
        'code that should be removed along with this case.',
    ).toBe('access-token-signed-by-process-1');

    // Saying the true thing first is what makes it land.
    machine.dispatch({ type: 'SESSION_EXPIRE' });
    machine.dispatch({ type: 'LOGIN_START', email: 'local-owner' });
    machine.dispatch({
      type: 'LOGIN_SUCCESS',
      ...sessionSignedBy('process-2'),
    });
    expect(currentAccessToken()).toBe('access-token-signed-by-process-2');
    expect(machine.getContext().state).toBe('authenticated');
  });
});
