// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => {
  // localStorage must be stubbed before modelStore is imported because
  // loadFavorites() runs at module scope inside initialState.
  const store: Record<string, string> = {};
  const lsMock = {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
    get length() { return Object.keys(store).length; },
    key: (i: number) => Object.keys(store)[i] ?? null,
  };
  // Only define if not already a real implementation
  if (typeof globalThis.localStorage === 'undefined' ||
      typeof globalThis.localStorage.getItem !== 'function') {
    Object.defineProperty(globalThis, 'localStorage', {
      value: lsMock,
      writable: true,
      configurable: true,
    });
  }
  return { mockApiFetch: vi.fn().mockResolvedValue({}) };
});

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
    apiFetchRaw: vi.fn().mockResolvedValue({ ok: true, body: null }),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
  };
});

// P0-225. store-registry is NOT a store — three free functions and two Maps,
// so it takes the `@/lib/api` conversion. This mock named ONE export of three:
// `registerStoreRef` and `resetAllStores` were absent, and modelStore.ts is the
// only reason that was survivable (it calls neither). A store that gains a
// registerStoreRef call would have thrown at import, in a module-level side
// effect, which is the P0-218 shape. Spreading removes the question.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

vi.mock('../toastStore', () => ({
  useToastStore: {
    getState: vi.fn().mockReturnValue({ addToast: vi.fn() }),
  },
}));

import {
  useModelStore,
  type LocalModel,
  type CloudModel,
  type GPUInfo,
  type ModelRecommendation,
} from '../modelStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLocalModel(overrides: Partial<LocalModel> = {}): LocalModel {
  return {
    name: 'gemma4:26b',
    size: 9_000_000_000,
    size_human: '9.0 GB',
    digest: 'sha256:abc123',
    modified_at: '2026-01-15T00:00:00Z',
    family: 'gemma4',
    parameter_size: '14B',
    quantization: 'Q4_K_M',
    tier: 'balanced',
    vram_estimate_mb: 10240,
    ...overrides,
  };
}

function makeCloudModel(overrides: Partial<CloudModel> = {}): CloudModel {
  return {
    id: 'anthropic/claude-3.5-sonnet',
    name: 'Claude 3.5 Sonnet',
    context_length: 200000,
    pricing: {
      prompt: '0.000003',
      completion: '0.000015',
    },
    top_provider: {
      max_completion_tokens: 8192,
    },
    ...overrides,
  };
}

function makeGPUInfo(overrides: Partial<GPUInfo> = {}): GPUInfo {
  return {
    name: 'NVIDIA RTX 4090',
    vram_gb: 24,
    driver: '555.42',
    is_available: true,
    type: 'nvidia',
    ...overrides,
  };
}

