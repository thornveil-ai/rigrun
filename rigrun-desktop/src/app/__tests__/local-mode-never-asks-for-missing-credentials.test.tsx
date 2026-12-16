// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-175 and P0-171 — the last two ways to the sign-in wall.
//
// WHAT SURVIVED P0-161. That item removed the credential form for a server that
// is STILL STARTING, and measured `null` across 66 seconds to prove it. Two
// routes to the same screen were left:
//
//   P0-175  The server is not running at all — the binary is missing, the port
//           could not be taken, or it crashed. `unreachable` is not `starting`,
//           so the form appeared. On a LOCAL install that form is for
//           `local-owner`, whose password is 47 random characters in
//           local-credential.json. There is nothing to type into it.
//   P0-171  Sign out is the only escape from the lock screen, and
//           `localOwnerSignedIn` suppresses the silent sign-in after the first
//           success. So signing out landed on that same unfillable form.
//
// AND THE PART THAT MUST NOT REGRESS. P0-71 exists because the sign-in form was
// once unreachable, and an operator who runs their own server and points RigRun
// at it needs it — including, especially, when that server is down. The third
// case below is that deployment, and it is a POSITIVE control: the form is
// asserted PRESENT with the notice naming the address, in the same 'unreachable'
// state where a local install is now given a different screen entirely.
//
// SAFETY. :8787 on this machine may be a live backend. `fetch` is stubbed with a
// recorder that answers nothing and throws on everything, and the last case
// asserts the recorder never saw an absolute URL.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests, getSharedAuthMachine } from '@/hooks/useAuth';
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

const UNREACHABLE: BackendReadiness = {
  state: 'unreachable',
  watchedMs: 61_000,
  url: 'http://localhost:8901/health',
  detail: 'RigRun could not start its own server on this computer, so nothing is listening.',
};

const READY: BackendReadiness = {
  state: 'ready',
  watchedMs: 4_000,
  version: '0.2.0',
  url: 'http://localhost:8901/health',
};

let attempted: string[] = [];
let loginLocalCalls = 0;
let loginLocalSucceeds = true;
let pushReadiness: ((r: BackendReadiness) => void) | null = null;
let initialReadiness: BackendReadiness | null = null;
/** What `preferences.get('backend_mode')` answers. null = a local install. */
let backendMode: string | null = null;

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
 * Nothing answers, ever. The state both P0-175 and P0-71 are about: a local
 * install with no server, and an operator's server that is down, produce
 * exactly this and used to be rendered identically.
 */
function installFetchThatNeverAnswers() {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempted.push(url);
      throw new Error(`connection refused (stubbed, nothing left jsdom): ${url}`);
    }),
  );
}

function installElectronBridge() {
  loginLocalCalls = 0;
  pushReadiness = null;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (key: string) => (key === 'backend_mode' ? backendMode : null),
      set: async () => {},
      delete: async () => {},
    },
    credentials: { retrieve: async () => null },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        return loginLocalSucceeds
          ? { success: true, session: SESSION }
          : { success: false, reason: 'missing', error: 'no local credential' };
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

/** The sign-in form, queried by its password input — /password/i also matches "Forgot Password?". */
function signInFormPresent(): boolean {
  return document.querySelector('input[type="password"]') !== null;
}

