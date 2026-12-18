// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1761 -- one corrupt `local-credential.json` stops being a
 * permanent first-run wall.
 *
 * WHAT A STRANGER MET. `localowner.Ensure` refuses to re-mint a file it cannot
 * parse -- correct, because a phone may already be paired with the old secret --
 * and `cmd/serve/main.go:1409` then `log.Fatalf`s. Measured on the packaged
 * app: FATAL at four-second intervals, "Backend crashed, restarting
 * (attempt 1..3/3)", then "Backend gave up". The user meanwhile reads
 *
 *	RigRun's server is not running ... RigRun keeps watching, and this screen
 *	clears by itself the moment it comes up
 *
 * beside an inert Check again -- A PROMISE THE PRODUCT HAS ALREADY ABANDONED.
 * The server's own line names the cure ("exists but could not be read (delete
 * it to reissue)") and the modal offered "The log has the reason. Restart
 * RigRun to try again.", which is homework, and homework that does not work:
 * restarting leaves the same unparseable file for the same `Ensure` to refuse.
 *
 * WHY THE SCREEN CANNOT WORK THIS OUT FROM READINESS. "Nothing is listening" is
 * true for a missing binary, a port that could not be taken, a server switched
 * off, AND this. They are one readiness state and four different cures. The
 * only way to tell them apart is to ask the credential file, which is what
 * `auth:local-credential-status` does -- through the same reader the sign-in
 * uses, so the two cannot disagree.
 *
 * THE NEGATIVE CONTROLS ARE HALF THIS FILE. A screen that blamed the credential
 * for every dead server would be the same defect pointing somewhere new.
 *
 * SAFETY. `fetch` is stubbed and answers nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';
import en from '../../../apps/desktop/src/locales/en/common.json';

const url = 'http://localhost:8901/health';

/** What the supervisor leaves behind after "Backend gave up". */
const DEAD: BackendReadiness = {
  state: 'unreachable',
  watchedMs: 61_000,
  url,
  detail: 'RigRun could not start its own server on this computer, so nothing is listening.',
};

const CORRUPT_PATH = 'C:/profile/.rigrun/local-credential.json';
const CORRUPT_MESSAGE =
  `The local credential at ${CORRUPT_PATH} is not valid JSON: Unexpected end of JSON ` +
  'input. Delete it and restart RigRun to have a new one issued.';

type Status =
  | { ok: true; path: string }
  | { ok: false; path: string; reason: string; message: string; reissuable: boolean };

let credentialStatus: Status = {
  ok: false,
  path: CORRUPT_PATH,
  reason: 'malformed',
  message: CORRUPT_MESSAGE,
  reissuable: true,
};
let reissueCalls = 0;
let reissueAnswer: { ok: boolean; error?: string; quarantinedTo?: string; backendRestarted?: boolean } = {
  ok: true,
  quarantinedTo: `${CORRUPT_PATH}.unusable`,
  backendRestarted: true,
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
  reissueCalls = 0;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    credentials: { retrieve: async () => null },
    auth: {
      loginLocal: async () => ({ success: false, reason: 'missing', error: 'no credential' }),
      refreshToken: async () => ({ success: false }),
      localCredentialStatus: async () => credentialStatus,
      reissueLocalCredential: async () => {
        reissueCalls += 1;
        return reissueAnswer;
      },
    },
    backend: {
      getReadiness: async () => DEAD,
      onReadinessChange: () => () => {},
    },
    setup: { isFirstRun: async () => false },
  };
}

async function gate() {
  render(<Home />);
  return waitFor(() => screen.getByTestId('local-owner-gate'), { timeout: 10_000 });
}

