// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-188 — a multi-gigabyte download started on one click, with no
// statement of what, how big, or where, and no way to stop it.
//
// WHAT HAPPENED
// -------------
// Both download controls on the Model step called `onNext`; `onNext` set the
// wizard step; `ModelDownloadStep`'s mount effect called `setup.pullModel`.
// Between the click and the first byte there was no prompt of any kind. An
// agent working in this repository clicked "Download & continue" once and
// started a real 3.3 GB pull into the owner's `~/.ollama`, which then had to be
// stopped by hand and cleaned up — 17 partial blob files. The recommended
// stack on a large card is ~31 GB.
//
// Three things were missing and each is asserted here separately:
//
//   1. CONSENT. Nothing was stated and nothing was asked.
//   2. THE FULL BILL. Local mode silently appends `nomic-embed-text` to the
//      user's selection, and no screen had ever named it. A confirmation that
//      omits it understates its own download.
//   3. A WAY OUT. `ModelDownloadStep` rendered Back only when `!downloading`,
//      so from mount until completion the wizard offered no control at all.
//      `activePullController` existed in the main process and NOTHING ever
//      called `.abort()` on it — the same built-but-unjoined shape this effort
//      keeps finding.
//
// And two robustness defects found while measuring the path (P0-188's second
// half), each with its own case below:
//
//   4. PROGRESS LIED. Ollama reports `completed`/`total` PER LAYER and resets
//      both at each new blob. The renderer did `Math.max(prev, pct)`, so the
//      bar reached 100% at the end of layer one and stayed there for the rest
//      of a multi-gigabyte transfer.
//   5. NO RESUME PATH. After a failure the only offers were "Try a different
//      model" and "Skip & continue". Ollama keeps partial blobs and resumes on
//      a re-pull, so the one action that would have finished the job was the
//      one action not on screen.
//
// SAFETY. This file is the reason the rule exists. `fetch` RECORDS AND THROWS —
// :8787 on this workstation may be a live backend and 11434 is the owner's real
// Ollama. `setup.pullModel` is a recording stub that never resolves unless a
// case releases it, so no assertion here can be satisfied by real bytes.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { Onboarding } from '../onboarding';

interface GpuFacts {
  present: boolean;
  name: string | null;
  type: string;
  vramGB: number | null;
  vramKnown: boolean;
  vramSource: string | null;
  detectedAt: string | null;
  error: string | null;
}

/** A 16 GB card. Largest fitting row is Gemma 3 12B — 8.1 GB. */
const RX_9070_XT: GpuFacts = {
  present: true,
  name: 'AMD Radeon RX 9070 XT',
  type: 'amd',
  vramGB: 16,
  vramKnown: true,
  vramSource: 'windows-registry-qwMemorySize',
  detectedAt: '2026-09-11T00:00:00Z',
  error: null,
};

/** 96 GB. Every recommended row fits, so the stack is the full ~31 GB one. */
const BLACKWELL: GpuFacts = { ...RX_9070_XT, name: 'NVIDIA RTX PRO 6000 Blackwell', type: 'nvidia', vramGB: 96 };

type PullProgress = { status: string; completed: number; total: number; digest?: string };

interface Shell {
  pulls: string[];
  cancels: number;
  /** Resolve the pull that is in flight, optionally with Ollama's own reason. */
  finish: (success: boolean, reason?: string) => void;
  /** Push a progress event at the renderer, as the main process would. */
  emit: (data: PullProgress) => void;
}

/**
 * A desktop shell whose pull NEVER completes on its own.
 *
 * That is the point: every assertion about "no download has started" is made
 * against a stub that has recorded the attempt and is holding it open, so a
 * regression shows up as a recorded call rather than as a passing test.
 */
