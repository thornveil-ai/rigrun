// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1760 -- the credential failure's reason reaches the screen.
 *
 * WHAT WAS WRONG. `auth:login-local` distinguishes four credential failures
 * (`missing` / `unreadable` / `malformed` / `incomplete`), logs the one it
 * observed, and `describeLocalCredentialFailure()` writes a correct sentence
 * for each. Two more come from the login itself (`timeout`, `unreachable`) and
 * this wave adds the seventh (`rejected`).
 *
 * All seven arrived at the screen as one bit. `electron/preload/api.ts:72`
 * declared `loginLocal` with no `reason` field, `useAuth.ts:332` declared it
 * `Promise<boolean>`, and `page.tsx:721` did
 * `setLocalSignIn(ok ? 'succeeded' : 'no-credential')`. So a MALFORMED
 * credential rendered the MISSING-credential body -- "the server has not handed
 * over this machine's credential ... Trying again usually works once the server
 * has finished provisioning" -- which is false, beside a Try again button that
 * can never succeed, because `localowner.Ensure` deliberately refuses to
 * re-mint over a file it cannot parse. Measured in the packaged app, 63D: four
 * presses of Try again changed nothing.
 *
 * WHAT THESE CASES PIN. Not the component's copy in isolation -- the WIRING,
 * end to end, from the bridge's return value to the rendered sentence and to
 * which verb the button carries. This repository's signature defect is a
 * complete feature whose halves were never joined, so a component test alone
 * would prove nothing about what a user sees.
 *
 * DELIBERATELY NO `localCredentialStatus` ON THE BRIDGE HERE. That is P0-1761's
 * separate probe, and if it answered, these cases would not be testing the
 * reason path at all. This file measures what the sign-in's OWN answer
 * produces, which is the state a user reaches when the server is up and the
 * credential file goes bad underneath it.
 *
 * SAFETY. `fetch` is stubbed with a recorder that answers nothing; no request
 * leaves jsdom, and the last case asserts no absolute URL was reached.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';
import en from '../../../apps/desktop/src/locales/en/common.json';

const READY: BackendReadiness = {
  state: 'ready',
  watchedMs: 4_000,
  version: '0.2.0',
  url: 'http://localhost:8901/health',
};

/** The sentence the product used to show for every one of the seven. */
const MISSING_BODY = en.localGate.bodyNoCredential;

let attempted: string[] = [];
/** What the main process answers. Exactly the shape ipc/auth.ts returns. */
let loginLocalAnswer: { success: boolean; reason?: string; error?: string } = {
  success: false,
  reason: 'missing',
  error: 'RigRun could not sign in to its own server: no local credential at C:/p/local-credential.json.',
};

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
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    credentials: { retrieve: async () => null },
    auth: {
      // NOTE: no `localCredentialStatus` and no `onBackendRestarted`. This is
      // deliberately the OLDER bridge shape plus the one field this row adds,
      // so nothing here can pass because of P0-1761's probe.
      loginLocal: async () => loginLocalAnswer,
      refreshToken: async () => ({ success: false }),
    },
    backend: {
      getReadiness: async () => READY,
      onReadinessChange: () => () => {},
    },
    setup: { isFirstRun: async () => false },
  };
}

/** Render, wait for the gate, and hand back the element. */
async function gate() {
  render(<Home />);
  return waitFor(
    () => {
      const el = screen.getByTestId('local-owner-gate');
      // 'signing-in' is the transient state; wait past it.
      expect(el.getAttribute('data-reason')).not.toBe('signing-in');
      return el;
    },
    { timeout: 10_000 },
  );
}

