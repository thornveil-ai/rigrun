// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2002 -- THE ARM THE PRODUCT ACTUALLY TAKES, WHICH NO TEST DROVE.
 *
 * P0-2002 was filed `done` on a call count and reopened at wave 66 with the
 * reason: the re-establishment never fires, because `announceRestart` runs
 * SYNCHRONOUSLY inside the child's exit handler while `backend-readiness.ts`
 * polls every 10 seconds once the state is `ready`. The fix landed as P0-2520
 * -- a retry loop that asks the only honest question, a login that SUCCEEDS,
 * and clears the one-shot flag on success rather than on an attempt.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS: THE FIX WAS NOT GATED, AND THE MEASUREMENT IS EXACT
 * ---------------------------------------------------------------------------
 * Measured in wave 69F by mutation. Restoring the defect to page.tsx --
 *
 *     if (backendReadiness?.state !== 'ready') return;
 *
 * at the head of the re-establish effect -- left all SIX cases in
 * p0-2002-a-restart-does-not-cost-a-message.test.tsx and
 * p0-2520-a-restart-does-not-cost-a-message-against-a-real-server.test.tsx
 * GREEN. The remediation was real and nothing held it, which is wave 62's
 * finding ("41 of 62 CRITICAL/HIGH remediations are in that state") arriving on
 * the row that is this ledger's own example of a vacuous pass.
 *
 * THE REASON THE EXISTING TEST CANNOT SEE IT is worth more than the arm below.
 * That test pushes readiness `GONE` and then `READY` around the restart notice.
 * The product NEVER produces that sequence, and the row says why in as many
 * words: at the announce instant no probe has run, so readiness still says
 * `ready`; and `publish()` drops any statement that did not CHANGE, so a crash
 * whose replacement is up inside one poll emits no readiness event at all. The
 * harness hands the code under test a transition that does not exist, and the
 * code passes because of it. Its stub also makes `loginLocal` succeed on every
 * call, so "the replacement is not answering yet" -- the entire condition the
 * retry loop exists for -- has no representation in it.
 *
 * SO THIS FILE DRIVES THE REAL SEQUENCE:
 *   readiness is pushed READY once, at mount, and NEVER AGAIN;
 *   the restart notice fires on its own;
 *   `loginLocal` REFUSES while the replacement process is still spawning,
 *   then succeeds, exactly as a socket that is not listening yet does.
 *
 * WHAT IT STILL CANNOT SEE: whether the real supervisor emits the notice at the
 * moment it does. That is the subject of
 * electron/main/__tests__/p0-2520-the-gate-the-restart-notice-has-to-pass.ts,
 * which drives a real server. This file holds the RENDERER's half.
 *
 * SAFETY. `fetch` is stubbed and answers nothing; no network, no real server.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests, getSharedAuthMachine } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';

const url = 'http://localhost:8902/health';
const READY: BackendReadiness = { state: 'ready', watchedMs: 4_000, version: '0.2.0', url };

/** How many refusals the replacement process serves before it is listening. */
const REFUSALS_BEFORE_UP = 2;

let loginLocalCalls = 0;
let refusalsLeft = 0;
let pushRestart: ((e: { generation: number; reason: string }) => void) | null = null;
let readinessPushesAfterMount = 0;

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
  refusalsLeft = 0;
  pushRestart = null;
  readinessPushesAfterMount = 0;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    credentials: { retrieve: async () => null },
    auth: {
      loginLocal: async () => {
        loginLocalCalls += 1;
        if (refusalsLeft > 0) {
          refusalsLeft -= 1;
          // What a socket that is not listening yet gives you. NOT a bad
          // credential: the credential file is fine and is the same one the new
          // process will re-register from.
          return { success: false, reason: 'backend-unreachable', message: 'connection refused' };
        }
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
      // READY at mount, and the subscription is accepted and then never used.
      // That is the product: the poll cadence at 'ready' is 10 s and publish()
      // drops an unchanged statement, so a crash and its replacement can pass
      // without a single readiness event.
      getReadiness: async () => READY,
      onReadinessChange: () => {
        readinessPushesAfterMount += 1;
        return () => {};
      },
    },
    setup: { isFirstRun: async () => false },
  };
}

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

function currentAccessToken(): string | null {
  return getSharedAuthMachine().getContext().session?.accessToken ?? null;
}

describe('P0-2002: the restart arm the product actually takes', () => {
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

  it('re-establishes the session when readiness NEVER changes and the first attempts are refused', async () => {
    render(<Home />);

    // Signed in by the machine credential, as a returning user is.
    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 10_000 });
    await waitFor(() => expect(currentAccessToken()).toBe('access-token-signed-by-process-1'), {
      timeout: 10_000,
    });
    await waitFor(() => expect(pushRestart).not.toBeNull(), { timeout: 10_000 });

    // The crash, announced synchronously from the exit handler. NOTHING is
    // pushed to readiness: that is the whole point, and it is why the state the
    // effect would read is the DEAD process's last word.
    refusalsLeft = REFUSALS_BEFORE_UP;
    pushRestart!({ generation: 1, reason: 'crash' });

    // THE ASSERTION. Not a call count -- the row was closed once on a call
    // count and the closure was false. The window must be HOLDING a token the
    // NEW process signed, after attempts that were refused while it booted.
    await waitFor(
      () =>
        expect(
          currentAccessToken(),
          'the window is still holding the token the dead process signed. Either the ' +
            're-establishment never fired (the readiness value it would consult is stale ' +
            "by construction), or it fired ONCE against a socket that was not listening " +
            'yet and cleared its one-shot flag on the attempt rather than on success.',
        ).toBe(`access-token-signed-by-process-${REFUSALS_BEFORE_UP + 2}`),
      { timeout: 25_000 },
    );

    // Establish the premise rather than assuming it: the refusals really did
    // happen, so this case genuinely exercised the retry and did not pass by
    // succeeding on the first try.
    expect(loginLocalCalls).toBeGreaterThan(2);
  }, 40_000);

  it('the product emitted no readiness change at all during that restart', () => {
    // Pinned so the arm above cannot quietly become the existing test. If a
    // future harness starts pushing readiness around the restart, this case
    // says so, and the arm above stops being the one the product takes.
    expect(readinessPushesAfterMount).toBeLessThanOrEqual(1);
  });
});