function makeRecommendation(
  overrides: Partial<ModelRecommendation> = {},
): ModelRecommendation {
  return {
    model_name: 'gemma4:26b',
    description: 'Best balance of quality and speed for your GPU',
    quality: 'balanced',
    vram_needed_mb: 10240,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// localStorage stub
// ---------------------------------------------------------------------------

function stubLocalStorage(data: Record<string, string> = {}) {
  const store: Record<string, string> = { ...data };
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key];
    }),
    clear: vi.fn(() => {
      for (const key of Object.keys(store)) delete store[key];
    }),
    get length() {
      return Object.keys(store).length;
    },
    key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
  });
  return store;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('modelStore — Zustand store for model discovery and management', () => {
  beforeEach(() => {
    // Clear localStorage BEFORE reset() because reset() calls loadFavorites()
    // which reads from localStorage. If a previous test persisted favorites,
    // they would leak into the next test's initial state.
    stubLocalStorage();
    useModelStore.getState().reset();
    mockApiFetch.mockReset().mockResolvedValue({});
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with empty models, not loading, and no GPU info', () => {
      const state = useModelStore.getState();
      expect(state.localModels).toEqual([]);
      expect(state.loadingLocal).toBe(false);
      expect(state.gpuInfo).toBeNull();
      expect(state.recommendation).toBeNull();
      expect(state.cloudModels).toEqual([]);
      expect(state.loadingCloud).toBe(false);
      expect(state.cloudConfigured).toBe(false);
      expect(state.pullProgress).toEqual({});
    });
  });

  // --------------------------------------------------------------------------
  // fetchLocalModels
  // --------------------------------------------------------------------------

  describe('fetchLocalModels', () => {
    it('should populate localModels from backend response', async () => {
      const models = [
        makeLocalModel({ name: 'gemma4:26b' }),
        makeLocalModel({ name: 'gemma4:e4b', size: 5_000_000_000 }),
      ];
      mockApiFetch.mockResolvedValueOnce({ models });

      await useModelStore.getState().fetchLocalModels();

      const state = useModelStore.getState();
      expect(state.localModels).toHaveLength(2);
      expect(state.localModels[0].name).toBe('gemma4:26b');
      expect(state.localModels[1].name).toBe('gemma4:e4b');
      expect(state.loadingLocal).toBe(false);
    });

    it('should handle error gracefully and stop loading', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Connection refused'));

      await useModelStore.getState().fetchLocalModels();

      const state = useModelStore.getState();
      expect(state.localModels).toEqual([]);
      expect(state.loadingLocal).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // fetchCloudModels
  // --------------------------------------------------------------------------

  describe('fetchCloudModels', () => {
    it('should populate cloudModels and set cloudConfigured from backend', async () => {
      const models = [
        makeCloudModel({ id: 'anthropic/claude-3.5-sonnet' }),
        makeCloudModel({ id: 'openai/gpt-4o', name: 'GPT-4o' }),
      ];
      mockApiFetch.mockResolvedValueOnce({ configured: true, models });

      await useModelStore.getState().fetchCloudModels();

      const state = useModelStore.getState();
      expect(state.cloudModels).toHaveLength(2);
      expect(state.cloudConfigured).toBe(true);
      expect(state.loadingCloud).toBe(false);
    });

    it('should handle error gracefully and stop loading', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Unauthorized'));

      await useModelStore.getState().fetchCloudModels();

      const state = useModelStore.getState();
      expect(state.cloudModels).toEqual([]);
      expect(state.cloudConfigured).toBe(false);
      expect(state.loadingCloud).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // fetchGPUStatus
  // --------------------------------------------------------------------------

  describe('fetchGPUStatus', () => {
    it('should populate gpuInfo and localModelStatus', async () => {
      const gpu = makeGPUInfo();
      const runningModels = [{ name: 'gemma4:26b', size: 9e9, size_vram: 8e9 }];
      mockApiFetch.mockResolvedValueOnce({
        gpu,
        memory_percent: 42,
        memory_total_mb: 24576,
        memory_used_mb: 10240,
        running_models: runningModels,
        ollama_running: true,
        warnings: [],
      });

      await useModelStore.getState().fetchGPUStatus();

      const state = useModelStore.getState();
      expect(state.gpuInfo).toEqual(gpu);
      expect(state.localModelStatus.ollamaHealthy).toBe(true);
      expect(state.localModelStatus.runningModels).toEqual(runningModels);
    });

    it('should handle null running_models from backend', async () => {
      mockApiFetch.mockResolvedValueOnce({
        gpu: makeGPUInfo(),
        memory_percent: 0,
        memory_total_mb: 0,
        memory_used_mb: 0,
        running_models: null,
        ollama_running: false,
        warnings: [],
      });

      await useModelStore.getState().fetchGPUStatus();

      const state = useModelStore.getState();
      expect(state.localModelStatus.runningModels).toEqual([]);
      expect(state.localModelStatus.ollamaHealthy).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // fetchRecommendation
  // --------------------------------------------------------------------------

  describe('fetchRecommendation', () => {
    it('should populate recommendation from backend', async () => {
      const rec = makeRecommendation();
      mockApiFetch.mockResolvedValueOnce({ recommendation: rec });

      await useModelStore.getState().fetchRecommendation();

      expect(useModelStore.getState().recommendation).toEqual(rec);
    });

    it('should handle error gracefully', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Failed'));

      await useModelStore.getState().fetchRecommendation();

      expect(useModelStore.getState().recommendation).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // deleteModel
  // --------------------------------------------------------------------------

  describe('deleteModel', () => {
    it('should call delete endpoint and refresh local models', async () => {
      // Seed with a model so we can verify refresh
      useModelStore.setState({
        localModels: [makeLocalModel({ name: 'old-model:7b' })],
      });

      // First call: DELETE, second call: fetchLocalModels (triggered internally)
      mockApiFetch
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ models: [] });

      await useModelStore.getState().deleteModel('old-model:7b');

      // Verify the DELETE API call
      expect(mockApiFetch).toHaveBeenCalledWith(
        '/models/local/old-model%3A7b',
        { method: 'DELETE' },
      );
    });

    it('should handle delete error gracefully', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Not found'));

      // Should not throw
      await useModelStore.getState().deleteModel('nonexistent:latest');
    });
  });

  // --------------------------------------------------------------------------
  // toggleFavorite
  // --------------------------------------------------------------------------

  describe('toggleFavorite', () => {
    it('should add a model to favorites', () => {
      useModelStore.getState().toggleFavorite('anthropic/claude-3.5-sonnet');

      expect(useModelStore.getState().favoritedCloudModels).toContain(
        'anthropic/claude-3.5-sonnet',
      );
    });

    it('should remove a model from favorites on second toggle', () => {
      useModelStore.getState().toggleFavorite('anthropic/claude-3.5-sonnet');
      useModelStore.getState().toggleFavorite('anthropic/claude-3.5-sonnet');

      expect(useModelStore.getState().favoritedCloudModels).not.toContain(
        'anthropic/claude-3.5-sonnet',
      );
    });

    it('should persist favorites to localStorage', () => {
      const store = stubLocalStorage();

      useModelStore.getState().toggleFavorite('openai/gpt-4o');

      expect(localStorage.setItem).toHaveBeenCalledWith(
        'rigrun:model:favoritedCloudModels',
        expect.any(String),
      );
      // Verify the stored value contains the model ID
      const storedValue = (localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(JSON.parse(storedValue)).toContain('openai/gpt-4o');
    });
  });

  // --------------------------------------------------------------------------
  // getModelOptions
  // --------------------------------------------------------------------------

  describe('getModelOptions', () => {
    it('should always include the Auto option as the first entry', () => {
      const options = useModelStore.getState().getModelOptions();
      expect(options[0]).toMatchObject({
        id: 'auto',
        provider: 'local',
        label: 'Auto',
        backendId: 'auto',
      });
    });

    it('should build options from local and favorited cloud models', () => {
      const localModel = makeLocalModel({ name: 'gemma4:26b', tier: 'balanced' });
      const cloudModel = makeCloudModel({
        id: 'anthropic/claude-3.5-sonnet',
        name: 'Claude 3.5 Sonnet',
      });

      useModelStore.setState({
        localModels: [localModel],
        cloudModels: [cloudModel],
        favoritedCloudModels: ['anthropic/claude-3.5-sonnet'],
      });

      const options = useModelStore.getState().getModelOptions();

      // Auto + 1 local + 1 cloud = 3
      expect(options).toHaveLength(3);

      // Local model
      expect(options[1]).toMatchObject({
        id: 'local/gemma4:26b',
        provider: 'local',
        backendId: 'gemma4:26b',
        free: true,
      });

      // Cloud model
      expect(options[2]).toMatchObject({
        id: 'cloud/anthropic/claude-3.5-sonnet',
        provider: 'cloud',
        backendId: 'openrouter/anthropic/claude-3.5-sonnet',
      });
    });

    it('should only include favorited cloud models, not all cloud models', () => {
      const cloudA = makeCloudModel({ id: 'anthropic/claude-3.5-sonnet', name: 'Claude' });
      const cloudB = makeCloudModel({ id: 'openai/gpt-4o', name: 'GPT-4o' });

      useModelStore.setState({
        localModels: [],
        cloudModels: [cloudA, cloudB],
        favoritedCloudModels: ['anthropic/claude-3.5-sonnet'], // Only Claude favorited
      });

      const options = useModelStore.getState().getModelOptions();

      // Auto + 1 cloud (only the favorited one)
      expect(options).toHaveLength(2);
      expect(options[1].id).toBe('cloud/anthropic/claude-3.5-sonnet');
    });
  });

  // --------------------------------------------------------------------------
  // isVisionCapableCloud (tested via getModelOptions)
  // --------------------------------------------------------------------------

  describe('isVisionCapableCloud — via getModelOptions', () => {
    it('should detect vision-capable cloud models', () => {
      const visionModel = makeCloudModel({
        id: 'anthropic/claude-3-5-sonnet-20241022',
        name: 'Claude 3.5 Sonnet (Oct 2024)',
      });
      const nonVisionModel = makeCloudModel({
        id: 'meta-llama/llama-3.1-405b',
        name: 'Llama 3.1 405B',
      });

      useModelStore.setState({
        localModels: [],
        cloudModels: [visionModel, nonVisionModel],
        favoritedCloudModels: [visionModel.id, nonVisionModel.id],
      });

      const options = useModelStore.getState().getModelOptions();
      const visionOpt = options.find((o) => o.id === `cloud/${visionModel.id}`);
      const nonVisionOpt = options.find((o) => o.id === `cloud/${nonVisionModel.id}`);

      expect(visionOpt?.visionCapable).toBe(true);
      expect(nonVisionOpt?.visionCapable).toBe(false);
    });

    it('should detect gpt-4o as vision capable', () => {
      const gpt4o = makeCloudModel({ id: 'openai/gpt-4o', name: 'GPT-4o' });

      useModelStore.setState({
        localModels: [],
        cloudModels: [gpt4o],
        favoritedCloudModels: [gpt4o.id],
      });

      const options = useModelStore.getState().getModelOptions();
      const opt = options.find((o) => o.id === `cloud/${gpt4o.id}`);
      expect(opt?.visionCapable).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // isVisionCapableLocal (tested via getModelOptions)
  // --------------------------------------------------------------------------

  // FINISH.md P0-2680 — THESE TWO CASES WERE THE FIFTH VISION TABLE'S ONLY
  // COVERAGE, AND THE TABLE IS GONE.
  //
  // They asserted `isVisionCapableLocal`, a PREFIX MATCH in this store over
  // `[llava, bakllava, llama3.2-vision, moondream, minicpm-v]` — byte for byte
  // the contents of go-server's `llm.visionModelPrefixes` from BEFORE P0-280
  // unified the other four onto one function. The second case is the sharpest
  // evidence of what that cost: it asserted `gemma4:26b` was NOT vision
  // capable, and gemma4:26b was measured reading a freshly minted 5-digit
  // nonce out of a PNG through this product's own /v1/chat/completions.
  //
  // `GET /v1/models/local` now carries `vision` per model, computed by
  // `llm.VisionSupport` — the same call the gate that refuses an image makes —
  // so there is no prefix list here to test. What replaces these is the
  // PASS-THROUGH, including the third state the old predicate could not
  // produce: it returned a boolean for every input, so `'unknown'` was
  // unreachable on the only branch a local user takes ([[P3-1835]]).
  describe('vision capability — answered by the server, not by a list here', () => {
    it('passes the server\u2019s answer through, in both directions', () => {
      useModelStore.setState({
        localModels: [
          makeLocalModel({ name: 'llava:13b', vision: true }),
          makeLocalModel({ name: 'gemma4:26b', vision: true }),
          makeLocalModel({ name: 'gemma4:e4b', vision: false }),
        ],
      });

      const options = useModelStore.getState().getModelOptions();
      expect(options.find((o) => o.id === 'local/llava:13b')?.visionCapable).toBe(true);
      // The case this replaces asserted `false` here, off the stale list.
      expect(options.find((o) => o.id === 'local/gemma4:26b')?.visionCapable).toBe(true);
      // P0-2765: measured blind while consuming the image's tokens.
      expect(options.find((o) => o.id === 'local/gemma4:e4b')?.visionCapable).toBe(false);
    });

    it('turns "nobody has catalogued this" into undefined, not into false', () => {
      useModelStore.setState({
        localModels: [
          makeLocalModel({ name: 'mistral-small3.1', vision: null }),
          makeLocalModel({ name: 'moondream:1.8b' }),
        ],
      });

      const options = useModelStore.getState().getModelOptions();
      // `null` from the server, and a backend too old to send the field, both
      // land on the one input `visionCapabilityOf` turns into 'unknown'.
      expect(options.find((o) => o.id === 'local/mistral-small3.1')?.visionCapable).toBeUndefined();
      expect(options.find((o) => o.id === 'local/moondream:1.8b')?.visionCapable).toBeUndefined();
    });
  });

  // --------------------------------------------------------------------------
  // pullModel
  // --------------------------------------------------------------------------

  describe('pullModel', () => {
    it('should create a progress entry with starting status', () => {
      // Mock global fetch for the SSE pull endpoint — resolve immediately with no body
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValueOnce({ done: true, value: undefined }),
          }),
        },
      });
      vi.stubGlobal('fetch', mockFetch);

      useModelStore.getState().pullModel('gemma4:e4b');

      const progress = useModelStore.getState().pullProgress['gemma4:e4b'];
      expect(progress).toBeDefined();
      expect(progress.modelName).toBe('gemma4:e4b');
      expect(progress.status).toBe('starting');
      expect(progress.percent).toBe(0);
    });
  });

  // --------------------------------------------------------------------------
  // cancelPull
  // --------------------------------------------------------------------------

  describe('cancelPull', () => {
    it('should remove pull progress entry', () => {
      // Seed a progress entry
      useModelStore.setState({
        pullProgress: {
          'gemma4:e4b': {
            modelName: 'gemma4:e4b',
            status: 'downloading',
            completed: 500,
            total: 1000,
            percent: 50,
          },
        },
      });

      useModelStore.getState().cancelPull('gemma4:e4b');

      expect(useModelStore.getState().pullProgress['gemma4:e4b']).toBeUndefined();
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should clear all state including pull controllers', () => {
      // Populate state
      useModelStore.setState({
        localModels: [makeLocalModel()],
        cloudModels: [makeCloudModel()],
        loadingLocal: true,
        loadingCloud: true,
        gpuInfo: makeGPUInfo(),
        recommendation: makeRecommendation(),
        cloudConfigured: true,
        pullProgress: {
          'test:latest': {
            modelName: 'test:latest',
            status: 'downloading',
            completed: 100,
            total: 200,
            percent: 50,
          },
        },
      });

      useModelStore.getState().reset();

      const state = useModelStore.getState();
      expect(state.localModels).toEqual([]);
      expect(state.cloudModels).toEqual([]);
      expect(state.loadingLocal).toBe(false);
      expect(state.loadingCloud).toBe(false);
      expect(state.gpuInfo).toBeNull();
      expect(state.recommendation).toBeNull();
      expect(state.cloudConfigured).toBe(false);
      expect(state.pullProgress).toEqual({});
    });
  });
});
