// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1200 — SIGN OUT DID NOT SURVIVE A RELOAD OR A RESTART.
// ---------------------------------------------------------------------------
//
// P0-981 made the sidebar's Sign out call the server, and P0-171 gave it a
// screen to land on. The wave-57 packaged lane then measured the third layer
// and found it absent: `page.reload()` on the signed-out screen came back
// fully signed in at the chat composer, a full `goto` did the same, and killing
// the process and relaunching the installed app did the same — the signed-out
// screen was never shown again.
//
// THE GUARD WAS A `useRef`. `localOwnerSignedIn` (page.tsx) is the only thing
// stopping the silent local-owner sign-in from running a second time, and a ref
// lives in the React instance, so every renderer teardown reset it to `false`.
// The file's own comment states the property the code could not hold —
// "The automatic path must not run again after a success — that is what makes
// Sign out mean something" — and the product's copy is the specification:
// "Sign back in WHENEVER YOU ARE READY", beside a button that does it.
//
// WHY THE EXISTING COVERAGE PASSED AGAINST THE DEFECT. The P0-171 case in
// local-mode-never-asks-for-missing-credentials.test.tsx signs out and asserts
// the gate screen, all inside ONE mounted tree. The ref is intact for the whole
// of it, so the test cannot tell the fix from the defect. **A test that does
// not survive a simulated restart proves nothing about this item**, which is
// why every case below tears the tree down, resets the module-level auth
// machine and readiness store exactly as a fresh renderer would, and renders
// again against a preference store that PERSISTS across the boundary — the one
// thing a real restart keeps.
//
// WHAT PERSISTS, AND WHAT MUST NOT. The durable fact is "this owner signed out
// DELIBERATELY", not "no session exists". Auto-sign-in on a fresh machine is
// the feature; suppressing it forever because somebody once signed out would be
// a different defect. So the positive control below is a machine that never
// signed out signing itself in on every boot, and the clearing case is a
// deliberate sign-in — after which a restart signs in automatically again.
//
// NOT COVERED HERE, deliberately, and named so the blind spot is not mistaken
// for coverage: that the sidebar's menu item reaches `signOut` at all is
// P0-981, pinned by features/sidebar/__tests__/
// p0-980-the-client-reads-the-servers-fields.test.tsx. This file drives
// `useAuth().signOut()` — the function that item wired — and is about what
// happens to the NEXT launch.
//
// SAFETY. :8787 on this machine may be a live backend. `fetch` is stubbed to
// throw on everything, so the POST /auth/logout inside signOut never leaves
// jsdom; the sign-out proceeds anyway, which is `signOut`'s documented
// behaviour when the server cannot be reached.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, act, renderHook } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests, useAuth } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';
import { LOCAL_OWNER_SIGNED_OUT_KEY } from '@/lib/local-owner-signout';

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
  watchedMs: 4_000,
  version: '0.2.0',
  url: 'http://localhost:8901/health',
};

/**
 * THE DISK. Survives every simulated restart below, and nothing else does —
 * that is the whole instrument.
 */
let stored = new Map<string, string>();
/** When set, reading THIS key rejects, as preferences:get does for a value it cannot decrypt. */
let readThrows = false;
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

/**
 * A fresh renderer process attached to the SAME machine. The preference map is
 * not re-created here: a restart keeps the disk and loses everything else.
 */
function bootRenderer() {
  loginLocalCalls = 0;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (key: string) => {
        // A local install: `backend_mode` unset means local (see install-mode.ts).
        if (key === 'backend_mode') return null;
        if (key === LOCAL_OWNER_SIGNED_OUT_KEY && readThrows) {
          throw new Error(`Preference "${key}" is set but could not be read: keychain locked`);
        }
        return stored.get(key) ?? null;
      },
      set: async (key: string, value: string) => {
        stored.set(key, value);
      },
      delete: async (key: string) => {
        stored.delete(key);
      },
    },
    credentials: { retrieve: async () => null },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        return { success: true, session: { ...SESSION, expiresAt: Date.now() + 3_600_000 } };
      },
      refreshToken: async () => ({ success: false }),
    },
    backend: {
      getReadiness: async () => READY,
      onReadinessChange: () => () => {},
    },
    setup: { isFirstRun: async () => false },
  };
}

