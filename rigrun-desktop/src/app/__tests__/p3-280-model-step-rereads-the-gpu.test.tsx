// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-280 — the Model step reads the GPU again on its own.
//
// WHAT WAS MEASURED, in the packaged app
// --------------------------------------
// One run showed "No GPU detected on this machine" on the Model step AFTER
// /health had already returned 200, and clicking "Check again" fixed it. The
// next run, same binary and same machine, showed the card correctly on first
// paint. The backend is right in both: 39D confirmed it reports
// {name:"AMD Radeon RX 9070 XT", vram_gb:16, vram_known:true,
//  vram_source:"windows-registry-qwMemorySize"}.
//
// So this is a render-timing defect, not a detection one. The renderer asked
// once, at mount, and whatever came back became the screen.
//
// P0-163 had already made the backend's UNKNOWN expire in 20 seconds instead of
// five minutes, specifically so that asking again works. It then left the
// asking to a button. A fact that becomes available on its own, behind a
// control the user has no reason to press, is not available.
//
// SAFETY: `fetch` records and throws — :8787 on this workstation may be a live
// backend. Timers are faked, so the re-ask schedule is advanced rather than
// waited out; nothing here sleeps and nothing leaves the process.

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

/** The startup probe losing its race: asked, and nobody knows. */
const UNKNOWN_GPU: GpuFacts = {
  present: false,
  name: null,
  type: 'unknown',
  vramGB: null,
  vramKnown: false,
  vramSource: null,
  detectedAt: null,
  error: null,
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
 * A desktop shell whose hardware answer comes from a QUEUE, so a test can
 * reproduce the real sequence: the startup probe loses its race and a later
 * one wins. The last entry repeats once the queue runs dry.
 */
function installElectronShell(answers: Array<GpuFacts | null>) {
  const calls = { count: 0 };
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
      listModels: async () => ({ models: [] }),
      installOllama: async () => ({ success: true }),
      pullModel: async () => ({ success: true }),
      gpuInfo: async () => {
        const i = Math.min(calls.count, answers.length - 1);
        calls.count += 1;
        return answers[i];
      },
      onInstallStatus: () => () => {},
      onPullProgress: () => () => {},
      complete: async () => true,
    },
  };
  return calls;
}

/** Screen one -> Configure -> Engine -> Model. The real path, no shortcuts. */
async function walkToModelStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

/** Advance fake timers by ms, flushing the promises each probe awaits. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  // Installed BEFORE anything renders: the re-ask schedule is set up during the
  // Model step's first effect pass, so a timer scheduled under real timers
  // could not be advanced afterwards. `shouldAdvanceTime` keeps testing-
  // library's own waitFor polling alive while the schedule stays controllable.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  installOfflineFetch();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

describe('P3-280 — the Model step re-reads the GPU without being clicked', () => {
  it('replaces "no GPU" with the real card once the backend can answer', async () => {
    // The exact packaged sequence: the mount probe loses the race, and the
    // machine is quiet by the time the next one runs.
    installElectronShell([UNKNOWN_GPU, RX_9070_XT]);
    await walkToModelStep();

    // First paint is the honest unknown, which is correct — the screen must
    // not invent a card it was not given.
    expect(screen.queryByText('Detected AMD Radeon RX 9070 XT with 16 GB VRAM')).toBeNull();

    // The first re-ask is short: the commonest cause is this screen beating
    // the backend to the question, where there is no cached answer to wait out.
    await advance(2_500);

    await waitFor(() =>
      expect(screen.queryByText('Detected AMD Radeon RX 9070 XT with 16 GB VRAM')).not.toBeNull(),
    );
    // And the recommendation the whole step exists for comes back with it.
    expect(screen.queryByTestId('model-no-recommendation')).toBeNull();
  }, 30_000);

  it('waits out the backend 20s unknown cache before giving up', async () => {
    // A machine still busy after the quick retry. The later probes must be
    // spaced past gpuUnknownCacheDuration or they re-read the same cached
    // failure and measure nothing.
    installElectronShell([UNKNOWN_GPU, UNKNOWN_GPU, RX_9070_XT]);
    await walkToModelStep();

    await advance(2_500);
    expect(screen.queryByText('Detected AMD Radeon RX 9070 XT with 16 GB VRAM')).toBeNull();

    await advance(22_000);
    await waitFor(() =>
      expect(screen.queryByText('Detected AMD Radeon RX 9070 XT with 16 GB VRAM')).not.toBeNull(),
    );
  }, 30_000);

  it('stops asking, and says so, when the machine never answers', async () => {
    // A bounded budget: a screen that re-probes forever is its own defect.
    // "still unknown" was previously reachable only by pressing the button, so
    // a user who never pressed it saw an unqualified "no GPU" indefinitely.
    const calls = installElectronShell([UNKNOWN_GPU]);
    await walkToModelStep();
    const afterMount = calls.count;

    await advance(2_500);
    await advance(22_000);
    await advance(22_000);
    await advance(22_000);
    const afterBudget = calls.count;
    expect(afterBudget).toBeGreaterThan(afterMount);

    await waitFor(() => expect(screen.queryByTestId('model-no-recommendation')).not.toBeNull());

    // Bounded: a long wait past the budget adds no further probes.
    await advance(120_000);
    expect(calls.count).toBe(afterBudget);
  }, 30_000);
});
