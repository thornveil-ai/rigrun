// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-173 — the panel that vanished.
//
// P3-240 stopped the server inventing a model recommendation for a machine
// whose VRAM nobody measured: `RecommendModelForVRAM` answers only when the
// figure is real, and the handler sends `recommendation: null` otherwise. That
// is the right answer — a recommendation whose input is unknown is not a weaker
// recommendation, it is not a recommendation.
//
// But the models tab rendered the whole block behind `{recommendation && ...}`,
// so the card simply stopped appearing. A user with a working 16 GB card whose
// startup probe lost its race got an empty area, no sentence, and nothing to
// press. Strictly better than a confident wrong card, and still a dead end.
//
// The server has sent `recommendation_known` since P3-240 and the store dropped
// it on the floor. These cases pin the whole path: the flag reaches the store,
// an unknown answer is distinguished from an unasked one, the tab says which
// finding it is, and the button re-asks for real.
//
// SAFETY. `apiFetch` is mocked; no request leaves jsdom.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';

const { mockApiFetch, mockApiFetchRaw } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockApiFetchRaw: vi.fn().mockResolvedValue({ ok: true, body: null }),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: mockApiFetchRaw,
    getBackendUrl: vi.fn().mockReturnValue(''),
    getBackendUrlAsync: vi.fn().mockResolvedValue(''),
    getFileApiBase: vi.fn().mockReturnValue(''),
    API_BASE: '',
  };
});
vi.mock('@/lib/store-registry', () => ({ registerStoreReset: vi.fn() }));

import { useModelStore } from '@/stores/modelStore';
import { SettingsModelsTab } from '../settings-models-tab';

/** The server's answer on a machine it measured and could not recommend for. */
const MEASURED_NO_FIT = {
  recommendation: null,
  recommendation_known: false,
  gpu: { name: 'Intel UHD', vram_known: true, vram_gb: 1 },
  alternatives: [],
};

/** The server's answer on a machine whose memory it could not read at all. */
const UNMEASURED = {
  recommendation: null,
  recommendation_known: false,
  gpu: { name: 'GPU', vram_known: false, vram_gb: null },
  alternatives: [],
};

function routeFetch(recommended: unknown) {
  mockApiFetch.mockImplementation(async (path: string) => {
    if (path === '/models/local/recommended') return recommended;
    if (path === '/models/local/status') {
      return { gpu: null, ollama_running: false, running_models: [], warnings: [] };
    }
    if (path === '/models/local') return { models: [] };
    if (path === '/models/cloud') return { configured: false, models: [] };
    return {};
  });
}

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetchRaw.mockReset();
  mockApiFetchRaw.mockResolvedValue({ ok: true, body: null });
  delete (window as unknown as Record<string, unknown>).rigrun;
  useModelStore.setState({
    recommendation: null,
    recommendationKnown: null,
    vramKnown: null,
    gpuInfo: null,
    localModels: [],
    pullProgress: {},
  });
});
afterEach(() => cleanup());

describe('P0-173: the store carries WHY there is no recommendation', () => {
  it('records a measured "nothing to recommend" as false, not as silence', async () => {
    routeFetch(MEASURED_NO_FIT);
    await useModelStore.getState().fetchRecommendation();
    expect(useModelStore.getState().recommendation).toBeNull();
    expect(
      useModelStore.getState().recommendationKnown,
      'recommendation_known was dropped, so the tab has no way to tell an ' +
        'unmeasured machine from an unasked question and renders nothing either way.',
    ).toBe(false);
    expect(useModelStore.getState().vramKnown).toBe(true);
  });

  it('keeps a request that never completed as null — it established nothing', async () => {
    // Seed the state a successful measurement would leave behind...
    routeFetch(MEASURED_NO_FIT);
    await useModelStore.getState().fetchRecommendation();
    expect(useModelStore.getState().recommendationKnown).toBe(false);

    // ...then lose the backend. A transport failure is not a finding about this
    // machine, and leaving `false` in place would let it masquerade as one.
    mockApiFetch.mockRejectedValue(new Error('connection refused'));
    await useModelStore.getState().fetchRecommendation();
    expect(useModelStore.getState().recommendationKnown).toBeNull();
  });

  it('falls back to the recommendation itself on a backend too old to send the flag', async () => {
    routeFetch({ recommendation: { model_name: 'gemma4:12b', description: '', quality: 'best', vram_needed_mb: 12000 } });
    await useModelStore.getState().fetchRecommendation();
    expect(useModelStore.getState().recommendationKnown).toBe(true);
  });
});