/** Everything a process restart destroys, destroyed. */
function killRenderer() {
  cleanup();
  __resetSharedAuthMachineForTests();
  __resetBackendReadinessStoreForTests();
  setTokenAccessor(() => null);
  delete (window as unknown as Record<string, unknown>).rigrun;
}

/** Sign out the way the sidebar does — `useAuth().signOut()`, the P0-981 function. */
async function deliberateSignOut() {
  const { result, unmount } = renderHook(() => useAuth());
  await act(async () => {
    await result.current.signOut();
  });
  unmount();
}

function signInFormPresent(): boolean {
  return document.querySelector('input[type="password"]') !== null;
}

/** The app reached the point where it would show chat: no gate, no form. */
async function expectSignedIn() {
  await waitFor(() => expect(screen.queryByTestId('local-owner-gate')).toBeNull(), {
    timeout: 10_000,
  });
  expect(signInFormPresent()).toBe(false);
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('rigrun_onboarding_completed', 'true');
  stored = new Map<string, string>();
  readThrows = false;
  __resetSharedAuthMachineForTests();
  __resetBackendReadinessStoreForTests();
  setTokenAccessor(() => null);
  installMatchMedia();
  installFetchThatNeverAnswers();
  bootRenderer();
});

afterEach(() => {
  killRenderer();
  vi.unstubAllGlobals();
});

describe('P0-1200: sign out survives the renderer, and the process', () => {
  it('signs itself in on a machine that has never signed out — the feature, not the bug', async () => {
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await expectSignedIn();

    // ...and again on the next launch. Auto-sign-in on a machine whose owner
    // never signed out is the product working; a fix that suppressed it would
    // trade this item for a worse one.
    killRenderer();
    bootRenderer();
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await expectSignedIn();
  }, 40_000);

  it('STAYS signed out across a full restart, which is the measured defect', async () => {
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await expectSignedIn();

    await deliberateSignOut();

    const gate = await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(gate.getAttribute('data-reason')).toBe('signed-out');

    // The fact reached the only thing a restart keeps.
    expect(
      stored.get(LOCAL_OWNER_SIGNED_OUT_KEY),
      'sign-out left no durable record, so the next launch has nothing to read and ' +
        'the automatic path fires again — the whole of P0-1200.',
    ).toBe('true');

    // ---- restart ----
    killRenderer();
    bootRenderer();
    render(<Home />);

    const afterRestart = await waitFor(() => screen.getByTestId('local-owner-gate'), {
      timeout: 10_000,
    });
    expect(
      afterRestart.getAttribute('data-reason'),
      'the app came back signed in. "Sign back in whenever you are ready" is a ' +
        'promise that sign-out lasts until the button is pressed.',
    ).toBe('signed-out');
    expect(
      loginLocalCalls,
      'the silent local-owner sign-in ran on a machine whose owner had signed out.',
    ).toBe(0);
    expect(signInFormPresent()).toBe(false);
  }, 60_000);

  it('a deliberate sign-in clears it, and the launch after that is automatic again', async () => {
    stored.set(LOCAL_OWNER_SIGNED_OUT_KEY, 'true');
    render(<Home />);

    await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(loginLocalCalls).toBe(0);

    // "Sign back in on this computer" — a person pressing a button is not the
    // automatic path, and it is the one thing that must clear the record.
    fireEvent.click(screen.getByTestId('local-owner-gate-primary'));
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await expectSignedIn();
    await waitFor(
      () =>
        expect(
          stored.has(LOCAL_OWNER_SIGNED_OUT_KEY),
          'the record outlived the sign-in that contradicts it, so this machine would ' +
            'never sign itself in again — the opposite defect.',
        ).toBe(false),
      { timeout: 10_000 },
    );

    // ---- restart ----
    killRenderer();
    bootRenderer();
    render(<Home />);
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await expectSignedIn();
  }, 60_000);

  it('an unreadable record is NOT read as "never signed out"', async () => {
    // preferences:get rejects when a value IS set and cannot be decrypted
    // (P3-163) — a locked keychain, a profile copied between machines. Reading
    // that as "no record" would silently undo a sign-out. Reading it as "signed
    // out" costs one press of a button that is already on the screen.
    stored.set(LOCAL_OWNER_SIGNED_OUT_KEY, 'true');
    readThrows = true;
    render(<Home />);

    const gate = await waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
    expect(gate.getAttribute('data-reason')).toBe('signed-out');
    expect(loginLocalCalls).toBe(0);
    expect(signInFormPresent()).toBe(false);
  }, 40_000);
});