describe('a credential RigRun cannot parse offers a control that reissues it (P0-1761)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('rigrun_onboarding_completed', 'true');
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
    setTokenAccessor(() => null);
    installMatchMedia();
    installFetchThatNeverAnswers();
    credentialStatus = {
      ok: false,
      path: CORRUPT_PATH,
      reason: 'malformed',
      message: CORRUPT_MESSAGE,
      reissuable: true,
    };
    reissueAnswer = {
      ok: true,
      quarantinedTo: `${CORRUPT_PATH}.unusable`,
      backendRestarted: true,
    };
    installElectronBridge();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    __resetSharedAuthMachineForTests();
    __resetBackendReadinessStoreForTests();
  });

  it('names the credential rather than the dead server, and names the file', async () => {
    const el = await gate();
    await waitFor(() => expect(el.getAttribute('data-reason')).toBe('credential-unusable'), {
      timeout: 10_000,
    });

    const shown = el.textContent ?? '';
    expect(
      shown,
      "the screen still says the server is not running. True, and the user can do " +
        'nothing with it: the server cannot start until the credential is replaced.',
    ).not.toContain(en.localGate.bodyServerAbsent);
    expect(shown).toContain(en.localGate.bodyCredentialUnusable);
    // The main process's own sentence, verbatim. It names the file, which is
    // the one fact that was only ever available in a log.
    expect(shown).toContain(CORRUPT_PATH);
  }, 20_000);

  it('the primary action is a reissue, not the Check again that cannot work', async () => {
    const el = await gate();
    await waitFor(() => expect(el.getAttribute('data-reason')).toBe('credential-unusable'), {
      timeout: 10_000,
    });
    const button = screen.getByTestId('local-owner-gate-primary');
    expect(
      button.textContent,
      'the screen offers Check again beside a server that has already given up. ' +
        'The supervisor is not coming back: three crashes, then "Backend gave up".',
    ).not.toBe(en.localGate.actionCheckAgain);
    expect(button.textContent).toBe(en.localGate.actionReissueCredential);
  }, 20_000);

  it('pressing it reaches the main process, once', async () => {
    const el = await gate();
    await waitFor(() => expect(el.getAttribute('data-reason')).toBe('credential-unusable'), {
      timeout: 10_000,
    });

    fireEvent.click(screen.getByTestId('local-owner-gate-primary'));
    await waitFor(
      () =>
        expect(
          reissueCalls,
          'the button is a re-render, not an action. A control that silently does ' +
            'nothing is indistinguishable from a broken one.',
        ).toBe(1),
      { timeout: 5_000 },
    );
  }, 20_000);

  it('says so when the main process REFUSES, rather than looking like it worked', async () => {
    reissueAnswer = {
      ok: false,
      error: 'The credential reads correctly now, so it was left alone.',
    };
    const el = await gate();
    await waitFor(() => expect(el.getAttribute('data-reason')).toBe('credential-unusable'), {
      timeout: 10_000,
    });

    fireEvent.click(screen.getByTestId('local-owner-gate-primary'));
    await waitFor(
      () => expect(screen.getByTestId('local-owner-gate-still-failing')).toBeTruthy(),
      { timeout: 5_000 },
    );
  }, 20_000);

  // -------------------------------------------------------------------------
  // THE NEGATIVE CONTROLS. A dead server is usually NOT a credential problem,
  // and a screen that says it is has moved the defect rather than fixed it.
  // -------------------------------------------------------------------------

  it('a dead server with a GOOD credential is still reported as a dead server', async () => {
    credentialStatus = { ok: true, path: CORRUPT_PATH };
    const el = await gate();

    // Give the probe every chance to wrongly take over.
    await new Promise((r) => setTimeout(r, 300));
    expect(
      el.getAttribute('data-reason'),
      'a missing binary or a port that could not be taken is now being blamed on a ' +
        'credential that reads perfectly well.',
    ).toBe('server-absent');
    expect(screen.getByTestId('local-owner-gate-primary').textContent).toBe(
      en.localGate.actionCheckAgain,
    );
  }, 20_000);

  it('a dead server with NO credential is still reported as a dead server', async () => {
    // `missing` is not re-issuable: there is nothing to move aside, and the
    // server writes one on its next successful start.
    credentialStatus = {
      ok: false,
      path: CORRUPT_PATH,
      reason: 'missing',
      message: 'no local credential at that path',
      reissuable: false,
    };
    const el = await gate();
    await new Promise((r) => setTimeout(r, 300));
    expect(el.getAttribute('data-reason')).toBe('server-absent');
  }, 20_000);

  it('an UNREADABLE credential does not offer to destroy it', async () => {
    // The read failed, so nothing is known about the contents. The file may be
    // perfectly valid and merely locked -- quarantining it would break a
    // pairing on the strength of a transient error.
    credentialStatus = {
      ok: false,
      path: CORRUPT_PATH,
      reason: 'unreadable',
      message: 'could not read it: EACCES',
      reissuable: false,
    };
    const el = await gate();
    await new Promise((r) => setTimeout(r, 300));
    expect(el.getAttribute('data-reason')).toBe('server-absent');
    expect(screen.getByTestId('local-owner-gate-primary').textContent).not.toBe(
      en.localGate.actionReissueCredential,
    );
  }, 20_000);

  it('a build with no credential-status bridge behaves exactly as it did before', async () => {
    // Backward compatibility, and the honest direction: an app that could not
    // ask must not claim an answer.
    const bridge = (window as unknown as { rigrun: { auth: Record<string, unknown> } }).rigrun;
    delete bridge.auth.localCredentialStatus;

    const el = await gate();
    await new Promise((r) => setTimeout(r, 300));
    expect(el.getAttribute('data-reason')).toBe('server-absent');
  }, 20_000);

  it('the sign-in form stays one click away from the credential screen', async () => {
    const el = await gate();
    await waitFor(() => expect(el.getAttribute('data-reason')).toBe('credential-unusable'), {
      timeout: 10_000,
    });
    // P0-71. If mode detection is ever wrong, an operator must not be locked
    // out by a screen about a file their deployment does not have.
    fireEvent.click(screen.getByTestId('local-owner-gate-use-another-server'));
    await waitFor(
      () => expect(document.querySelector('input[type="password"]')).not.toBeNull(),
      { timeout: 5_000 },
    );
  }, 20_000);
});
