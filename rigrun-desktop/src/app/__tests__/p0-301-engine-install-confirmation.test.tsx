// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-301 — the Engine step pulled 1.57 GB off a primary button with
// no confirmation, no stated size, no progress and no cancel.
//
// This is P0-188's exact defect ONE SCREEN EARLIER, and on the branch a
// stranger with no Ollama is forced down. 49A measured it: 1,574,272,976 bytes
// and two `setup:install-status` events for the entire transfer —
// `downloading` at t=0, `error` at t=37. Thirty-seven seconds of silence on a
// fast line; roughly twenty-one minutes on 10 Mbit.
//
// The four things P0-188 gave the MODEL download and this screen did not have:
//
//   1. CONSENT. One click and the bytes were moving.
//   2. THE BILL. No size, no host, no destination, no metered warning.
//   3. PROGRESS. A pulsing dot and the word "Downloading Ollama..." — and,
//      crucially, NO percentage unless a denominator was actually sent.
//   4. A WAY OUT. Twenty-one minutes on a metered connection with no cancel
//      was the worst thing on this screen.
//
// SAFETY. `installOllama` is a recording stub that never resolves unless a case
// releases it, and `fetch` records and throws. No assertion in this file can be
// satisfied by real bytes, and nothing here can start a real 1.57 GB download.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { Onboarding } from '../onboarding';

type InstallStatus = { status: string; received?: number; total?: number | null };

interface InstallPlan {
  source: 'bundled' | 'download' | 'blocked' | 'unreachable' | 'unsupported';
  sizeBytes: number | null;
  host: string | null;
  freeBytes: number | null;
  reason?: string;
  /** FINISH.md P3-2022. Who refused, for `unreachable`. */
  refusedBy?: 'proxy' | 'network';
}

interface Shell {
  /** One entry per `setup:install-ollama` invocation. Length 0 is the point. */
  installs: number;
  /** One entry per `setup:cancel-install`. */
  cancels: number;
  /** How many times the cost was asked for before anything was downloaded. */
  plans: number;
  /** Release the in-flight install. */
  finish: (result: { success: boolean; error?: string; cancelled?: boolean }) => void;
  /** Push an install-status frame at the renderer, as the main process would. */
  emit: (data: InstallStatus) => void;
}

const MEASURED_SIZE = 1_574_272_976;

const DOWNLOAD_PLAN: InstallPlan = {
  source: 'download',
  sizeBytes: MEASURED_SIZE,
  host: 'ollama.com',
  freeBytes: 500e9,
};

/**
 * A desktop shell with NO Ollama on it — the stranger's branch.
 *
 * `installOllama` records the call and then hangs, so "no install has started"
 * is asserted against a stub that would have recorded a regression rather than
 * against a promise that quietly resolved.
 */
function installShell(plan: InstallPlan | 'throws' = DOWNLOAD_PLAN): Shell {
  const prefs = new Map<string, string>();
  const shell: Shell = {
    installs: 0,
    cancels: 0,
    plans: 0,
    finish: () => {},
    emit: () => {},
  };
  const listeners: Array<(d: InstallStatus) => void> = [];
  shell.emit = (data) => { act(() => { for (const l of listeners) l(data); }); };

  const setup: Record<string, unknown> = {
    // No engine anywhere: no host in the status, nothing on this disk.
    ollamaStatus: async () => ({ running: false }),
    checkOllama: async () => ({ installed: false, path: null }),
    startOllama: async () => ({ ready: true }),
    listModels: async () => ({ models: [] }),
    gpuInfo: async () => ({
      present: false, name: null, type: 'unknown', vramGB: null,
      vramKnown: false, vramSource: null, detectedAt: null, error: null,
    }),
    modelStore: async () => ({ path: 'C:\\x', confirmed: true, source: 'home', freeBytes: 500e9 }),
    complete: async () => true,
    onPullProgress: () => () => {},
    pullModel: async () => ({ success: false }),
    cancelPull: async () => ({ cancelled: false }),

    installPlan: async () => {
      shell.plans += 1;
      if (plan === 'throws') throw new Error('probe refused');
      return plan;
    },
    installOllama: () => {
      shell.installs += 1;
      return new Promise((resolve) => { shell.finish = resolve; });
    },
    cancelInstall: async () => {
      shell.cancels += 1;
      return { cancelled: true };
    },
    onInstallStatus: (cb: (d: InstallStatus) => void) => {
      listeners.push(cb);
      return () => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };

  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup,
  };
  return shell;
}

function installOfflineFetch(): string[] {
  const seen: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push(url);
      throw new Error('network blocked in tests: ' + url);
    }),
  );
  return seen;
}

