// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-134 / P3-33 / P3-34 — onboarding halved the user's hardware and
// then told them their installed models did not fit it.
//
// WHAT HAPPENED, live, on 2026-08-26
// ----------------------------------
// The backend log:  Model pool: detected AMD Radeon RX 9070 XT (16 GB VRAM)
//                   — Elite mode ENABLED
// The same screen:  Detected Virtual Display Driver with 8 GB VRAM
//                   Gemma 4 E4B  — 9.6 GB — Exceeds VRAM — Installed
//                   Gemma 4 12B  — 7.6 GB — Exceeds VRAM
//                   "Download recommended for your GPU (~3 GB) — 1 of the
//                    recommended models fit your 8 GB VRAM"
//
// Three separate defects, one screen:
//
//   1. A SECOND DETECTOR. The Electron main process enumerated display
//      adapters itself, picked Windows' phantom "Virtual Display Driver" over
//      the real card, and clamped WMI's saturated uint32 to a hardcoded 8.
//      Detection now lives server-side only; the renderer asks and does not
//      compute (INFERENCE-DISCOVERY-DESIGN §2 rule 5).
//   2. THE DISPLAYED NUMBER WAS NOT THE COMPARED NUMBER. `7.6 GB — Exceeds
//      VRAM` against 8 GB looks like broken arithmetic. It was not: 7.6 GB is
//      the DOWNLOAD size and the comparison ran against a hidden `minVram: 12`.
//      Every row now prints the compared figure.
//   3. INSTALLED MODELS WERE TOLD THEY DID NOT FIT, and a failed detection
//      defaulted to 2 GB, which emptied the recommended list, which rendered a
//      green "All recommended models installed" on a machine with none.
//
// SAFETY: `fetch` records and throws — :8787 on this workstation may be a live
// backend. The wizard is driven from screen one, the real entry point; nothing
// here reaches into a step component directly.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

/** What `setup:gpu-info` hands the renderer. Mirrors GET /v1/system/hardware. */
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

/** This workstation, as the Go backend actually reports it. */
const RX_9070_XT: GpuFacts = {
  present: true,
  name: 'AMD Radeon RX 9070 XT',
  type: 'amd',
  vramGB: 16,
  vramKnown: true,
  vramSource: 'windows-registry-qwMemorySize',
  detectedAt: '2026-08-26T05:41:00Z',
  error: null,
};

/** Detection ran and produced nothing usable — the P3-34 state. */
const UNKNOWN_GPU: GpuFacts = {
  present: false,
  name: null,
  type: 'unknown',
  vramGB: null,
  vramKnown: false,
  vramSource: null,
  detectedAt: null,
  error: 'backend unreachable',
};

function installOfflineFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/**
 * A desktop shell with Ollama already up. Only the two facts each case varies
 * — the hardware report and the installed model list — are parameters.
 */
function installElectronShell(gpu: GpuFacts, installed: string[]) {
  const prefs = new Map<string, string>();
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup: {
      checkOllama: async () => ({ installed: true, path: '/usr/bin/ollama' }),
      ollamaStatus: async () => ({ running: true }),
      startOllama: async () => ({ ready: true }),
      listModels: async () => ({ models: installed.map((name) => ({ name, size: 0 })) }),
      installOllama: async () => ({ success: true }),
      pullModel: async () => ({ success: true }),
      gpuInfo: async () => gpu,
      onInstallStatus: () => () => {},
      onPullProgress: () => () => {},
      complete: async () => true,
    },
  };
}

/** Screen one → Configure → Engine → Model. The real path, no shortcuts. */
async function walkToModelStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