describe('P0-173: an empty panel explains itself and offers an action', () => {
  it('says why there is no recommendation and how to change that', async () => {
    routeFetch(UNMEASURED);
    render(<SettingsModelsTab />);

    const panel = await waitFor(() => screen.getByTestId('models-no-recommendation'), {
      timeout: 5000,
    });
    expect(
      panel,
      'the recommendation block rendered behind `{recommendation && ...}` and simply ' +
        'did not appear, leaving an empty area with no sentence and no next step.',
    ).toBeTruthy();

    // The finding the server actually reported, not the other one.
    expect(screen.getByText(/could not read this machine's graphics memory/i)).toBeTruthy();
    expect(screen.getByTestId('models-recheck-hardware')).toBeTruthy();
  }, 15000);

  it('tells a measured machine that nothing FITS, which is a different sentence', async () => {
    routeFetch(MEASURED_NO_FIT);
    render(<SettingsModelsTab />);

    await waitFor(() => screen.getByTestId('models-no-recommendation'), { timeout: 5000 });
    expect(screen.getByText(/nothing in the list below fits its memory/i)).toBeTruthy();
    expect(screen.queryByText(/could not read this machine's graphics memory/i)).toBeNull();
  }, 15000);

  it('re-asks the backend for real when the button is pressed, and reports an unchanged answer', async () => {
    routeFetch(UNMEASURED);
    render(<SettingsModelsTab />);
    await waitFor(() => screen.getByTestId('models-no-recommendation'), { timeout: 5000 });

    const before = mockApiFetch.mock.calls.filter(
      (c) => c[0] === '/models/local/recommended',
    ).length;

    fireEvent.click(screen.getByTestId('models-recheck-hardware'));

    await waitFor(
      () =>
        expect(
          mockApiFetch.mock.calls.filter((c) => c[0] === '/models/local/recommended').length,
        ).toBeGreaterThan(before),
      { timeout: 5000 },
    );

    // P0-163's lesson: a button that silently does nothing is indistinguishable
    // from a broken one.
    await waitFor(() => expect(screen.getByTestId('models-recheck-still-unknown')).toBeTruthy(), {
      timeout: 5000,
    });
  }, 15000);

  it('shows nothing extra once a real recommendation arrives', async () => {
    routeFetch({
      recommendation: { model_name: 'gemma4:12b', description: 'dense 12B', quality: 'best', vram_needed_mb: 12000 },
      recommendation_known: true,
      gpu: { name: 'RTX', vram_known: true, vram_gb: 24 },
    });
    render(<SettingsModelsTab />);
    await waitFor(() => expect(screen.getAllByText(/gemma4:12b/).length).toBeGreaterThan(0), {
      timeout: 5000,
    });
    expect(screen.queryByTestId('models-no-recommendation')).toBeNull();
  }, 15000);
});

describe('B31: Models tab states hardware and disk requirements honestly', () => {
  it('a model too large for this PC says so and offers no download', async () => {
    mockApiFetch.mockImplementation(async (path: string) => {
      if (path === '/models/local/recommended') {
        return {
          recommendation: { model_name: 'gemma4:12b', description: 'dense 12B', quality: 'balanced', vram_needed_mb: 12000 },
          recommendation_known: true,
          gpu: { name: 'Test GPU', vram_known: true, vram_gb: 16 },
          alternatives: [],
        };
      }
      if (path === '/models/local/status') {
        return { gpu: { name: 'Test GPU', vram_gb: 16 }, running_models: [], ollama_running: true, warnings: [] };
      }
      if (path === '/models/local') return { models: [] };
      if (path === '/models/cloud') return { configured: false, models: [] };
      return {};
    });

    render(<SettingsModelsTab />);

    await waitFor(() => {
      expect(screen.getAllByText(/needs 44 GB VRAM/i).length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText('Too large for this PC').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Download llama3.3:70b' })).toBeNull();
  });

  it('a download that will not fit on the drive asks first', async () => {
    (window as unknown as Record<string, unknown>).rigrun = {
      setup: { modelStore: async () => ({ freeBytes: 2e9 }) },
      preferences: { get: async () => null },
    };
    mockApiFetch.mockImplementation(async (path: string) => {
      if (path === '/models/local/recommended') {
        return {
          recommendation: null,
          recommendation_known: false,
          gpu: { name: 'Test GPU', vram_known: true, vram_gb: 24 },
          alternatives: [],
        };
      }
      if (path === '/models/local/status') {
        return { gpu: { name: 'Test GPU', vram_gb: 24 }, running_models: [], ollama_running: true, warnings: [] };
      }
      if (path === '/models/local') return { models: [] };
      if (path === '/models/cloud') return { configured: false, models: [] };
      return {};
    });

    render(<SettingsModelsTab />);

    const btn = await screen.findByRole('button', { name: 'Download gemma3:12b' });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(screen.getByText(/Only .* GB free on that drive/i)).toBeInTheDocument();
    });
    expect(mockApiFetchRaw).not.toHaveBeenCalledWith('/models/local/pull', expect.anything());
  });

  it('disables Download buttons while the server reports air_gapped (N4)', async () => {
    mockApiFetch.mockImplementation(async (path: string) => {
      if (path === '/health') return { air_gapped: true };
      if (path === '/models/local/recommended') {
        return {
          recommendation: { model_name: 'gemma4:12b', description: 'dense 12B', quality: 'balanced', vram_needed_mb: 12000 },
          recommendation_known: true,
          gpu: { name: 'Test GPU', vram_known: true, vram_gb: 24 },
          alternatives: [],
        };
      }
      if (path === '/models/local/status') {
        return { gpu: { name: 'Test GPU', vram_gb: 24 }, running_models: [], ollama_running: true, warnings: [] };
      }
      if (path === '/models/local') return { models: [] };
      if (path === '/models/cloud') return { configured: false, models: [] };
      return {};
    });

    render(<SettingsModelsTab />);

    const wantTitle =
      'Air-gapped is on, so RigRun will not download models. Turn it off in Settings > Routing to download.';
    await waitFor(() => {
      const btns = screen.getAllByRole('button', { name: 'Download gemma3:4b' });
      expect(btns[0]).toBeDisabled();
      expect(btns[0]).toHaveAttribute('title', wantTitle);
    });
  });
});