describe('a local install is never asked for credentials that do not exist', () => {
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
    loginLocalSucceeds = true;
    initialReadiness = UNREACHABLE;
    installElectronBridge();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
  });

  // -------------------------------------------------------------------------
  // P0-175
  // -------------------------------------------------------------------------

  it('explains that the server is not running, instead of showing a sign-in form', async () => {
    render(<Home />);

    const gate = await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(gate.getAttribute('data-reason')).toBe('server-absent');

    expect(
      signInFormPresent(),
      'a local install with no server was shown an email/password form. The only ' +
        'account on it is local-owner, whose password is 47 random characters in ' +
        'local-credential.json — there is nothing to type.',
    ).toBe(false);

    // The server's own last sentence, verbatim, and a thing to press.
    expect(screen.getByText(/could not start its own server/i)).toBeTruthy();
    expect(screen.getByTestId('local-owner-gate-primary')).toBeTruthy();
  }, 20_000);

  it('is not a spinner: the button asks again, and says so when nothing changed', async () => {
    render(<Home />);
    await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });

    const before = attempted.length;
    fireEvent.click(screen.getByTestId('local-owner-gate-primary'));

    // A REAL request, not a re-render. Same probe the startup path uses.
    await waitFor(() => expect(attempted.length).toBeGreaterThan(before), { timeout: 5_000 });

    // ...and nothing answered it, which the screen states rather than leaving
    // the user to guess whether the press did anything at all.
    await waitFor(() => expect(screen.getByTestId('local-owner-gate-still-failing')).toBeTruthy(), {
      timeout: 5_000,
    });
  }, 20_000);

  it('clears itself, with no user action, when the server finally answers', async () => {
    render(<Home />);
    await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(loginLocalCalls).toBe(0);

    await waitFor(() => expect(pushReadiness).not.toBeNull(), { timeout: 5_000 });
    pushReadiness!(READY);

    await waitFor(() => expect(loginLocalCalls).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
    await waitFor(() => expect(screen.queryByTestId('local-owner-gate')).toBeNull(), {
      timeout: 10_000,
    });
    expect(signInFormPresent()).toBe(false);
  }, 25_000);

  // -------------------------------------------------------------------------
  // P3-279 — the screen names the value that failed, and page.tsx hands it over
  //
  // 39B claimed this gate 'names the port'. 39D checked it in the packaged app
  // with RIGRUN_BACKEND_PORT=not-a-port and refuted that half: it named
  // `http://localhost:8787/health` first, then a randomly allocated port, and
  // never `not-a-port`. Both numbers were real; neither was the user's. 8787 is
  // the default the base URL falls back to when port resolution fails, so the
  // screen was reporting its own fallback as the fault.
  //
  // The component's precedence rule is pinned by
  // local-owner-gate-names-the-failing-value.test.tsx. THIS case is the wiring:
  // that page.tsx actually passes `offendingPort` from the readiness state into
  // the screen. Given this repository's signature defect — a complete feature
  // whose halves were never joined — the component test alone would prove
  // nothing about what a user sees.
  // -------------------------------------------------------------------------

  it('names the port value the user supplied, and not the default it fell back to', async () => {
    initialReadiness = {
      state: 'unreachable',
      watchedMs: 0,
      // Deliberately the misleading pair 39D observed: the watcher is pointed at
      // the DEFAULT address, because a failed resolution never rewrote it.
      url: 'http://localhost:8787/health',
      detail:
        'RIGRUN_BACKEND_PORT is set to "not-a-port", which is not a port number ' +
        '(expected 1-65535). RigRun did not start its server. Fix or clear ' +
        'RIGRUN_BACKEND_PORT and restart.',
      offendingPort: 'not-a-port',
    };
    render(<Home />);

    const gate = await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(gate.getAttribute('data-reason')).toBe('server-absent');
    expect(
      gate.getAttribute('data-offending-port'),
      'page.tsx did not pass the offending value through, so the screen has nothing ' +
        'to name but the address it fell back to — which is the refuted claim.',
    ).toBe('not-a-port');

    const shown = gate.textContent ?? '';
    expect(shown, 'the screen never names not-a-port, the value the user set').toContain(
      'not-a-port',
    );
    expect(
      shown.replace(/not-a-port/g, ''),
      'the screen still sends the reader to 8787 — a port this run never tried and ' +
        'the user never mentioned. Naming a port the user did not supply, in an ' +
        'error about a port, is worse than naming none.',
    ).not.toContain('8787');
  }, 20_000);

  // -------------------------------------------------------------------------
  // P0-71 — THE POSITIVE CONTROL. Same 'unreachable', opposite deployment.
  // -------------------------------------------------------------------------

  it('DOES show the sign-in form to an operator whose remote server is down', async () => {
    backendMode = 'remote';
    render(<Home />);

    await waitFor(() => expect(signInFormPresent()).toBe(true), { timeout: 10_000 });
    // ...and it stays. The form also renders while the probe is in flight, so
    // an early snapshot would prove nothing.
    await waitFor(() => expect(screen.queryByText(/Could not reach the backend/i)).not.toBeNull(), {
      timeout: 15_000,
    });
    expect(
      signInFormPresent(),
      'P0-71 regressed: an operator pointing RigRun at a server they run lost the ' +
        'only way to sign in, which is the defect the local-mode gate must not cause.',
    ).toBe(true);
    expect(screen.queryByTestId('local-owner-gate')).toBeNull();
  }, 25_000);

  it('keeps the sign-in form one click away even on a local install', async () => {
    render(<Home />);
    await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(signInFormPresent()).toBe(false);

    // Mode detection reads a preference, and preferences can be absent or
    // stale. If this screen ever appears on an operator's install, the escape
    // is here and P0-71's deployment is not locked out by P0-175's fix.
    fireEvent.click(screen.getByTestId('local-owner-gate-use-another-server'));
    await waitFor(() => expect(signInFormPresent()).toBe(true), { timeout: 5_000 });
  }, 20_000);

  // -------------------------------------------------------------------------
  // P0-171
  // -------------------------------------------------------------------------

  it('offers a button, not a password field, after the owner signs out', async () => {
    initialReadiness = READY;
    render(<Home />);

    // Signed in by the machine credential, with nothing typed.
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await waitFor(() => expect(screen.queryByTestId('local-owner-gate')).toBeNull(), {
      timeout: 10_000,
    });

    // What Sign out on the lock screen does. `logout()` dispatches exactly this
    // and then wipes the stores.
    getSharedAuthMachine().dispatch({ type: 'LOGOUT' });

    const gate = await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(gate.getAttribute('data-reason')).toBe('signed-out');
    expect(
      signInFormPresent(),
      'signing out landed on a credential form for local-owner — the 47-character ' +
        'random string in local-credential.json, which no user has ever seen.',
    ).toBe(false);

    // The automatic sign-in stayed shut, so Sign out still means something...
    expect(loginLocalCalls).toBe(1);

    // ...and the way back in is a press, not a guess.
    fireEvent.click(screen.getByTestId('local-owner-gate-primary'));
    await waitFor(() => expect(loginLocalCalls).toBe(2), { timeout: 5_000 });
    await waitFor(() => expect(screen.queryByTestId('local-owner-gate')).toBeNull(), {
      timeout: 10_000,
    });
  }, 30_000);

  it('says the server has no credential for this machine, rather than asking for one', async () => {
    initialReadiness = READY;
    loginLocalSucceeds = false;
    render(<Home />);

    const gate = await waitFor(
      () => {
        const el = screen.getByTestId('local-owner-gate');
        expect(el.getAttribute('data-reason')).toBe('no-credential');
        return el;
      },
      { timeout: 10_000 },
    );
    expect(gate.getAttribute('data-reason')).toBe('no-credential');
    expect(signInFormPresent()).toBe(false);
    expect(screen.getByTestId('local-owner-gate-primary')).toBeTruthy();
  }, 20_000);

  it('never reached an absolute URL, and never the developer port', async () => {
    render(<Home />);
    await waitFor(() => expect(attempted.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(attempted.filter((u) => u.includes('8787'))).toEqual([]);
    expect(attempted.filter((u) => /^[a-z]+:\/\//i.test(u))).toEqual([]);
  }, 20_000);
});