/** Screen one → Configure → Engine. The real path, no shortcuts. */
async function walkToEngineStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  await screen.findByRole('button', { name: /^Install Ollama$/i });
}

const dialogText = () =>
  (screen.getByTestId('engine-install-confirm').textContent ?? '').replace(/\s+/g, ' ').trim();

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

// ---------------------------------------------------------------------------
// 1 — the click asks, it does not download
// ---------------------------------------------------------------------------

describe('no engine download starts without a confirmation (P0-301)', () => {
  it('does not call installOllama when "Install Ollama" is clicked', async () => {
    const shell = installShell();
    await walkToEngineStep();

    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    // The assertion the row is about, made FIRST so a regression's failure
    // message says what the code did rather than what the screen lacked: one
    // click, zero bytes. `installs` is incremented by the recording stub, so a
    // non-zero value here means 1.57 GB started moving unasked.
    await waitFor(() =>
      expect(shell.installs, 'one click started the 1.57 GB download with no confirmation').toBe(0),
    );
    expect(await screen.findByTestId('engine-install-confirm')).not.toBeNull();
    expect(shell.installs).toBe(0);
  }, 30_000);

  it('states the MEASURED size, the host, the destination and the metered cost', async () => {
    installShell();
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));
    await screen.findByTestId('engine-install-confirm');

    await waitFor(() => expect(screen.queryByTestId('engine-install-confirm-size')).not.toBeNull());
    const text = dialogText();

    // 1,574,272,976 bytes / 1e9, one decimal — the same GB-decimal convention
    // the model confirmation uses, so the two screens cannot disagree.
    expect(text, 'the dialog did not state how big the download is').toContain('1.6 GB');
    expect(text, 'the dialog did not name where the bytes come from').toContain('ollama.com');
    expect(screen.getByTestId('engine-install-confirm-destination').textContent).toMatch(/temporary folder/i);
    expect(screen.getByTestId('engine-install-confirm-space').textContent).toMatch(/free/i);
    expect(text, 'no metered-connection warning').toMatch(/metered|mobile data/i);
    // The verification that was proven in both directions in Wave 49 is worth
    // saying out loud on the screen that asks for consent.
    expect(screen.getByTestId('engine-install-confirm-signature').textContent).toMatch(/signed by Ollama/i);
  }, 30_000);

  it('dismissing the confirmation downloads nothing and leaves the step intact', async () => {
    const shell = installShell();
    await walkToEngineStep();

    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));
    await screen.findByTestId('engine-install-confirm');
    fireEvent.click(screen.getByTestId('engine-install-confirm-cancel'));

    await waitFor(() => expect(screen.queryByTestId('engine-install-confirm')).toBeNull());
    expect(shell.installs).toBe(0);
    // The Engine step is still there, still offering to install.
    expect(screen.getByRole('button', { name: /^Install Ollama$/i })).not.toBeNull();
  }, 30_000);

  it('confirming is what starts the download, and only then', async () => {
    const shell = installShell();
    await walkToEngineStep();

    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));
    await screen.findByTestId('engine-install-confirm');
    expect(shell.installs).toBe(0);

    fireEvent.click(screen.getByTestId('engine-install-confirm-start'));
    await waitFor(() => expect(shell.installs).toBe(1));
  }, 30_000);

  it('asks the cost BEFORE the install, not after it', async () => {
    const shell = installShell();
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    await waitFor(() => expect(shell.plans).toBe(1));
    expect(shell.installs, 'the cost was priced after the download had already begun').toBe(0);
  }, 30_000);

  it('a failed size probe still shows the confirmation, saying the size is unknown', async () => {
    // A probe that failed is not permission to skip the prompt, and it is not
    // permission to print a number either.
    const shell = installShell('throws');
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    await screen.findByTestId('engine-install-confirm');
    await waitFor(() => expect(screen.queryByTestId('engine-install-confirm-size')).not.toBeNull());
    expect(dialogText()).toMatch(/did not say how large/i);
    expect(dialogText(), 'a size was printed for a probe that failed').not.toMatch(/\d+\.\d+ GB/);
    expect(shell.installs).toBe(0);
  }, 30_000);

  it('says nothing is downloaded when the installer ships with RigRun', async () => {
    installShell({ source: 'bundled', sizeBytes: 1_200_000_000, host: null, freeBytes: 500e9 });
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    await waitFor(() => expect(screen.queryByTestId('engine-install-confirm-bundled')).not.toBeNull());
    const text = dialogText();
    expect(text).toMatch(/Nothing will be downloaded/i);
    // Warning about metered traffic for a file already on disk is its own lie.
    expect(text, 'a bundled install warned about metered data').not.toMatch(/metered/i);
  }, 30_000);

  it('offers no Start when egress policy refuses the download', async () => {
    installShell({
      source: 'blocked',
      sizeBytes: null,
      host: null,
      freeBytes: 500e9,
      reason: 'This session is air-gapped. Place OllamaSetup.exe in the app\'s resources/ollama directory.',
    });
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    await waitFor(() => expect(screen.queryByTestId('engine-install-confirm-blocked')).not.toBeNull());
    expect((screen.getByTestId('engine-install-confirm-start') as HTMLButtonElement).disabled).toBe(true);
    // P0-194: the refusal keeps the remedy in-app rather than handing out an errand.
    expect(dialogText()).toMatch(/resources\/ollama/);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 51D — the offline branch, and the fact that it RENDERS.
  //
  // The main-process half is pinned in
  // electron/main/__tests__/p3-51d-unreachable-is-not-a-silent-size.test.ts.
  // This is the other half, and it is the half that matters: a refusal that
  // exists in source and never reaches the screen is the same defect as a
  // missing one (P0-282, P0-286). So the branch is asserted HERE, by driving
  // the real Onboarding component to the Engine step and pressing the button a
  // stranger with no Ollama presses.
  // -------------------------------------------------------------------------

  it('says nothing answered — and offers no Start — when the host is unreachable', async () => {
    installShell({
      source: 'unreachable',
      sizeBytes: null,
      host: 'ollama.com',
      freeBytes: 500e9,
    });
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    await waitFor(() =>
      expect(screen.queryByTestId('engine-install-confirm-unreachable')).not.toBeNull(),
    );

    // REVERT-CHECK. Before this branch existed, an offline machine landed in
    // `download` with `sizeBytes: null` and this button was ENABLED — a 1.57 GB
    // transfer offered to a machine that cannot make it.
    expect((screen.getByTestId('engine-install-confirm-start') as HTMLButtonElement).disabled).toBe(
      true,
    );

    const text = dialogText();
    // It names the host that did not answer, because that is what the user checks.
    expect(text).toMatch(/ollama\.com/);
    // THE SENTENCE THIS ROW EXISTS TO DELETE. `engineConfirm.sizeUnknown` reads
    // "The server did not say how large the file is" — a claim about a
    // conversation that never took place. No server spoke here, so nothing on
    // screen may report what one said.
    expect(text, 'an offline machine was told what a server said').not.toMatch(/did not say/i);
    // And nothing quotes a destination or a signature check for a transfer that
    // is not going to happen.
    expect(screen.queryByTestId('engine-install-confirm-destination')).toBeNull();
    expect(screen.queryByTestId('engine-install-confirm-signature')).toBeNull();
    // P0-194 / WAVES.md: the remedy is configuration, not homework — Settings →
    // Backend is an in-app destination, a terminal is not.
    expect(text).toMatch(/Settings/i);
  }, 30_000);

  // -------------------------------------------------------------------------
  // FINISH.md P3-2022 -- THE REFUSAL NAMED THE WRONG PARTY.
  //
  // The case above is right about a machine with no network. Behind a dead
  // administrator proxy the SAME screen appeared and told the user to check
  // this computer's connection -- which is working. ollama.com answered
  // nothing because nothing asked it, and Chromium said so
  // (`net::ERR_PROXY_CONNECTION_FAILED`) while the probe discarded the
  // string.
  //
  // The classifier half is in
  // electron/main/__tests__/p3-2022-a-refusal-names-the-party-that-refused.ts.
  // This is the half that reaches a person.
  // -------------------------------------------------------------------------

  it('names the PROXY when the proxy is what refused', async () => {
    installShell({
      source: 'unreachable',
      sizeBytes: null,
      host: 'ollama.com',
      freeBytes: 500e9,
      refusedBy: 'proxy',
    });
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));

    await waitFor(() =>
      expect(screen.queryByTestId('engine-install-confirm-unreachable')).not.toBeNull(),
    );

    const text = dialogText();
    expect(text, 'the proxy is not named').toMatch(/proxy/i);
    // THE SENTENCE THIS CASE EXISTS TO KEEP OFF THE SCREEN. Telling someone
    // behind a working connection to check their connection is advice they
    // cannot act on, about a party that did not fail.
    expect(
      text,
      "the user is still being told to check a connection that is working",
    ).not.toMatch(/check this computer's connection/i);
    // Still no size, no destination, no signature: nothing was transferred.
    expect(screen.queryByTestId('engine-install-confirm-destination')).toBeNull();
    expect((screen.getByTestId('engine-install-confirm-start') as HTMLButtonElement).disabled)
      .toBe(true);
  }, 30_000);

  it('keeps the connection sentence when the network is genuinely the cause', async () => {
    // The regression the fix could cause: a machine with no network at all
    // must NOT be told about a proxy it does not have.
    installShell({
      source: 'unreachable',
      sizeBytes: null,
      host: 'ollama.com',
      freeBytes: 500e9,
      refusedBy: 'network',
    });
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));
    await waitFor(() =>
      expect(screen.queryByTestId('engine-install-confirm-unreachable')).not.toBeNull(),
    );
    const text = dialogText();
    expect(text).toMatch(/check this computer's connection/i);
    expect(text).not.toMatch(/proxy/i);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2 — progress, and the denominator it is allowed to have
// ---------------------------------------------------------------------------

describe('the engine download reports itself (P0-301)', () => {
  async function startInstall(plan: InstallPlan = DOWNLOAD_PLAN): Promise<Shell> {
    const shell = installShell(plan);
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));
    await screen.findByTestId('engine-install-confirm');
    fireEvent.click(screen.getByTestId('engine-install-confirm-start'));
    await waitFor(() => expect(shell.installs).toBe(1));
    await screen.findByTestId('engine-install-progress');
    return shell;
  }

  it('shows bytes and a percentage when a denominator was sent', async () => {
    const shell = await startInstall();
    shell.emit({ status: 'downloading', received: 787_136_488, total: MEASURED_SIZE });

    await waitFor(() => {
      const line = screen.getByTestId('engine-install-bytes').textContent ?? '';
      expect(line).toContain('0.8 GB');
      expect(line).toContain('1.6 GB');
      expect(line).toContain('50%');
    });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  }, 30_000);

  it('shows bytes and NO percentage when the server sent no Content-Length', async () => {
    // P3-297: a count is measured or absent, never inferred. A chunked
    // transfer has no denominator, so there is no bar and no percentage — the
    // screen says what it knows and says that it does not know the rest.
    const shell = await startInstall();
    shell.emit({ status: 'downloading', received: 400_000_000, total: null });

    await waitFor(() => {
      const line = screen.getByTestId('engine-install-bytes').textContent ?? '';
      expect(line).toContain('0.4 GB');
      expect(line, 'a percentage was shown for a transfer with no denominator').not.toMatch(/%/);
    });
    expect(screen.queryByRole('progressbar'), 'a progress bar was drawn with no denominator').toBeNull();
  }, 30_000);

  it('stops showing byte counts once the download hands over to the installer', async () => {
    const shell = await startInstall();
    shell.emit({ status: 'downloading', received: 1_574_272_976, total: MEASURED_SIZE });
    await waitFor(() => expect(screen.queryByTestId('engine-install-bytes')).not.toBeNull());

    shell.emit({ status: 'installing' });
    await waitFor(() => expect(screen.queryByTestId('engine-install-bytes')).toBeNull());
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3 — the way out
// ---------------------------------------------------------------------------

describe('the engine download can be stopped (P0-301)', () => {
  async function startInstall(): Promise<Shell> {
    const shell = installShell();
    await walkToEngineStep();
    fireEvent.click(screen.getByRole('button', { name: /^Install Ollama$/i }));
    await screen.findByTestId('engine-install-confirm');
    fireEvent.click(screen.getByTestId('engine-install-confirm-start'));
    await waitFor(() => expect(shell.installs).toBe(1));
    await screen.findByTestId('engine-install-progress');
    return shell;
  }

  it('offers a cancel while the download is in flight', async () => {
    const shell = await startInstall();
    shell.emit({ status: 'downloading', received: 1000, total: MEASURED_SIZE });

    const cancel = await screen.findByTestId('engine-install-cancel');
    fireEvent.click(cancel);
    await waitFor(() => expect(shell.cancels).toBe(1));
  }, 30_000);

  it('a cancelled download is not rendered as a failure', async () => {
    const shell = await startInstall();
    fireEvent.click(await screen.findByTestId('engine-install-cancel'));
    await waitFor(() => expect(shell.cancels).toBe(1));

    // The main process returns the same `{ success: false }` shape a dead
    // network returns; only `cancelled` tells them apart.
    act(() => shell.finish({ success: false, cancelled: true }));

    await waitFor(() => expect(screen.queryByTestId('engine-install-progress')).toBeNull());
    expect(screen.queryByText(/Installation failed/i), 'a user-cancelled download was called a failure').toBeNull();
    // Back to the offer, so the user can try again.
    expect(screen.getByRole('button', { name: /^Install Ollama$/i })).not.toBeNull();
  }, 30_000);

  it('a real failure IS still rendered as one', async () => {
    // The control for the case above. Without it, "no error shown" would pass
    // for a renderer that had stopped showing errors at all.
    const shell = await startInstall();
    act(() => shell.finish({ success: false, error: 'Installation failed. Check the logs.' }));

    expect(await screen.findByText(/Installation failed/i)).not.toBeNull();
  }, 30_000);
});