function installShell(
  gpu: GpuFacts,
  installed: string[],
  store: { path: string; confirmed: boolean; source: string; freeBytes: number | null } | null = {
    path: 'C:\\Users\\tester\\.ollama\\models',
    confirmed: true,
    source: 'home',
    freeBytes: 500e9,
  },
): Shell {
  const prefs = new Map<string, string>();
  const shell: Shell = {
    pulls: [],
    cancels: 0,
    finish: () => {},
    emit: () => {},
  };
  const listeners: Array<(d: PullProgress) => void> = [];
  shell.emit = (data) => { for (const l of listeners) l(data); };

  const setup: Record<string, unknown> = {
    checkOllama: async () => ({ installed: true, path: '/usr/bin/ollama' }),
    ollamaStatus: async () => ({ running: true }),
    startOllama: async () => ({ ready: true }),
    listModels: async () => ({ models: installed.map((name) => ({ name, size: 0 })) }),
    installOllama: async () => ({ success: true }),
    gpuInfo: async () => gpu,
    onInstallStatus: () => () => {},
    onPullProgress: (cb: (d: PullProgress) => void) => {
      listeners.push(cb);
      return () => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    complete: async () => true,
    pullModel: (name: string) => {
      shell.pulls.push(name);
      return new Promise<{ success: boolean; reason?: string }>((resolve) => {
        shell.finish = (success: boolean, reason?: string) => resolve({ success, reason });
      });
    },
    cancelPull: async () => {
      shell.cancels += 1;
      return { cancelled: true };
    },
  };
  if (store !== null) setup.modelStore = async () => store;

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

let requestedUrls: string[] = [];

/** Screen one → Configure → Engine → Model. The real path, no shortcuts. */
async function walkToModelStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

const confirmText = () =>
  (screen.getByTestId('download-confirm').textContent ?? '').replace(/\s+/g, ' ').trim();

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  requestedUrls = installOfflineFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

// ---------------------------------------------------------------------------
// 1 — the click asks, it does not pull
// ---------------------------------------------------------------------------

describe('no download starts without a confirmation (P0-188)', () => {
  it('does not call pullModel when "Download & continue" is clicked', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));

    // The assertion the incident is about: one click, zero bytes.
    expect(await screen.findByTestId('download-confirm')).not.toBeNull();
    expect(shell.pulls).toEqual([]);
    // And nothing that could MOVE BYTES reached the network either.
    //
    // This read `expect(requestedUrls.filter(u => /8787|11434/.test(u))).toEqual([])`
    // -- "nothing reached the network at all". P0-275 added one request to the
    // Model step's mount: a GET of /v1/models/local, which is how the screen
    // learns which installed models THIS machine has measured a footprint for
    // (`vram_source: measured-on-this-device`). It is a read, it happens before
    // any click, and it cannot start a transfer.
    //
    // Rather than delete the guard, it is narrowed to what it was defending:
    // no pull endpoint, and every backend URL touched is one from a named
    // read-only allowlist. A new request added here has to be added here too,
    // which is the property the blanket version had and a loosened regex would
    // not.
    const READ_ONLY = ['/v1/models/local'];
    const backendCalls = requestedUrls.filter((u) => /8787|11434/.test(u));
    expect(backendCalls.filter((u) => !READ_ONLY.some((p) => u.includes(p)))).toEqual([]);
    expect(backendCalls.filter((u) => /pull|\/api\/create|generate/.test(u))).toEqual([]);
  }, 30_000);

  it('does not call pullModel when the recommended-stack button is clicked', async () => {
    const shell = installShell(BLACKWELL, []);
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /Download recommended for your GPU/i }));

    expect(await screen.findByTestId('download-confirm')).not.toBeNull();
    expect(shell.pulls).toEqual([]);
  }, 30_000);

  it('dismissing the confirmation leaves the Model step intact and pulls nothing', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-cancel'));

    await waitFor(() => expect(screen.queryByTestId('download-confirm')).toBeNull());
    expect(shell.pulls).toEqual([]);
    // Back on the Model step, hardware banner and all — not stranded.
    expect(screen.getByText('Detected AMD Radeon RX 9070 XT with 16 GB VRAM')).not.toBeNull();
  }, 30_000);

  it('starts the pull only after Start download is pressed', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();

    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    expect(shell.pulls).toEqual([]);

    fireEvent.click(await screen.findByTestId('download-confirm-start'));
    await waitFor(() => expect(shell.pulls).toEqual(['gemma4:12b']));
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2 — what it states: the models, the size, the destination
// ---------------------------------------------------------------------------

describe('the confirmation states what, how large and where (P0-188)', () => {
  it('names the ~31 GB recommended stack as a total, not as a button caption', async () => {
    installShell(BLACKWELL, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /Download recommended for your GPU/i }));
    await screen.findByTestId('download-confirm');

    const text = confirmText();
    // P0-274 moved this number, and the move IS the fix.
    //
    // It was 31.8 GB: `RECOMMENDED_STACK` was the hand-typed list
    // ['gemma3:4b', 'gemma4:e4b', 'gemma4:26b'], so on a 96 GB card the CTA
    // offered 3.3 + 9.6 + 18.6 plus the 0.3 embedding model. TWO of those three
    // tags are in go-server's `detect.NeverRecommendedTags`, which is DERIVED
    // from the fit rule rather than typed -- `selectModelForQuery` never
    // selects either of them at any card size. So the dialog's promise was
    // exact and the thing it was promising was 31.5 GB of models the product
    // would not use.
    //
    // The recommendation is derived now: at 96 GB the ladder's answer is
    // llama4:scout (67,436,862,523 bytes), plus the 274,302,450-byte embedding
    // model local mode appends = 67.7 GB, two files.
    //
    // REVERT CHECK: put the three-tag literal back into `RECOMMENDED_STACK` and
    // this fails on the first assertion with 31.8, naming the two models that
    // should not be there.
    expect(text).toMatch(/67\.7 GB in total/);
    // The COUNT as well as the size, and rendered — an unresolved `{{n}}` on
    // screen is what happens when this is passed as i18next's `count`, which
    // is its plural selector and silently falls back.
    expect(text).toMatch(/2 model files will be downloaded/);
    expect(text).not.toContain('{{');
    expect(text).toContain('Llama 4 Scout');
    expect(text).toContain('Nomic Embed Text');
    // And the two the ladder never reaches are NOT offered.
    for (const name of ['Gemma 3 4B', 'Gemma 4 26B MoE']) {
      expect(text).not.toContain(name);
    }
  }, 30_000);

  it('names nomic-embed-text, which local mode adds on the user behalf', async () => {
    installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    // The tag was written as a bare literal inside the wizard's JSX and shown
    // nowhere. It is a real download the user did not choose.
    const list = (screen.getByTestId('download-confirm-list').textContent ?? '').replace(/\s+/g, ' ');
    expect(list).toContain('Nomic Embed Text');
    expect(list).toContain('0.3 GB');
    // 7.6 (Gemma 4 12B) + 0.3 (nomic-embed-text), and the total says so.
    expect(confirmText()).toMatch(/7\.8 GB in total/);
  }, 30_000);

  it('states the directory the bytes land in', async () => {
    installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    await waitFor(() =>
      expect(screen.getByTestId('download-confirm-destination').textContent).toContain(
        'C:\\Users\\tester\\.ollama\\models',
      ),
    );
  }, 30_000);

  it('does not assert a location it could not find, and does not invent one it has no source for', async () => {
    // The store lookup answered, but the folder is not there — a first run.
    installShell(RX_9070_XT, [], {
      path: '/home/tester/.ollama/models',
      confirmed: false,
      source: 'home',
      freeBytes: 900e9,
    });
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    await waitFor(() => {
      const line = screen.getByTestId('download-confirm-destination').textContent ?? '';
      // Described as the normal location, explicitly not as this machine's.
      expect(line).toContain('does not exist yet');
      expect(line).toContain('/home/tester/.ollama/models');
      expect(line).not.toMatch(/^Saved to \//);
    });
  }, 30_000);

  it('says the location is unknown rather than guessing when the shell cannot answer', async () => {
    installShell(RX_9070_XT, [], null); // no setup.modelStore at all
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    await waitFor(() =>
      expect(screen.getByTestId('download-confirm-destination').textContent).toMatch(
        /location is unknown/i,
      ),
    );
    // The dialog still renders and still names the size — a failed lookup does
    // not remove the confirmation.
    expect(confirmText()).toMatch(/7\.8 GB in total/);
  }, 30_000);

  it('warns when the drive does not have room for what was just described', async () => {
    installShell(RX_9070_XT, [], {
      path: '/home/tester/.ollama/models',
      confirmed: true,
      source: 'home',
      freeBytes: 5e9, // 5 GB against an 8.4 GB download
    });
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    await waitFor(() => {
      const line = screen.getByTestId('download-confirm-space').textContent ?? '';
      // Both halves: the measurement, and — P0-194 — what RigRun will do about
      // it. A warning that stops at "it may not fit" leaves the next move to
      // the user with nothing to go on.
      expect(line).toMatch(/Only 5\.0 GB free/);
      expect(line).toMatch(/stop and tell you if the drive fills/);
    });
  }, 30_000);

  it('does not prompt when every planned model is already on disk', async () => {
    // Nothing to download means nothing to confirm. A prompt with a zero bill
    // trains people to dismiss prompts, which is how a confirmation stops
    // being one.
    const shell = installShell(RX_9070_XT, ['gemma4:12b', 'nomic-embed-text']);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }));

    await waitFor(() => expect(shell.pulls).toEqual(['gemma4:12b']));
    expect(screen.queryByTestId('download-confirm')).toBeNull();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3 — a visible way to stop a pull in progress
// ---------------------------------------------------------------------------

describe('a running download can be stopped (P0-188)', () => {
  it('offers a cancel control while bytes are moving', async () => {
    installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-start'));

    // The step used to render NOTHING here: Back was gated on `!downloading`.
    expect(await screen.findByTestId('download-cancel')).not.toBeNull();
  }, 30_000);

  it('reaches the main process abort and reports a stop as a stop, not a failure', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-start'));
    await screen.findByTestId('download-cancel');

    fireEvent.click(screen.getByTestId('download-cancel'));
    await waitFor(() => expect(shell.cancels).toBe(1));

    // An aborted pull returns through the same `{ success: false }` as a bad
    // tag. "Could not download X" is a false statement about a transfer the
    // user stopped on purpose.
    await act(async () => { shell.finish(false); });
    await waitFor(() => expect(screen.getByText(/Download of .* stopped/)).not.toBeNull());
    expect(screen.queryByText(/Could not download/)).toBeNull();
  }, 30_000);

  it('offers Retry after a stop, and it resumes the same model', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-start'));
    await screen.findByTestId('download-cancel');
    fireEvent.click(screen.getByTestId('download-cancel'));
    await act(async () => { shell.finish(false); });

    // Before P0-188 the only offers were "Try a different model" and
    // "Skip & continue" — neither of which finishes the download the user
    // wanted, and Ollama keeps the partial blobs that would make it cheap.
    fireEvent.click(await screen.findByTestId('download-retry'));
    await waitFor(() => expect(shell.pulls).toEqual(['gemma4:12b', 'gemma4:12b']));
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 4 — the progress bar reports the transfer, not the first layer of it
// ---------------------------------------------------------------------------

describe('multi-layer pull progress (P0-188)', () => {
  it('does not report 100% when the first of several layers finishes', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-start'));
    await screen.findByTestId('download-cancel');

    // Ollama's stream, as it really arrives: per-blob counters that restart.
    //
    // THE BYTE COUNTS ARE THE SELECTED MODEL'S, NOT ROUND NUMBERS, and that is
    // load-bearing since 2026-09-13. The denominator is no longer summed from
    // the announced layers -- it is `MODEL_OPTIONS.sizeBytes` for the tag being
    // pulled -- so a stream whose totals do not add up to a real model is a
    // stream this screen will never see. The default selection on a 16 GB card
    // is `gemma4:12b` (M1), 7,556,508,396 bytes, split here one-quarter / three-
    // quarters across two layers.
    await act(async () => {
      shell.emit({ status: 'pulling sha256-aaa', completed: 1_889_127_099, total: 1_889_127_099, digest: 'sha256:aaa' });
    });
    await act(async () => {
      shell.emit({ status: 'pulling sha256-bbb', completed: 0, total: 5_667_381_297, digest: 'sha256:bbb' });
    });

    // A quarter of the model. `Math.max(prev, pct)` printed 100% here and then
    // stayed there for the remaining three quarters.
    //
    // Read off the BAR rather than a percentage caption: local mode always
    // pulls two models, so the only number printed as text is the overall one
    // across both, and the defect is in the per-model bar.
    await waitFor(() =>
      expect(screen.getByTestId('download-progress-current').style.width).toBe('25%'),
    );
  }, 30_000);

  it('advances as later layers arrive', async () => {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-start'));
    await screen.findByTestId('download-cancel');

    await act(async () => {
      shell.emit({ status: 'pulling sha256-aaa', completed: 1_889_127_099, total: 1_889_127_099, digest: 'sha256:aaa' });
      shell.emit({ status: 'pulling sha256-bbb', completed: 0, total: 5_667_381_297, digest: 'sha256:bbb' });
      shell.emit({ status: 'pulling sha256-bbb', completed: 5_667_381_297, total: 5_667_381_297, digest: 'sha256:bbb' });
    });

    await waitFor(() =>
      expect(screen.getByTestId('download-progress-current').style.width).toBe('100%'),
    );
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5 — P0-194: RigRun states the problem and what it will do. It never sends
//     the user somewhere else to fix it.
// ---------------------------------------------------------------------------

describe('a failed download is RigRun problem to state (P0-194)', () => {
  async function failWith(reason: string | undefined) {
    const shell = installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    fireEvent.click(await screen.findByTestId('download-confirm-start'));
    await screen.findByTestId('download-cancel');
    await act(async () => { shell.finish(false, reason); });
    return shell;
  }

  it('names a full disk as a full disk, not as "try a different model"', async () => {
    // The old copy was ONE sentence for every cause: "Could not download X.
    // You can retry with a different model, or skip..." — advice that is
    // actively wrong here, because a different model fails identically.
    await failWith('write /home/u/.ollama/blobs/sha256-abc: no space left on device');

    const text = document.body.textContent ?? '';
    expect(text).toMatch(/drive RigRun saves models to is full/);
    // And what RigRun already did, so Retry is a known quantity.
    expect(text).toMatch(/kept everything it had already downloaded/);
  }, 30_000);

  it('quotes the reason it was given rather than inventing a generic one', async () => {
    await failWith('pull model manifest: file does not exist');

    expect(document.body.textContent ?? '').toMatch(/pull model manifest: file does not exist/);
  }, 30_000);

  it('still says something useful when nothing explained the failure', async () => {
    await failWith(undefined);

    const text = document.body.textContent ?? '';
    expect(text).toMatch(/did not say why/);
    expect(text).toMatch(/Retry/);
  }, 30_000);

  it('never tells the user to run a command or visit a site', async () => {
    // P0-194 doctrine, asserted on the surface it applies to. `ollama pull`,
    // a terminal, or ollama.com appearing anywhere on this screen is the
    // failure mode, whichever step produced the text.
    await failWith('write blob: no space left on device');

    const text = (document.body.textContent ?? '').toLowerCase();
    for (const forbidden of ['ollama pull', 'terminal', 'command line', 'command prompt',
      'ollama.com', 'http://', 'https://', 'download it yourself', 'manually']) {
      expect(text).not.toContain(forbidden);
    }
  }, 30_000);

  it('keeps the confirmation itself free of anywhere else to go', async () => {
    installShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    const text = confirmText().toLowerCase();
    for (const forbidden of ['ollama pull', 'terminal', 'command', 'ollama.com',
      'http://', 'https://', 'yourself', 'manually']) {
      expect(text).not.toContain(forbidden);
    }
    // It offers exactly two things, and both of them are RigRun doing the work
    // or not doing it.
    expect(screen.getByTestId('download-confirm-start')).not.toBeNull();
    expect(screen.getByTestId('download-confirm-cancel')).not.toBeNull();
  }, 30_000);
});
