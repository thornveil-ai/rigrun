// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-171 — the lock that nobody could open.
//
// THE MEASUREMENT THIS RESTS ON. `unlock` does not compare a hash locally: it
// re-runs POST /v1/auth/login with the STORED USERNAME and whatever was typed
// (electron/main/ipc/auth.ts). For a session this app established for itself
// that username is `local-owner`, and that password is the 47-character random
// string in local-credential.json. No string a human can type will ever unlock
// it. Its only other exit, Sign out, landed on a form for the same credential —
// so both ways out were shut.
//
// AND IT WAS NEVER A SECURITY BOUNDARY. The auth machine is constructed
// 'unauthenticated' on every module load, so reloading the window discards the
// locked state and the automatic local-owner sign-in puts the user straight back
// into the app with no password at all. A lock a reload opens protects nobody;
// it only traps the person who does not know that. The second case below
// demonstrates exactly that, so this file does not merely assert a decision —
// it shows the thing the decision is weighed against.
//
// WHAT IS NOT CHANGED, and the third case is the control: a session established
// with a password its user CHOSE still locks on the configured timeout.
//
// SAFETY. `fetch` is stubbed to record and throw. Nothing leaves jsdom.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests, getSharedAuthMachine } from '@/hooks/useAuth';
import { AUTO_LOCK_STORAGE_KEY } from '@/hooks/useInactivity';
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

const READY: BackendReadiness = {
  state: 'ready',
  watchedMs: 3_000,
  version: '0.2.0',
  url: 'http://localhost:8901/health',
};

/** One minute — the shortest auto-lock the Privacy tab offers. */
const ONE_MINUTE = '1';

let loginLocalCalls = 0;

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

function installElectronBridge() {
  loginLocalCalls = 0;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    credentials: { retrieve: async () => 'local-owner' },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        return { success: true, session: SESSION };
      },
      refreshToken: async () => ({ success: false }),
      verifyPassword: async () => ({ success: false, judged: true, reason: 'incorrect-password' }),
    },
    backend: {
      getReadiness: async () => READY,
      onReadinessChange: () => () => {},
    },
    setup: { isFirstRun: async () => false },
  };
}

/**
 * The lock screen, identified by the one line only it renders: `Locked {how
 * long} ago`. Asserted PRESENT in the control case below as well as absent in
 * the other two, so a selector that stopped matching would fail rather than
 * quietly agreeing with every case.
 */
function lockScreenPresent(): boolean {
  return screen.queryByText(/^Locked .+ ago$/i) !== null;
}

/** Push the inactivity timer past the configured minute. */
async function idleForTwoMinutes() {
  await act(async () => {
    vi.advanceTimersByTime(120_000);
    await Promise.resolve();
  });
}

describe('P0-171: auto-lock is not armed for a session whose password nobody knows', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('rigrun_onboarding_completed', 'true');
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, ONE_MINUTE);
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
    setTokenAccessor(() => null);
    installMatchMedia();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        throw new Error(`network blocked in tests: ${url}`);
      }),
    );
    installElectronBridge();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
  });

  it('does not lock a machine-credential session, however long it sits idle', async () => {
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await waitFor(() => expect(getSharedAuthMachine().getContext().state).toBe('authenticated'), {
      timeout: 10_000,
    });

    await idleForTwoMinutes();

    expect(
      getSharedAuthMachine().getContext().state,
      'the app locked a session whose password is 47 random characters in ' +
        'local-credential.json. Nothing typeable unlocks it, and Sign out — its ' +
        'only other exit — lands on a form for the same credential.',
    ).not.toBe('session_locked');
    expect(lockScreenPresent()).toBe(false);
  }, 30_000);

  it('and the lock it declines to arm is one a window reload already opens', async () => {
    // Not a decoration: this is why declining costs no protection. A locked
    // local-owner session survives exactly until someone presses reload.
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });

    // What a reload does to this renderer: fresh modules, so a fresh machine.
    getSharedAuthMachine().dispatch({ type: 'SESSION_LOCK' });
    expect(getSharedAuthMachine().getContext().state).toBe('session_locked');

    cleanup();
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
    render(<Home />);

    await waitFor(() => expect(getSharedAuthMachine().getContext().state).toBe('authenticated'), {
      timeout: 10_000,
    });
    expect(
      lockScreenPresent(),
      'if a reload did NOT clear the lock, declining to arm it would be a real ' +
        'reduction in protection and this fix would need rethinking.',
    ).toBe(false);
  }, 30_000);

  it('still locks a session signed in with a password the user chose', async () => {
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });

    // Sign out, then sign in the way an operator does. The machine-credential
    // marker must not survive that, or the control would be disarmed for the
    // deployment where it works.
    const machine = getSharedAuthMachine();
    act(() => {
      machine.dispatch({ type: 'LOGOUT' });
    });
    await waitFor(() => expect(machine.getContext().state).toBe('unauthenticated'), {
      timeout: 10_000,
    });
    act(() => {
      machine.dispatch({ type: 'LOGIN_START', email: 'operator@example.test' });
      machine.dispatch({
        type: 'LOGIN_SUCCESS',
        accessToken: 'operator-access',
        refreshToken: 'operator-refresh',
        userId: 'operator-id',
        role: 'admin',
        expiresAt: Date.now() + 3_600_000,
        mfaRequired: false,
      });
    });
    await waitFor(() => expect(machine.getContext().state).toBe('authenticated'), {
      timeout: 10_000,
    });

    await idleForTwoMinutes();

    expect(
      machine.getContext().state,
      'auto-lock stopped working for the deployment it is FOR: a session whose ' +
        'password its user chose and can type.',
    ).toBe('session_locked');

    // ...and the screen really is the lock screen, which is also what keeps the
    // `lockScreenPresent()` selector above from being vacuously false in the
    // two cases that assert its ABSENCE.
    await waitFor(() => expect(lockScreenPresent()).toBe(true), { timeout: 10_000 });
  }, 30_000);
});
