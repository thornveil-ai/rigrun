// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// THE DOWNLOAD BAR MUST NOT GO BACKWARDS BECAUSE OUR KNOWLEDGE IMPROVED.
//
// P0-188 fixed the NUMERATOR: progress had been per-layer, so the bar hit 100%
// at the end of blob one and a `Math.max` clamp pinned it there. Summing the
// layers fixed that. It left the DENOMINATOR inferred -- the sum of the
// `total`s Ollama had announced SO FAR -- and an inferred denominator grows
// mid-transfer, which makes the percentage fall when a new layer is announced.
//
// MEASURED BEFORE IT WAS CHANGED, 2026-09-13, in the packaged build installed
// by the real NSIS installer:
//
//   * Ollama pulls layers in manifest order, and the `model` (weights) layer is
//     FIRST in all five manifests on this machine -- gemma3:4b, gemma4:e4b,
//     gemma4:12b, gemma4:26b, nomic-embed-text -- at 97.6-100% of the total.
//   * A real captured gemma3:4b pull (753 NDJSON events) replayed through the
//     OLD arithmetic is perfectly monotonic: 0 -> 100, zero backward steps,
//     100% reached exactly once. So the failure mode is NOT the common case.
//   * `gemma4:12b` is the one model on this machine that dips, because its
//     175,115,584-byte projector layer is announced AFTER its 7,381,382,048-
//     byte weights layer. The bar reaches 100%, drops to 98%, and returns.
//
// This file pins the fix with that exact shape. The numbers below are read off
// the real manifest, not invented:
//
//     model      7,381,382,048   <- announced first, and it completes first
//     projector    175,115,584   <- announced only after the model is done
//     license           10,174
//     params                42
//
// and `MODEL_OPTIONS` carries 7,556,508,396 for the tag, which is that
// manifest's total. Using it as the denominator means the percentage is
// computed against a number that was known before the first byte moved.
//
// WHAT FAILS WHEN THE FIX IS REVERTED. Restore the summed denominator in
// `ModelDownloadStep`'s progress handler --
//
//     let completed = 0, total = 0;
//     for (const layer of layers.values()) { completed += layer.completed; total += layer.total; }
//     const raw = total > 0 ? (completed / total) * 100 : 0;
//
// -- and the first assertion below reads 100% where it now reads 98%, and the
// monotonic assertion reports a 100 -> 98 step. Verified in both directions.
//
// NO CLAMP IS ADDED, AND THAT MATTERS. P0-188 deleted a `Math.max` on purpose.
// The last case here proves the bar still follows `completed` DOWNWARDS when
// the bytes really are lost, which is what a full disk looks like: on a
// deliberately-full 700 MB volume Ollama's retries drove the reported figure
// from 152,313,248 to 4,358,720 over 25 seconds, and a bar that hid that would
// be lying about a download that was losing ground.
//
// SAFETY. `fetch` is stubbed to throw, and `pullModel` is a stub that never
// resolves on its own -- no assertion here can be satisfied by real bytes, and
// nothing reaches :8787 or the owner's Ollama on 11434.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { Onboarding } from '../onboarding';

type PullProgress = { status: string; completed: number; total: number; digest?: string };

/** Read off `registry.ollama.ai/library/gemma4/12b` on this machine. */
const GEMMA4_12B_MODEL_LAYER = 7_381_382_048;
const GEMMA4_12B_PROJECTOR_LAYER = 175_115_584;
/** `MODEL_OPTIONS` row for `gemma4:12b`. The manifest total. */
const GEMMA4_12B_SIZE_BYTES = 7_556_508_396;

interface Shell {
  pulls: string[];
  emit: (d: PullProgress) => void;
}

function installShell(): Shell {
  const prefs = new Map<string, string>();
  const listeners: Array<(d: PullProgress) => void> = [];
  const shell: Shell = { pulls: [], emit: (d) => { for (const l of listeners) l(d); } };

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
      listModels: async () => ({ models: [] }),
      installOllama: async () => ({ success: true }),
      // A 96 GB card, so every row fits and nothing is refused for VRAM.
      gpuInfo: async () => ({
        present: true,
        name: 'NVIDIA RTX PRO 6000 Blackwell',
        type: 'nvidia',
        vramGB: 96,
        vramKnown: true,
        vramSource: 'windows-registry-qwMemorySize',
        detectedAt: '2026-09-13T00:00:00Z',
        error: null,
      }),
      modelStore: async () => ({
        path: 'C:\\scratch\\models',
        confirmed: true,
        source: 'home',
        freeBytes: 500e9,
      }),
      onInstallStatus: () => () => {},
      onPullProgress: (cb: (d: PullProgress) => void) => {
        listeners.push(cb);
        return () => {
          const i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      complete: async () => true,
      // Never resolves. Every assertion is made while the pull is in flight.
      pullModel: (name: string) => {
        shell.pulls.push(name);
        return new Promise<{ success: boolean }>(() => {});
      },
      cancelPull: async () => ({ cancelled: true }),
    },
  };
  return shell;
}