describe('a credential failure renders the reason it actually was (P0-1760)', () => {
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

  // -------------------------------------------------------------------------
  // THE POSITIVE CONTROL FIRST. `missing` must still produce exactly what it
  // produced before this change, or the fix has moved the defect rather than
  // removed it.
  // -------------------------------------------------------------------------

  it('a MISSING credential still says the server has not set this machine up', async () => {
    loginLocalAnswer = { success: false, reason: 'missing', error: 'no local credential at C:/p/local-credential.json' };
    const el = await gate();
    expect(el.getAttribute('data-reason')).toBe('no-credential');
    expect(el.textContent ?? '').toContain(MISSING_BODY);
    // Waiting genuinely is the cure here, so Try again is honest.
    expect(screen.getByTestId('local-owner-gate-primary').textContent).toBe(
      en.localGate.actionTryAgain,
    );
  }, 20_000);

  // -------------------------------------------------------------------------
  // THE ROW'S OWN ACCEPTANCE CRITERION, in two halves.
  // -------------------------------------------------------------------------

  it('a MALFORMED credential renders a DIFFERENT sentence from a missing one', async () => {
    loginLocalAnswer = {
      success: false,
      reason: 'malformed',
      error:
        'The local credential at C:/p/local-credential.json is not valid JSON: ' +
        'Unexpected token h in JSON at position 2. Delete it and restart RigRun to ' +
        'have a new one issued.',
    };
    const el = await gate();
    const shown = el.textContent ?? '';

    expect(el.getAttribute('data-reason')).toBe('credential-unusable');
    expect(
      shown,
      'a malformed credential is still rendering the MISSING-credential body. ' +
        'Four reasons are still one bit.',
    ).not.toContain(MISSING_BODY);
    expect(shown).toContain(en.localGate.bodyCredentialUnusable);

    // The main process's own sentence, verbatim, naming the path -- which is
    // the fact a person can act on and which nothing on this screen could say
    // before, because the sentence was computed, logged, and thrown away one
    // layer before the screen.
    expect(shown).toContain('C:/p/local-credential.json');
  }, 20_000);

  it('and no screen promises a retry that cannot succeed', async () => {
    loginLocalAnswer = { success: false, reason: 'malformed', error: 'not valid JSON' };
    await gate();
    const button = screen.getByTestId('local-owner-gate-primary');
    expect(
      button.textContent,
      'the screen still offers Try again for a credential that `localowner.Ensure` ' +
        'refuses to re-mint. Every press of it is guaranteed to fail.',
    ).not.toBe(en.localGate.actionTryAgain);
    expect(button.textContent).toBe(en.localGate.actionReissueCredential);
  }, 20_000);

  it('an INCOMPLETE credential joins malformed, because the cure is the same', async () => {
    loginLocalAnswer = { success: false, reason: 'incomplete', error: 'no username or password' };
    const el = await gate();
    expect(el.getAttribute('data-reason')).toBe('credential-unusable');
  }, 20_000);

  // -------------------------------------------------------------------------
  // THE THREE THAT ARE NOT CREDENTIAL CORRUPTION AND MUST NOT READ AS IT.
  // -------------------------------------------------------------------------

  it('an UNREADABLE credential is not reported as corrupt -- nothing was read', async () => {
    loginLocalAnswer = {
      success: false,
      reason: 'unreadable',
      error: 'RigRun could not read the local credential at C:/p/local-credential.json: EACCES',
    };
    const el = await gate();
    expect(el.getAttribute('data-reason')).toBe('credential-unreadable');
    // Try again, because a lock can be released and the read may then succeed.
    // Reissue is NOT offered: the contents are unknown, and moving aside a file
    // that may be perfectly valid destroys a pairing for nothing.
    expect(screen.getByTestId('local-owner-gate-primary').textContent).toBe(
      en.localGate.actionTryAgain,
    );
    expect(el.textContent ?? '').not.toContain(MISSING_BODY);
  }, 20_000);

  it('a REFUSED credential says the server turned it down', async () => {
    loginLocalAnswer = { success: false, reason: 'rejected', error: 'Login failed (HTTP 401)' };
    const el = await gate();
    expect(el.getAttribute('data-reason')).toBe('credential-refused');
    expect(el.textContent ?? '').not.toContain(MISSING_BODY);
  }, 20_000);

  it('a SILENT server says nothing was checked, not that a credential is absent', async () => {
    loginLocalAnswer = {
      success: false,
      reason: 'timeout',
      error: 'The backend did not answer within 60 seconds, so your password was never checked.',
    };
    const el = await gate();
    expect(el.getAttribute('data-reason')).toBe('server-silent');
    expect(
      el.textContent ?? '',
      'a server that never answered is being reported as a server that answered ' +
        'and had no credential. Those send a person to completely different places.',
    ).not.toContain(MISSING_BODY);
  }, 20_000);

  // -------------------------------------------------------------------------
  // BACKWARD COMPATIBILITY. A build that does not say must not be reported as
  // if it had -- an absent reason is "not stated", not any particular one.
  // -------------------------------------------------------------------------

  it('an answer with NO reason falls back to the pre-existing screen', async () => {
    loginLocalAnswer = { success: false };
    const el = await gate();
    expect(el.getAttribute('data-reason')).toBe('no-credential');
  }, 20_000);

  it('never reached an absolute URL', async () => {
    loginLocalAnswer = { success: false, reason: 'malformed', error: 'x' };
    await gate();
    expect(attempted.filter((u) => /^[a-z]+:\/\//i.test(u))).toEqual([]);
  }, 20_000);
});
