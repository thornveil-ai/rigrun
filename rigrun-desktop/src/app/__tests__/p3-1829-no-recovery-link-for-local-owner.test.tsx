// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-1829 — "Forgot Password?" is P0-1629's shape surviving one
// widget over.
//
// THE DEFECT. The link sits directly beneath the sign-in form and opens
// `ForgotPasswordForm`, whose only input is `type="email"`. On a LOCAL install
// the sole account is `local-owner`: no address, no mailbox, nothing a reset
// could ever be sent to. So the recovery form under the recovery link is a
// second dead end for exactly the person the first one already failed — the
// P0-161 / P0-171 / P0-175 family, where a credential affordance is offered to
// someone it cannot possibly serve.
//
// OWNER DECISION 2026-09-21 (Jesse): HIDE IT WHEN `installMode` IS
// `local-owner`. Not "relabel", not "disable" — withhold. The link stays for
// every install mode where a mailbox actually exists.
//
// WHY BOTH CASES ARE HERE, AND WHY THE SECOND IS THE ONE THAT MATTERS. This
// repository's signature defect is a fix that quietly removes a working thing:
// hiding the link everywhere would pass a test that only looks at the local
// case, and would take password recovery away from every operator deployment.
// The operator case below is the positive control for that, driven through the
// same component and the same render.
//
// A third case pins the direction of the guard. `UNRESOLVED_INSTALL_MODE` is
// 'operator', so while the preference store is still answering the link is
// shown — page.tsx tests `=== 'local-owner'` rather than `!== 'operator'`, and
// not knowing which install this is must never be grounds for removing a door.
//
// SAFETY: `fetch` is a recorder that answers nothing and throws on everything,
// so no request leaves jsdom toward a backend that may be live on this machine.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';

const UNREACHABLE: BackendReadiness = {
  state: 'unreachable',
  watchedMs: 61_000,
  url: 'http://localhost:8901/health',
  detail: 'RigRun could not start its own server on this computer, so nothing is listening.',
};

/** What `preferences.get('backend_mode')` answers. null = a local install. */
let backendMode: string | null = null;
/** Set to make the preference read never settle, i.e. install mode 'resolving'. */
let backendModeHangs = false;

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
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`connection refused (stubbed, nothing left jsdom): ${url}`);
    }),
  );
}

function installElectronBridge() {
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (key: string) => {
        if (key !== 'backend_mode') return null;
        if (backendModeHangs) return new Promise<string | null>(() => {});
        return backendMode;
      },
      set: async () => {},
      delete: async () => {},
    },
    credentials: { retrieve: async () => null },
    auth: {
      loginLocal: async () => ({ success: false, reason: 'missing', error: 'no local credential' }),
      refreshToken: async () => ({ success: false }),
    },
    backend: {
      getReadiness: async () => UNREACHABLE,
      onReadinessChange: () => () => {},
    },
    setup: { isFirstRun: async () => false },
  };
}

/** The sign-in form, queried by its password input. */
function signInFormPresent(): boolean {
  return document.querySelector('input[type="password"]') !== null;
}

/** The recovery link, by the exact string LoginForm renders. */
function recoveryLink(): HTMLElement | null {
  return screen.queryByRole('button', { name: /forgot password/i });
}

describe('P3-1829: the password-recovery link is withheld where recovery cannot work', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('rigrun_onboarding_completed', 'true');
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
    setTokenAccessor(() => null);
    installMatchMedia();
    installFetchThatNeverAnswers();
    backendMode = null;
    backendModeHangs = false;
    installElectronBridge();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
  });

  it('is ABSENT on a local install, on the very form the local-owner gate hands over to', async () => {
    render(<Home />);

    // A local install with no server gets the gate, not a form (P0-175). The
    // escape hatch on it is the one route to a sign-in form here, and it is
    // exactly where P3-1829 was found.
    await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    fireEvent.click(screen.getByTestId('local-owner-gate-use-another-server'));
    await waitFor(() => expect(signInFormPresent()).toBe(true), { timeout: 10_000 });

    expect(
      recoveryLink(),
      'the recovery link is offered on a local install. Its form asks for an email ' +
        'address; `local-owner` has none and no mailbox, so pressing it lands the ' +
        'user on a second dead end for the same account.',
    ).toBeNull();
  }, 25_000);

  it('IS PRESENT for an operator, where an account with a mailbox actually exists', async () => {
    backendMode = 'remote';
    render(<Home />);

    await waitFor(() => expect(signInFormPresent()).toBe(true), { timeout: 10_000 });
    await waitFor(
      () =>
        expect(
          recoveryLink(),
          'password recovery was taken away from an operator deployment, which is a ' +
            'working feature removed rather than a dead end closed.',
        ).not.toBeNull(),
      { timeout: 10_000 },
    );
  }, 25_000);

  it('IS PRESENT while the install mode is still being resolved', async () => {
    // The preference read never settles, so `installMode` stays at
    // UNRESOLVED_INSTALL_MODE ('operator'). Not knowing must behave exactly as
    // it did before this row, which is why the guard is `=== 'local-owner'`.
    backendModeHangs = true;
    render(<Home />);

    await waitFor(() => expect(signInFormPresent()).toBe(true), { timeout: 10_000 });
    expect(recoveryLink()).not.toBeNull();
  }, 25_000);
});
