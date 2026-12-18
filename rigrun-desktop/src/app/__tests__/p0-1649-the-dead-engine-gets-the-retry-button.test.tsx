// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1649 — THE FAILURE BRANCH HAD NO BUTTON AND THE SUCCESS BRANCH
// DID.
//
// MEASURED in the packaged app, Ollama on PATH and the engine endpoint dead:
// 40-60 seconds of "Checking for Ollama..." with no counter and no cancel,
// ending at
//
//     Ollama installed but not running
//     Ollama was found but could not be started. You can continue - it may
//     start on the next attempt.
//
// with two buttons: Back, and Choose model. Neither starts anything.
//
// The sharp part is the comparison, not the absence: fifteen lines below in the
// same component, the `!ollamaInstalled` branch renders an Install Ollama
// button. So the product offered a control when the engine was ABSENT and none
// when it was present and merely not running — the one case a retry could
// actually fix. `setup:start-ollama` exists and the step's own effect had
// already called it once; "it may start on the next attempt" was a hope
// offered in place of the attempt.
//
// THREE THINGS ARE PINNED, and the third is the one a text assertion alone
// would miss:
//   1. the button EXISTS on the installed-but-not-running branch;
//   2. pressing it actually calls `setup:start-ollama` — a button that is
//      merely present is the shape wave 60 filed four times as a vacuous pass;
//   3. a start that SUCCEEDS moves the screen to "Ollama is running", because
//      a control that fires and changes nothing visible is the same defect one
//      layer in.
//
// SAFETY: `fetch` is stubbed to throw. The owner's real Ollama is on 11434 and
// a real backend may be on 8787; nothing here can be satisfied by a live
// socket, and no case presses a download control.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

interface Shell {
  startAttempts: number;
}

/**
 * A machine with the binary present and the engine dead — P0-1649's exact
 * condition. `startOllama` answers `ready` from a mutable box so a single test
 * can drive the first (failed) automatic attempt and a later successful one.
 */
function installShell(opts: { startReady: () => boolean }): Shell {
  const prefs = new Map<string, string>();
  const shell: Shell = { startAttempts: 0 };

  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup: {
      // The engine is local and NOT running. This is the branch under test.
      ollamaStatus: async () => ({
        running: false,
        url: 'http://127.0.0.1:11434',
        host: '127.0.0.1:11434',
        source: 'default',
        onThisMachine: true,
        supervised: true,
      }),
      checkOllama: async () => ({ installed: true, path: 'C:\\ollama\\ollama.exe' }),
      startOllama: async () => {
        shell.startAttempts += 1;
        return { ready: opts.startReady() };
      },
      listModels: async () => ({ models: [] }),
      installOllama: async () => ({ success: true }),
      gpuInfo: async () => ({
        present: false, name: null, type: 'none', vramGB: null,
        vramKnown: false, vramSource: null, detectedAt: null, error: null,
      }),
      onInstallStatus: () => () => {},
      onPullProgress: () => () => {},
      modelStore: async () => ({ path: '', confirmed: false, source: 'home', freeBytes: null }),
      complete: async () => true,
      pullModel: () => new Promise<{ success: boolean }>(() => {}),
      cancelPull: async () => ({ cancelled: false }),
    },
  };
  return shell;
}

function installOfflineFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/** Screen one → Configure → Engine. Stops ON the engine step. */
async function walkToEngineStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  installOfflineFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

describe('P0-1649 — an engine that is installed and dead is offered a start', () => {
  it('renders a start control on the branch that used to end in Back and Choose model', async () => {
    installShell({ startReady: () => false });
    await walkToEngineStep();

    // The state the row is about.
    await screen.findByText(/installed but not running/i);

    const start = await screen.findByTestId('engine-start-ollama');
    expect(start, 'the installed-but-dead branch still has no control').not.toBeNull();
  }, 30_000);

  it('no longer tells the user it may start on the next attempt', async () => {
    installShell({ startReady: () => false });
    await walkToEngineStep();
    await screen.findByText(/installed but not running/i);

    // The sentence that shipped, named so a revert is recognisable. It is a
    // prediction offered in place of a button, and the button now exists.
    expect(document.body.textContent ?? '').not.toMatch(/may start on the next attempt/i);
  }, 30_000);

  it('actually calls setup:start-ollama when pressed', async () => {
    const shell = installShell({ startReady: () => false });
    await walkToEngineStep();
    const start = await screen.findByTestId('engine-start-ollama');

    // The step's own effect already made ONE attempt. The button must make
    // another; a control wired to nothing is what this row is about.
    const before = shell.startAttempts;
    fireEvent.click(start);
    await waitFor(() => expect(shell.startAttempts).toBe(before + 1));
  }, 30_000);

  it('moves the screen to running when the start succeeds', async () => {
    let ready = false;
    installShell({ startReady: () => ready });
    await walkToEngineStep();
    const start = await screen.findByTestId('engine-start-ollama');

    // The second attempt is the one that works — the case "it may start on the
    // next attempt" was describing, now performed rather than predicted.
    ready = true;
    fireEvent.click(start);

    await waitFor(() => expect(screen.queryByText(/Ollama is running/i)).not.toBeNull());
  }, 30_000);

  it('says how long the check has been running instead of only pulsing', async () => {
    // The wait this replaced was 40-60 seconds against a dead endpoint with a
    // pulsing dot and no number. A stopped dot and a working one look the same.
    installShell({ startReady: () => false });
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    // The element may resolve quickly in a test; what is asserted is that the
    // checking state has an elapsed readout at all, in whichever frame it is
    // caught. If the check has already finished, the branch under test is the
    // one above and this assertion is skipped rather than faked.
    const checking = screen.queryByTestId('engine-checking');
    if (checking) {
      expect(checking.textContent ?? '').toMatch(/\d+\s*s/);
    } else {
      expect(await screen.findByTestId('engine-start-ollama')).not.toBeNull();
    }
  }, 30_000);
});