/** Welcome -> Configure -> Engine -> Model, choose Gemma 4 12B, confirm. */
async function startGemma4_12bDownload(shell: Shell) {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  // P3-1821: the model rows are a radiogroup, not eleven loose buttons —
  // `role="radio"` + `aria-checked` is what tells a screen reader which model
  // the wizard will act on. This query moved with the role it asks about.
  const row = await screen.findByRole('radio', { name: /Gemma 4 12B/ });
  fireEvent.click(row);
  fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
  fireEvent.click(await screen.findByTestId('download-confirm-start'));
  await screen.findByTestId('download-cancel');
  expect(shell.pulls).toContain('gemma4:12b');
}

const barWidth = () => screen.getByTestId('download-progress-current').style.width;

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

describe('the download percentage is computed against a measured total', () => {
  it('does not read 100% when only the first-announced layer is complete', async () => {
    const shell = installShell();
    await startGemma4_12bDownload(shell);

    // The weights layer, announced first and finished, is 97.68% of the model.
    // With the denominator summed from announced layers it was the ONLY known
    // total at this instant, so it read 100%.
    await act(async () => {
      shell.emit({
        status: 'pulling sha256-model',
        completed: GEMMA4_12B_MODEL_LAYER,
        total: GEMMA4_12B_MODEL_LAYER,
        digest: 'sha256:model',
      });
    });

    const expected = `${Math.round((GEMMA4_12B_MODEL_LAYER / GEMMA4_12B_SIZE_BYTES) * 100)}%`;
    expect(expected).toBe('98%');
    await waitFor(() => expect(barWidth()).toBe('98%'));
  }, 30_000);

  it('never steps backwards when a later layer is announced', async () => {
    const shell = installShell();
    await startGemma4_12bDownload(shell);

    const widths: number[] = [];
    const sample = () => widths.push(Number.parseInt(barWidth(), 10));

    // The real gemma4:12b sequence: weights announced and completed, THEN the
    // projector announced at zero. The second event is the one that used to
    // enlarge the denominator and pull the bar down from 100 to 98.
    await act(async () => {
      shell.emit({ status: 'pulling sha256-model', completed: 0, total: GEMMA4_12B_MODEL_LAYER, digest: 'sha256:model' });
    });
    await waitFor(() => expect(barWidth()).toBe('0%'));
    sample();

    await act(async () => {
      shell.emit({
        status: 'pulling sha256-model',
        completed: GEMMA4_12B_MODEL_LAYER,
        total: GEMMA4_12B_MODEL_LAYER,
        digest: 'sha256:model',
      });
    });
    await waitFor(() => expect(barWidth()).toBe('98%'));
    sample();

    await act(async () => {
      shell.emit({
        status: 'pulling sha256-projector',
        completed: 0,
        total: GEMMA4_12B_PROJECTOR_LAYER,
        digest: 'sha256:projector',
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    sample();

    await act(async () => {
      shell.emit({
        status: 'pulling sha256-projector',
        completed: GEMMA4_12B_PROJECTOR_LAYER,
        total: GEMMA4_12B_PROJECTOR_LAYER,
        digest: 'sha256:projector',
      });
    });
    await waitFor(() => expect(barWidth()).toBe('100%'));
    sample();

    const steppedBack = widths.filter((w, i) => i > 0 && w < widths[i - 1]);
    expect({ widths, steppedBack }).toEqual({ widths: [0, 98, 98, 100], steppedBack: [] });
  }, 30_000);

  it('still follows the byte count DOWN when a transfer loses ground', async () => {
    // The full-disk shape, measured on a 700 MB volume: Ollama retries a part,
    // `completed` regresses, and the honest thing is to show that. P0-188
    // deleted the monotonic clamp for this reason and it stays deleted.
    const shell = installShell();
    await startGemma4_12bDownload(shell);

    await act(async () => {
      shell.emit({
        status: 'pulling sha256-model',
        completed: Math.round(GEMMA4_12B_SIZE_BYTES * 0.05),
        total: GEMMA4_12B_MODEL_LAYER,
        digest: 'sha256:model',
      });
    });
    await waitFor(() => expect(barWidth()).toBe('5%'));

    await act(async () => {
      shell.emit({
        status: 'pulling sha256-model',
        completed: Math.round(GEMMA4_12B_SIZE_BYTES * 0.01),
        total: GEMMA4_12B_MODEL_LAYER,
        digest: 'sha256:model',
      });
    });
    await waitFor(() => expect(barWidth()).toBe('1%'));
  }, 30_000);
});
