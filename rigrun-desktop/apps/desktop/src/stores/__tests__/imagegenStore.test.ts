// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockGetBackendUrlAsync, mockApiFetch } = vi.hoisted(() => ({
  mockGetBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
  mockApiFetch: vi.fn().mockResolvedValue({}),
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
    apiFetchRaw: vi.fn().mockResolvedValue({ ok: true, body: null }),
    getBackendUrlAsync: mockGetBackendUrlAsync,
    API_BASE: 'http://127.0.0.1:8787/api/v1',
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

import {
  useImagegenStore,
  type Generation,
  type GeneratedImage,
  type ProviderStatus,
  type GenerationRequest,
} from '../imagegenStore';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('imagegenStore — Zustand store for local image generation', () => {
  beforeEach(() => {
    useImagegenStore.getState().reset();
    vi.restoreAllMocks();
    mockGetBackendUrlAsync.mockResolvedValue('http://127.0.0.1:8787');
    mockApiFetch.mockResolvedValue({});
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with empty generations, no providers, and image gen disabled', () => {
      const state = useImagegenStore.getState();
      expect(state.generations.size).toBe(0);
      expect(state.activeGenerationId).toBeNull();
      expect(state.providers).toEqual([]);
      expect(state.defaultParams).toEqual({});
      expect(state.imageGenEnabled).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // startGeneration
  // --------------------------------------------------------------------------

  describe('startGeneration', () => {
    it('should create a generating entry with merged default params', () => {
      useImagegenStore.getState().setDefaultParams({ width: 1024, height: 1024 });

      useImagegenStore.getState().startGeneration(
        'gen-1',
        'comfyui',
        'sd-xl-turbo',
        'a cat in space',
      );

      const state = useImagegenStore.getState();
      expect(state.activeGenerationId).toBe('gen-1');

      const gen = state.generations.get('gen-1');
      expect(gen).toBeDefined();
      expect(gen?.status).toBe('generating');
      expect(gen?.progress).toBe(0);
      expect(gen?.request.prompt).toBe('a cat in space');
      expect(gen?.request.provider).toBe('comfyui');
      expect(gen?.request.model).toBe('sd-xl-turbo');
      expect(gen?.request.width).toBe(1024);
      expect(gen?.request.height).toBe(1024);
      expect(gen?.images).toEqual([]);
      expect(gen?.error).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // updateProgress
  // --------------------------------------------------------------------------

  describe('updateProgress', () => {
    it('should update step and progress for a generating entry', () => {
      useImagegenStore.getState().startGeneration('gen-p', 'comfyui', 'model', 'prompt');

      useImagegenStore.getState().updateProgress('gen-p', 10, 30, 0.33);

      const gen = useImagegenStore.getState().generations.get('gen-p');
      expect(gen?.currentStep).toBe(10);
      expect(gen?.totalSteps).toBe(30);
      expect(gen?.progress).toBeCloseTo(0.33);
    });

    it('should ignore progress for non-generating or missing entries', () => {
      useImagegenStore.getState().startGeneration('gen-done', 'comfyui', 'model', 'prompt');
      useImagegenStore.getState().completeGeneration('gen-done', [], 42, 5000);

      useImagegenStore.getState().updateProgress('gen-done', 5, 30, 0.5);

      const gen = useImagegenStore.getState().generations.get('gen-done');
      // Should remain at completed state progress (1.0)
      expect(gen?.progress).toBe(1.0);

      // Non-existent ID
      const sizeBefore = useImagegenStore.getState().generations.size;
      useImagegenStore.getState().updateProgress('nonexistent', 1, 10, 0.1);
      expect(useImagegenStore.getState().generations.size).toBe(sizeBefore);
    });
  });

  // --------------------------------------------------------------------------
  // completeGeneration
  // --------------------------------------------------------------------------

  describe('completeGeneration', () => {
    it('should finalize generation with images, seed, and duration', () => {
      useImagegenStore.getState().startGeneration('gen-c', 'sdwebui', 'model', 'sunset');

      const images: GeneratedImage[] = [
        { file_id: 'f-1', width: 512, height: 512, index: 0 },
        { file_id: 'f-2', width: 512, height: 512, index: 0 },
      ];

      useImagegenStore.getState().completeGeneration('gen-c', images, 123456, 8500);

      const gen = useImagegenStore.getState().generations.get('gen-c');
      expect(gen?.status).toBe('complete');
      expect(gen?.progress).toBe(1.0);
      expect(gen?.images).toHaveLength(2);
      expect(gen?.images[0].index).toBe(0);
      expect(gen?.images[1].index).toBe(1);
      expect(gen?.seed).toBe(123456);
      expect(gen?.duration).toBe(8500);
    });
  });

  // --------------------------------------------------------------------------
  // setError
  // --------------------------------------------------------------------------

  describe('setError', () => {
    it('should set error status and message', () => {
      useImagegenStore.getState().startGeneration('gen-e', 'comfyui', 'model', 'bad prompt');

      useImagegenStore.getState().setError('gen-e', 'NSFW content detected');

      const gen = useImagegenStore.getState().generations.get('gen-e');
      expect(gen?.status).toBe('error');
      expect(gen?.error).toBe('NSFW content detected');
    });

    it('should ignore setError for non-existent generation', () => {
      const sizeBefore = useImagegenStore.getState().generations.size;
      useImagegenStore.getState().setError('nonexistent', 'error');
      expect(useImagegenStore.getState().generations.size).toBe(sizeBefore);
    });
  });

  // --------------------------------------------------------------------------
  // Provider management
  // --------------------------------------------------------------------------

  describe('provider management', () => {
    it('setProviders should set the providers list', () => {
      const providers: ProviderStatus[] = [
        {
          provider: 'comfyui',
          available: true,
          url: 'http://localhost:8188',
          current_model: 'sd-xl',
          models: [{ name: 'SD XL', filename: 'sd-xl.safetensors', type: 'checkpoint' }],
        },
      ];

      useImagegenStore.getState().setProviders(providers);

      expect(useImagegenStore.getState().providers).toHaveLength(1);
      expect(useImagegenStore.getState().providers[0].provider).toBe('comfyui');
    });

    it('fetchProviders should call the backend and set providers', async () => {
      // Store calls apiFetch which returns parsed data directly
      mockApiFetch.mockResolvedValueOnce({
        providers: [
          { provider: 'sdwebui', available: true, url: 'http://localhost:7860', current_model: '', models: [] },
        ],
      });

      await useImagegenStore.getState().fetchProviders();

      expect(useImagegenStore.getState().providers).toHaveLength(1);
      expect(useImagegenStore.getState().providers[0].provider).toBe('sdwebui');
    });

    it('fetchProviders should not crash on failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Connection refused'));

      await useImagegenStore.getState().fetchProviders();

      expect(useImagegenStore.getState().providers).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // setDefaultParams / getDefaultRequest
  // --------------------------------------------------------------------------

  describe('default params', () => {
    it('setDefaultParams should merge with existing defaults', () => {
      useImagegenStore.getState().setDefaultParams({ width: 768 });
      useImagegenStore.getState().setDefaultParams({ height: 768 });

      expect(useImagegenStore.getState().defaultParams).toEqual({ width: 768, height: 768 });
    });

    it('getDefaultRequest should return full request with defaults merged', () => {
      useImagegenStore.getState().setDefaultParams({ steps: 50, cfg_scale: 10 });

      const req = useImagegenStore.getState().getDefaultRequest();

      expect(req.steps).toBe(50);
      expect(req.cfg_scale).toBe(10);
      // Should still have base defaults
      expect(req.width).toBe(512);
      expect(req.sampler).toBe('euler_a');
      expect(req.seed).toBe(-1);
      expect(req.prompt).toBe('');
    });
  });

  // --------------------------------------------------------------------------
  // setImageGenEnabled
  // --------------------------------------------------------------------------

  describe('setImageGenEnabled', () => {
    it('should toggle imageGenEnabled', () => {
      useImagegenStore.getState().setImageGenEnabled(true);
      expect(useImagegenStore.getState().imageGenEnabled).toBe(true);

      useImagegenStore.getState().setImageGenEnabled(false);
      expect(useImagegenStore.getState().imageGenEnabled).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useImagegenStore.getState().startGeneration('gen-r', 'comfyui', 'model', 'prompt');
      useImagegenStore.getState().setProviders([
        { provider: 'comfyui', available: true, url: 'http://localhost:8188', current_model: '', models: [] },
      ]);
      useImagegenStore.getState().setDefaultParams({ width: 1024 });
      useImagegenStore.getState().setImageGenEnabled(true);

      useImagegenStore.getState().reset();

      const state = useImagegenStore.getState();
      expect(state.generations.size).toBe(0);
      expect(state.activeGenerationId).toBeNull();
      expect(state.providers).toEqual([]);
      expect(state.defaultParams).toEqual({});
      expect(state.imageGenEnabled).toBe(false);
    });
  });
});