/** The whole row for a model, badges included, whitespace normalised. */
function rowText(displayName: string): string {
  const label = screen.getByText(displayName);
  return (label.closest('button')?.textContent ?? '').replace(/\s+/g, ' ').trim();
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

// ---------------------------------------------------------------------------
// P0-134 — the backend's number, and only the backend's number
// ---------------------------------------------------------------------------

describe('onboarding reports the GPU the backend detected (P0-134)', () => {
  it('prints the 16 GB the backend measured, not a locally-derived figure', async () => {
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // The card the backend named, with the memory the backend read. The old
    // screen said "Detected Virtual Display Driver with 8 GB VRAM" here.
    //
    // Matched as the WHOLE banner sentence: a bare /8 GB VRAM/ also matches the
    // "needs 48 GB VRAM" on three model rows, which is a real string that
    // belongs there.
    expect(screen.getByText('Detected AMD Radeon RX 9070 XT with 16 GB VRAM')).not.toBeNull();
    expect(screen.queryByText(/Detected .* with 8 GB VRAM/)).toBeNull();
    expect(screen.queryByText(/Virtual Display Driver/)).toBeNull();
  }, 30_000);

  it('does not stamp Exceeds VRAM on models a 16 GB card runs', async () => {
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // 12 GB required, 16 GB available. All three were flagged in the live run.
    for (const name of ['Gemma 4 E4B', 'Gemma 4 12B', 'Gemma 3 12B · vision']) {
      expect(rowText(name)).not.toMatch(/Needs \d+ GB VRAM, you have/);
    }
    // And a row that genuinely does not fit still says so — the badge is not
    // simply disabled. 48 GB required against 16 GB available.
    // P0-226: 48 -> 44. The 48 was a hand-typed `minVramGB`; the 44 is
    // derived — 42,520,413,916 bytes of weights + 1 GiB of measured runtime
    // overhead + 2.5 GiB of device reserve, rounded up for display. It is also
    // now the number `selectModelForQuery` admits on, which is the whole row:
    // on a 48 GB card this screen used to recommend this model and Auto mode
    // used to refuse it.
    expect(rowText('Llama 3.3 70B')).toMatch(/Needs 44 GB VRAM, you have 16/);
  }, 30_000);

  it('tells a 96 GB workstation that everything fits', async () => {
    // Jesse's other machine, an RTX PRO 6000 Blackwell. The largest row in the
    // table needs 80 GB. A 96 GB card being told a 20 GB model "exceeds VRAM"
    // is the same defect one order of magnitude worse, so it gets its own case.
    //
    // P0-136 moved the recommendation on this machine from Nemotron 70B to
    // Llama 4 Scout, and that is the FIX arriving, not a regression. The search
    // in `applyGpuFacts` walks the table from the end and takes the first row
    // that fits, which is only "the largest that fits" if the table is ordered
    // by requirement. It was not: `gemma4:e4b` sat at index 1 claiming 10 GB
    // between two rows claiming 6 and 12, and `llama4:scout` sat between two
    // 48s claiming 48 for 62.81 GiB of weights. Repairing those two and putting
    // Scout in a tier of its own makes the order 6/12/12/12/12/20/20/24/48/48/80
    // -- monotone, which is the precondition that search always assumed.
    installElectronShell(
      {
        present: true,
        name: 'NVIDIA RTX PRO 6000 Blackwell',
        type: 'nvidia',
        vramGB: 96,
        vramKnown: true,
        vramSource: 'nvidia-smi',
        detectedAt: '2026-08-26T05:41:00Z',
        error: null,
      },
      [],
    );
    await walkToModelStep();

    expect(screen.getByText('Detected NVIDIA RTX PRO 6000 Blackwell with 96 GB VRAM')).not.toBeNull();
    for (const name of ['Gemma 4 31B', 'Llama 3.3 70B', 'Llama 4 Scout', 'Nemotron 70B']) {
      expect(rowText(name)).not.toMatch(/Needs \d+ GB VRAM, you have/);
    }
    // And the recommendation is the biggest row that fits, not the entry
    // model: 67.4 GB of weights needing 80 GB, on a 96 GB card.
    expect(rowText('Llama 4 Scout')).toMatch(/Recommended/);
    expect(screen.getAllByText(/^Recommended$/)).toHaveLength(1);
  }, 30_000);

  it('recommends the largest model that fits, not the smallest in the list', async () => {
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // 16 GB: the largest fitting row is Gemma 3 12B / Gemma 4 12B / Phi-4 at
    // 12 GB — NOT the 3.3 GB entry model the live CTA pushed. The badge lands
    // on exactly one row.
    const recommended = screen.getAllByText(/^Recommended$/);
    expect(recommended).toHaveLength(1);
    expect(rowText('Gemma 4 12B')).toMatch(/Recommended/);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// P0-134 second defect — the displayed number IS the compared number
// ---------------------------------------------------------------------------

describe('the fit comparison shows both of its operands (P0-134)', () => {
  it('prints the required VRAM next to the download size on every row', async () => {
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // `Gemma 4 12B — 7.6 GB — Exceeds VRAM` read as 7.6 < 8 arithmetic failure
    // because the 12 was never on screen. Both numbers now are.
    expect(rowText('Gemma 4 12B')).toMatch(/7\.6 GB download - needs 11 GB VRAM/);
    // P0-226, AND THIS PAIR IS THE FINDING. E4B is a 9.6 GB download that
    // needs 6 GB of VRAM; the 7.6 GB download above it needs 11. The bigger
    // download is the SMALLER model to run, measured: `GET /api/ps` reports
    // 3,401,475,685 bytes resident for gemma4:e4b at num_ctx 24576, "100% GPU",
    // against 8,406,475,734 for gemma4:12b.
    //
    // Every rule the product used to have ranked these the other way round,
    // because every one of them computed over the download size: P0-136 typed
    // 12 for both, and go-server's 55%-of-VRAM cap excluded E4B from a 16 GB
    // card while admitting 12B. Reverting either half puts a 12 back here.
    expect(rowText('Gemma 4 E4B')).toMatch(/9\.6 GB download - needs 6 GB VRAM/);
  }, 30_000);

  it('names both sides of the comparison in the failing badge', async () => {
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // Not a bare "Exceeds VRAM" — the number it exceeded, and by how much.
    //
    // P0-136: the number used to be 48, for a model whose weights are 62.81
    // GiB. It did not merely exceed a 16 GB card; it could not have run on the
    // 48 GB card the row claimed to need, and on such a card this screen said
    // "fits" and recommended it.
    // P0-226: 80 -> 67. The 80 was P0-136's repair of a 48 that could not
    // hold 62.81 GiB of weights, chosen as "the smallest card that ships above
    // the floor". The 67 is not chosen at all: 67,436,862,523 + 1 GiB + 2.5 GiB.
    expect(rowText('Llama 4 Scout')).toMatch(/Needs 67 GB VRAM, you have 16/);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// P0-134 — an installed model is never told it does not fit
// ---------------------------------------------------------------------------

describe('an already-installed model is never reported as too big to install', () => {
  it('gives installed-and-oversized its own message, not the download-blocking one', async () => {
    // 12 GB card, and Gemma 4 26B MoE (20 GB required) already on disk.
    installElectronShell(
      { ...RX_9070_XT, name: 'AMD Radeon RX 7700 XT', vramGB: 12 },
      ['gemma4:26b'],
    );
    await walkToModelStep();

    const row = rowText('Gemma 4 26B MoE');
    // The live screen said `Exceeds VRAM — Installed` about a model the user
    // already had. Installed-and-oversized is real, and it is a DIFFERENT
    // sentence: the model runs, it just spills to system RAM.
    expect(row).toMatch(/Bigger than your 12 GB VRAM - will run slowly/);
    expect(row).not.toMatch(/Needs \d+ GB VRAM, you have/);
  }, 30_000);

  it('still shows the plain Installed badge when the model does fit', async () => {
    installElectronShell(RX_9070_XT, ['gemma3:4b']);
    await walkToModelStep();

    const row = rowText('Gemma 3 4B · vision');
    expect(row).toMatch(/Installed/);
    expect(row).not.toMatch(/will run slowly/);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// P3-34 — unknown renders as unknown
// ---------------------------------------------------------------------------

describe('a failed detection is shown as unknown, never as a number (P3-34)', () => {
  it('states that memory could not be read instead of printing a default', async () => {
    installElectronShell(UNKNOWN_GPU, []);
    await walkToModelStep();

    expect(screen.getByText(/No GPU detected on this machine/)).not.toBeNull();
    expect(screen.getByText(/model fit is unknown/)).not.toBeNull();
    // No sentence anywhere claims a measured budget. The two numbers the old
    // code would have invented were 8 (the Electron uint32 clamp) and 2 (the
    // download block's default); this rejects any of them.
    expect(screen.queryByText(/Detected .* with \d+ GB VRAM/)).toBeNull();
    expect(screen.queryByText(/fit your \d+ GB VRAM/)).toBeNull();
  }, 30_000);

  it('flags nothing as exceeding a budget it does not know', async () => {
    installElectronShell(UNKNOWN_GPU, []);
    await walkToModelStep();

    // Unknown is not "exceeds". Every row, including the 65 GB one.
    for (const name of ['Gemma 3 4B · vision', 'Gemma 4 26B MoE', 'Llama 4 Scout']) {
      expect(rowText(name)).not.toMatch(/Needs \d+ GB VRAM, you have/);
    }
    // And nothing is recommended, because there is no basis to recommend on.
    expect(screen.queryByText(/^Recommended$/)).toBeNull();
  }, 30_000);

  it('does not report "All recommended models installed" with nothing installed', async () => {
    installElectronShell(UNKNOWN_GPU, []);
    await walkToModelStep();

    // THE P3-34 defect: unknown VRAM -> 2 GB default -> nothing fits -> nothing
    // missing -> green tick. On a machine with zero models.
    expect(screen.queryByText(/All recommended models installed/)).toBeNull();
  }, 30_000);

  it('offers no recommended download at all when VRAM is unknown (P3-240)', async () => {
    installElectronShell(UNKNOWN_GPU, []);
    await walkToModelStep();

    // This screen used to render, together:
    //   "No GPU detected on this machine - model fit is unknown"
    //   [Download recommended for your GPU (~31 GB)]
    //   "3 recommended models - GPU memory unknown, so fit was not checked"
    // Both sentences true; the pair invites a 31 GB download on a
    // recommendation the same screen has withdrawn.
    //
    // REVERT CHECK: restore the `availableVramGB === null ? RECOMMENDED_STACK`
    // arm in the download block and this fails on the first assertion, finding
    // "Download recommended for your GPU".
    expect(screen.queryByText(/Download recommended for your GPU/)).toBeNull();
    expect(screen.queryByText(/GPU memory unknown, so fit was not checked/)).toBeNull();

    // What it says instead: why there is no recommendation, and a way to
    // measure again rather than a dead end.
    expect(screen.getByTestId('model-no-recommendation')).not.toBeNull();
    expect(screen.getByText(/memory was not measured/)).not.toBeNull();
    expect(screen.getByRole('button', { name: /Check hardware again/ })).not.toBeNull();
  }, 30_000);

  it('does not claim the recommended set is complete on an unmeasured machine', async () => {
    installElectronShell(UNKNOWN_GPU, ['gemma3:4b', 'gemma4:e4b', 'gemma4:26b']);
    await walkToModelStep();

    // "All recommended models installed" is a claim about which models this
    // machine needs, and nothing measured the machine. P3-34 made this branch
    // reachable only when the models were genuinely present; P3-240 removes
    // the claim entirely when the budget behind "recommended" is unknown.
    expect(screen.queryByText(/All recommended models installed/)).toBeNull();
    expect(screen.getByTestId('model-no-recommendation')).not.toBeNull();
  }, 30_000);

  it('still says "All installed" when they genuinely are and VRAM IS known', async () => {
    // P0-274 changed WHICH models make this true, and that is the point.
    //
    // It used to install ['gemma3:4b', 'gemma4:e4b', 'gemma4:26b'] -- the old
    // hand-typed RECOMMENDED_STACK -- on a 16 GB card. Two of those three are
    // in go-server's DERIVED `detect.NeverRecommendedTags`, so the screen was
    // reporting "all recommended models installed" about a set the product
    // would never route to. The recommendation is derived now, and at 16 GB the
    // ladder's answer is gemma4:12b (M1: tool-capable default for 12 & 16 GB).
    installElectronShell(RX_9070_XT, ['gemma4:12b']);
    await walkToModelStep();

    expect(screen.getByText(/All recommended models installed/)).not.toBeNull();
  }, 30_000);

  it('does NOT call the old stack complete on the card it used to', async () => {
    // The other direction, and the one that makes the test above mean
    // something. Restore the three-tag literal to RECOMMENDED_STACK and this
    // fails: with exactly those three installed and gemma4:12b absent, the
    // screen would again claim the recommended set is complete.
    installElectronShell(RX_9070_XT, ['gemma3:4b', 'gemma4:e4b', 'gemma4:26b']);
    await walkToModelStep();

    expect(screen.queryByText(/All recommended models installed/)).toBeNull();
    expect(screen.getByRole('button', { name: /Download recommended for your GPU/i })).not.toBeNull();
    // And what it offers is the model Auto mode will actually run.
    expect(screen.getByText(/Gemma 4 12B is the model RigRun will run on your 16 GB GPU/)).not.toBeNull();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// P3-34 — the hardware requirement is derived, not asserted
// ---------------------------------------------------------------------------

describe('the local-mode requirement comes from the model table (P3-34)', () => {
  it('names the entry model\'s 6 GB and no GPU vendor', async () => {
    installElectronShell(RX_9070_XT, []);
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));

    const local = await waitFor(() => {
      const el = document.querySelector('input[name="backend-mode"][value="local"]');
      expect(el).not.toBeNull();
      return el as HTMLInputElement;
    });
    const label = (local.closest('label')?.textContent ?? '').replace(/\s+/g, ' ');

    // Was: "an NVIDIA GPU with 24 GB or more for the larger tiers" — a literal
    // nothing checked, on a screen whose own table starts at 6 GB.
    expect(label).toMatch(/6 GB of VRAM for the entry model/);
    // P0-136: 48 -> 80. Derived from the table by `localVramRangeGB()`, which
    // is the point of deriving it -- the sentence moved when the table did.
    // P0-226: 80 -> 67, and the entry figure stays 6 for a different reason
    // than it used to be 6 — gemma3:4b was the 6 GB row, and the derived
    // minimum is now gemma4:e4b's measured 5.67 GiB. The sentence moved on its
    // own when the rule changed, which is the point of deriving it.
    expect(label).toMatch(/up to 67 GB/);
    expect(label).not.toMatch(/NVIDIA GPU with 24 GB/);
  }, 30_000);
});
