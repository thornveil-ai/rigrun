// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-37 — one auth machine owns the token accessor.
//
// WHAT HAPPENED
// -------------
// `useAuth` built its AuthStateMachine with `useRef`, so every caller got a
// PRIVATE one. `page.tsx` is the only component that calls `loginLocal`, so
// page.tsx's machine was the only machine that ever reached 'authenticated'.
// Everything else -- `api-init.tsx`, both sidebar context menus, the account
// settings tab, the template editor -- held a machine permanently stuck in
// 'unauthenticated' and could not tell that from a genuine signed-out session.
//
// That mattered most in `api-init.tsx`, which installs the process-wide token
// accessor that every `apiFetch` reads: it installed
// `() => session?.accessToken ?? null` from a machine that never logged in, i.e.
// `() => null`. It resolved correctly only because `page.tsx` wrote the SAME
// module-level global from a sibling effect that happened to run second, and
// because ApiInit's `[session]` dependency never changed so it never re-fired.
//
// The class was already known: `useSendMessage.ts:352` carries the comment
// "SSE-AUTH FIX: Removed useAuth() -- it created a separate AuthStateMachine
// that never received LOGIN_SUCCESS".
//
// THE ASSERTION
// -------------
// Render the app exactly as `layout.tsx` does -- `<ApiInit />` as a SIBLING of
// the page -- let the page's silent local-owner sign-in succeed, and read the
// token back out of `@/lib/api`. That is the real path: nothing here reaches
// into the hook's internals.
//
// SAFETY
// ------
// No request may leave jsdom. `fetch` is stubbed to record and throw; the last
// case asserts nothing absolute was attempted, and specifically nothing on the
// developer's :8787.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { ApiInit } from '../api-init';
import { getToken, setTokenAccessor } from '@/lib/api';
import { useAuth, __resetSharedAuthMachineForTests } from '@/hooks/useAuth';

let attempted: string[] = [];

const SESSION = {
  accessToken: 'access-token-from-local-owner',
  refreshToken: 'refresh-token',
  userId: 'local-owner',
  role: 'owner',
  expiresAt: Date.now() + 3_600_000,
  mfaRequired: false,
};

function installBlockedFetch() {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempted.push(url);
      throw new Error(`network blocked in tests: ${url}`);
    }),
  );
}

/**
 * The Electron bridge, with the local-owner credential the server provisions on
 * first run. `page.tsx` calls `loginLocal()` once on mount; that is the only
 * thing in the app that drives the machine to 'authenticated'.
 */
function installElectronWithLocalOwner() {
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    auth: {
      loginLocal: async () => ({ success: true, session: SESSION }),
      refreshToken: async () => ({ success: false }),
    },
    setup: { isFirstRun: async () => false },
  };
}

/** jsdom ships no matchMedia; the theme provider in the real tree calls it. */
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

function resetWorld() {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  __resetSharedAuthMachineForTests();
  setTokenAccessor(() => null);
}

describe('one auth machine owns the token accessor (P3-37)', () => {
  beforeEach(() => {
    resetWorld();
    installMatchMedia();
    installBlockedFetch();
    installElectronWithLocalOwner();
    localStorage.setItem('rigrun_onboarding_completed', 'true');
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  it('gives apiFetch the token that the page signed in with', async () => {
    // Exactly layout.tsx's arrangement: ApiInit is a sibling of the page, not
    // an ancestor and not a descendant.
    render(
      <>
        <ApiInit />
        <Home />
      </>,
    );

    // THE finding. ApiInit read `session` off its own machine, which never
    // received LOGIN_SUCCESS, so the accessor it installed returned null.
    await waitFor(() => expect(getToken()).toBe(SESSION.accessToken), { timeout: 4000 });
  });

  it('hands two independent callers of useAuth the same session', async () => {
    // The four components named in the row -- both context menus, the account
    // tab, the template editor -- are this shape: a useAuth() consumer that
    // never logs in and reads state it expects someone else to have set.
    function Bystander() {
      const { session } = useAuth();
      return <span data-testid="bystander-token">{session?.accessToken ?? ''}</span>;
    }

    render(
      <>
        <ApiInit />
        <Home />
        <Bystander />
      </>,
    );

    await waitFor(
      () =>
        expect(document.querySelector('[data-testid="bystander-token"]')?.textContent).toBe(
          SESSION.accessToken,
        ),
      { timeout: 4000 },
    );
  });

  it('reached no address while doing it', async () => {
    render(
      <>
        <ApiInit />
        <Home />
      </>,
    );
    await waitFor(() => expect(getToken()).toBe(SESSION.accessToken), { timeout: 4000 });

    expect(attempted.filter((u) => u.includes('8787'))).toEqual([]);
    expect(attempted.filter((u) => /^[a-z]+:\/\//i.test(u))).toEqual([]);
  });
});
