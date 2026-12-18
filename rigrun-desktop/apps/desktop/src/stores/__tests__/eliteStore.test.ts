// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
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
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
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

import { useEliteStore, type VRAMStatus, type TrainingJob } from '../eliteStore';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('eliteStore — Zustand store for Elite (on-device training) features', () => {
  beforeEach(() => {
    useEliteStore.getState().reset();
    mockApiFetch.mockReset().mockResolvedValue({});
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with default tab and empty data', () => {
      const state = useEliteStore.getState();
      expect(state.activeTab).toBe('models');
      expect(state.vram).toBeNull();
      expect(state.vramLoading).toBe(false);
      expect(state.trainingJob).toBeNull();
      expect(state.trainingHistory).toEqual([]);
      expect(state.datasetStatus).toBeNull();
      expect(state.trainingLoading).toBe(false);
      expect(state.trainingMode).toBe('sft');
      expect(state.trainingModes).toEqual([]);
      // P3-130(4): null until the backend has been asked. 'chat' as an
      // initial value was the panel's claim about an unread machine.
      expect(state.systemMode).toBeNull();
    });

    it('should have all expected actions defined', () => {
      const state = useEliteStore.getState();
      expect(typeof state.setActiveTab).toBe('function');
      expect(typeof state.fetchVRAM).toBe('function');
      expect(typeof state.loadModel).toBe('function');
      expect(typeof state.evictModel).toBe('function');
      expect(typeof state.fetchTrainingStatus).toBe('function');
      expect(typeof state.fetchTrainingHistory).toBe('function');
      expect(typeof state.startTraining).toBe('function');
      expect(typeof state.startSimPO).toBe('function');
      expect(typeof state.startGRPO).toBe('function');
      expect(typeof state.startSAPO).toBe('function');
      expect(typeof state.cancelTraining).toBe('function');
      expect(typeof state.buildDataset).toBe('function');
      expect(typeof state.fetchDatasetStatus).toBe('function');
      expect(typeof state.setTrainingMode).toBe('function');
      expect(typeof state.fetchTrainingModes).toBe('function');
      expect(typeof state.switchMode).toBe('function');
      expect(typeof state.reset).toBe('function');
    });
  });

  // --------------------------------------------------------------------------
  // setActiveTab
  // --------------------------------------------------------------------------

  describe('setActiveTab', () => {
    it('should switch between tabs', () => {
      useEliteStore.getState().setActiveTab('training');
      expect(useEliteStore.getState().activeTab).toBe('training');

      useEliteStore.getState().setActiveTab('models');
      expect(useEliteStore.getState().activeTab).toBe('models');
    });
  });

  // --------------------------------------------------------------------------
  // fetchVRAM
  // --------------------------------------------------------------------------

  // The fixtures below are VERBATIM captures from a running backend
  // (curl 127.0.0.1:8787/api/v1/elite/models), not hand-written shapes.
  //
  // That distinction is the whole point of this block. The previous version of
  // this suite asserted against { total_mb, used_mb, available_mb, models } —
  // a shape no RigRun endpoint has ever returned. It passed on every run while
  // the panel it covered rendered "NaN / NaN MB" and "No models loaded"
  // against a backend reporting two resident models. A mock invented to match
  // the code proves only that the code matches itself.
  describe('fetchVRAM', () => {
    it('reads the endpoint that actually carries the model slots', async () => {
      const live = {
        enabled: true,
        total_vram_mb: 16384,
        used_vram_mb: 3520,
        free_vram_mb: 8768,
        reserved_vram_mb: 4096,
        primary_model: 'gemma4:12b',
        models: [
          {
            name: 'nomic-embed-text:latest',
            role: 'secondary',
            size_vram: 323150151,
            size_disk: 323150151,
            is_loaded: true,
            loaded_at: 0,
            last_used: 1787480462,
          },
          {
            name: 'gemma4:e4b',
            role: 'classifier',
            size_vram: 3367921253,
            size_disk: 3367921253,
            is_loaded: true,
            loaded_at: 0,
            last_used: 1787480462,
          },
        ],
      };
      mockApiFetch.mockResolvedValueOnce(live);

      await useEliteStore.getState().fetchVRAM();

      expect(mockApiFetch).toHaveBeenCalledWith('/elite/models');

      const state = useEliteStore.getState();
      const vram = state.vram as VRAMStatus;
      expect(vram.total_vram_mb).toBe(16384);
      expect(vram.used_vram_mb).toBe(3520);
      expect(vram.free_vram_mb).toBe(8768);
      expect(vram.models).toHaveLength(2);
      expect(vram.models[0].name).toBe('nomic-embed-text:latest');
      expect(state.vramLoading).toBe(false);
      expect(state.lastError).toBeNull();
    });

    it('treats {enabled:false} as "no pool", not as an empty pool', async () => {
      // The backend answers 200 with this body when no GPU was detected.
      // Storing it as a VRAMStatus would render a 0 MB / 0 MB bar and claim
      // "No models loaded", which reads as a healthy idle machine.
      mockApiFetch.mockResolvedValueOnce({ enabled: false, message: 'Elite mode is not enabled' });

      await useEliteStore.getState().fetchVRAM();

      const state = useEliteStore.getState();
      expect(state.vram).toBeNull();
      expect(state.lastError).toMatch(/not enabled/i);
    });

    it('should set vramLoading to true during fetch', async () => {
      let capturedLoading = false;
      mockApiFetch.mockImplementationOnce(() => {
        capturedLoading = useEliteStore.getState().vramLoading;
        return Promise.resolve({ total_vram_mb: 0, used_vram_mb: 0, free_vram_mb: 0, models: [] });
      });

      await useEliteStore.getState().fetchVRAM();

      expect(capturedLoading).toBe(true);
    });

    it('should handle fetchVRAM failure gracefully', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Connection refused'));

      await useEliteStore.getState().fetchVRAM();

      expect(useEliteStore.getState().vram).toBeNull();
      expect(useEliteStore.getState().vramLoading).toBe(false);
      // "Gracefully" must not mean "silently" — a refused backend has to be
      // legible in the UI, which is what lastError is for.
      expect(useEliteStore.getState().lastError).toBe('Connection refused');
    });
  });

  // --------------------------------------------------------------------------
  // lastError — mutations must not fail silently
  //
  // Every mutating action was a bare `await apiFetch(...)`. A rejection inside
  // an onClick handler produced an unhandled rejection and no visible change
  // at all, which matters more here than elsewhere: the backend's async job
  // endpoints answer 202 and then fail milliseconds later.
  // --------------------------------------------------------------------------

  describe('error surfacing', () => {
    const failing: [string, () => Promise<void>][] = [
      ['startTraining', () => useEliteStore.getState().startTraining()],
      ['startSimPO', () => useEliteStore.getState().startSimPO()],
      ['startGRPO', () => useEliteStore.getState().startGRPO()],
      ['startSAPO', () => useEliteStore.getState().startSAPO()],
      ['cancelTraining', () => useEliteStore.getState().cancelTraining()],
      ['buildDataset', () => useEliteStore.getState().buildDataset()],
      ['loadModel', () => useEliteStore.getState().loadModel('gemma4:12b')],
      ['evictModel', () => useEliteStore.getState().evictModel('gemma4:12b')],
      ['switchMode', () => useEliteStore.getState().switchMode('train')],
    ];

    for (const [name, run] of failing) {
      it(`${name} records the failure instead of swallowing it`, async () => {
        mockApiFetch.mockRejectedValueOnce(new Error('Evaluator is not available'));

        await expect(run()).resolves.toBeUndefined();

        expect(useEliteStore.getState().lastError).toBe('Evaluator is not available');
      });
    }

    it('switchMode does not claim the new mode when the backend refuses', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('pool busy'));

      useEliteStore.setState({ systemMode: 'chat' });
      await useEliteStore.getState().switchMode('train');

      expect(useEliteStore.getState().systemMode).toBe('chat');
    });

    it('a successful refresh does not erase a failed write', async () => {
      // The panels all do `await mutate(); refresh();`. Found by driving the
      // real UI: Load against a pool that rejects the model 500s, the error is
      // recorded, and the follow-up fetchVRAM succeeds milliseconds later. If
      // a successful read clears lastError, the banner never renders and the
      // button silently does nothing — the precise failure the banner exists
      // to remove.
      mockApiFetch.mockRejectedValueOnce(new Error('An internal error occurred.'));
      await useEliteStore.getState().loadModel('gemma4:e4b');
      expect(useEliteStore.getState().lastError).toBe('An internal error occurred.');

      mockApiFetch.mockResolvedValueOnce({
        total_vram_mb: 16384,
        used_vram_mb: 0,
        free_vram_mb: 12288,
        models: [],
      });
      await useEliteStore.getState().fetchVRAM();

      expect(useEliteStore.getState().vram?.total_vram_mb).toBe(16384);
      expect(useEliteStore.getState().lastError).toBe('An internal error occurred.');
    });

    it('a new mutation clears the previous failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('first'));
      await useEliteStore.getState().loadModel('a');
      expect(useEliteStore.getState().lastError).toBe('first');

      mockApiFetch.mockResolvedValueOnce({});
      await useEliteStore.getState().loadModel('b');

      expect(useEliteStore.getState().lastError).toBeNull();
    });

    it('clearError dismisses the banner', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('boom'));
      await useEliteStore.getState().buildDataset();
      expect(useEliteStore.getState().lastError).toBe('boom');

      useEliteStore.getState().clearError();

      expect(useEliteStore.getState().lastError).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // setTrainingMode
  // --------------------------------------------------------------------------

  describe('setTrainingMode', () => {
    it('should set training mode to sft', () => {
      useEliteStore.getState().setTrainingMode('sft');
      expect(useEliteStore.getState().trainingMode).toBe('sft');
    });

    it('should set training mode to simpo', () => {
      useEliteStore.getState().setTrainingMode('simpo');
      expect(useEliteStore.getState().trainingMode).toBe('simpo');
    });

    it('should set training mode to grpo', () => {
      useEliteStore.getState().setTrainingMode('grpo');
      expect(useEliteStore.getState().trainingMode).toBe('grpo');
    });

    it('should set training mode to sapo', () => {
      useEliteStore.getState().setTrainingMode('sapo');
      expect(useEliteStore.getState().trainingMode).toBe('sapo');
    });
  });

  // --------------------------------------------------------------------------
  // Each advertised mode posts to its OWN route
  //
  // FINISH.md P3-128. There was no /elite/training/sapo, so selecting SAPO sent
  // { loss_type: 'sapo' } to /elite/training/grpo — and the GRPO handler
  // reassigned the field the moment it finished decoding it. SAPO was
  // advertised, selectable, and never once ran.
  // --------------------------------------------------------------------------

  describe('training mode routes', () => {
    const routes: [string, () => Promise<void>][] = [
      ['/elite/training/start', () => useEliteStore.getState().startTraining()],
      ['/elite/training/simpo', () => useEliteStore.getState().startSimPO()],
      ['/elite/training/grpo', () => useEliteStore.getState().startGRPO()],
      ['/elite/training/sapo', () => useEliteStore.getState().startSAPO()],
    ];

    for (const [path, run] of routes) {
      it(`posts to ${path}`, async () => {
        mockApiFetch.mockResolvedValueOnce({});

        await run();

        expect(mockApiFetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST' }));
      });
    }
  });

  // --------------------------------------------------------------------------
  // fetchTrainingStatus
  // --------------------------------------------------------------------------

  describe('fetchTrainingStatus', () => {
    it('should populate trainingJob from API', async () => {
      const mockJob: TrainingJob = {
        id: 'job-1',
        status: 'running',
        config: {
          base_model: 'llama-3.3-70b',
          output_model: 'rigrun-70b-v1',
          loss_type: 'sft',
          lora_r: 16,
          lora_alpha: 32,
          use_dora: false,
          load_in_4bit: true,
          use_fp8: false,
          epochs: 3,
          batch_size: 4,
          learning_rate: 2e-4,
          max_seq_length: 4096,
          quantize: 'q4_k_m',
        },
        progress: 0.45,
        loss: 1.23,
        dataset_size: 5000,
        started_at: '2026-01-01T00:00:00Z',
        completed_at: '',
        error: '',
      };
      mockApiFetch.mockResolvedValueOnce(mockJob);

      await useEliteStore.getState().fetchTrainingStatus();

      expect(useEliteStore.getState().trainingJob).toEqual(mockJob);
      expect(useEliteStore.getState().trainingLoading).toBe(false);
    });

    it('stores the idle reply as no job at all', async () => {
      // Verbatim from the live backend with nothing running. It is a truthy
      // object with no id, and storing it as the current job made the panel
      // render its has-a-job branch for a job that does not exist: blank id,
      // "Dataset: undefined entries", and a Cancel button for nothing.
      mockApiFetch.mockResolvedValueOnce({ status: 'idle', message: 'No active training job' });

      await useEliteStore.getState().fetchTrainingStatus();

      expect(useEliteStore.getState().trainingJob).toBeNull();
      expect(useEliteStore.getState().trainingLoading).toBe(false);
    });

    it('stores a real job, including a failed one', async () => {
      // Also verbatim: the trainer reports failures through this endpoint's
      // history, and the panel must render the error rather than hide it.
      const failed = {
        id: 'job-1787480556',
        status: 'failed',
        progress: 0.1,
        loss: 0,
        dataset_size: 0,
        error: 'build dataset: list trainable feedback: list trainable: context canceled',
      };
      mockApiFetch.mockResolvedValueOnce(failed);

      await useEliteStore.getState().fetchTrainingStatus();

      const job = useEliteStore.getState().trainingJob;
      expect(job?.id).toBe('job-1787480556');
      expect(job?.status).toBe('failed');
      expect(job?.error).toContain('context canceled');
    });

    it('should handle fetchTrainingStatus failure gracefully', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Not found'));

      await useEliteStore.getState().fetchTrainingStatus();

      expect(useEliteStore.getState().trainingJob).toBeNull();
      expect(useEliteStore.getState().trainingLoading).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // fetchTrainingHistory
  // --------------------------------------------------------------------------

  describe('fetchTrainingHistory', () => {
    it('should populate trainingHistory from API', async () => {
      const mockJobs = [
        { id: 'job-old', status: 'complete' },
        { id: 'job-older', status: 'complete' },
      ];
      mockApiFetch.mockResolvedValueOnce({ jobs: mockJobs });

      await useEliteStore.getState().fetchTrainingHistory();

      expect(useEliteStore.getState().trainingHistory).toEqual(mockJobs);
    });

    it('should default to empty array when jobs is missing', async () => {
      mockApiFetch.mockResolvedValueOnce({});

      await useEliteStore.getState().fetchTrainingHistory();

      expect(useEliteStore.getState().trainingHistory).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // fetchTrainingModes
  // --------------------------------------------------------------------------

  describe('fetchTrainingModes', () => {
    it('should populate trainingModes from API', async () => {
      const mockModes = [
        { id: 'sft', name: 'Supervised Fine-Tuning', description: 'Standard SFT', dataset: 'conversations' },
        { id: 'simpo', name: 'SimPO', description: 'Simple PO', dataset: 'preferences' },
      ];
      mockApiFetch.mockResolvedValueOnce({ modes: mockModes });

      await useEliteStore.getState().fetchTrainingModes();

      expect(useEliteStore.getState().trainingModes).toEqual(mockModes);
    });
  });

  // --------------------------------------------------------------------------
  // switchMode
  // --------------------------------------------------------------------------

  describe('switchMode', () => {
    it('should switch systemMode to train', async () => {
      mockApiFetch.mockResolvedValueOnce({});

      await useEliteStore.getState().switchMode('train');

      expect(useEliteStore.getState().systemMode).toBe('train');
    });

    it('should switch systemMode back to chat', async () => {
      useEliteStore.setState({ systemMode: 'train' });
      mockApiFetch.mockResolvedValueOnce({});

      await useEliteStore.getState().switchMode('chat');

      expect(useEliteStore.getState().systemMode).toBe('chat');
    });
  });

  // --------------------------------------------------------------------------
  // fetchDatasetStatus
  // --------------------------------------------------------------------------

  describe('fetchDatasetStatus', () => {
    it('should populate datasetStatus from API', async () => {
      const mockDataset = { status: 'ready', total_entries: 5000, categories: { qa: 3000, instructions: 2000 } };
      mockApiFetch.mockResolvedValueOnce(mockDataset);

      await useEliteStore.getState().fetchDatasetStatus();

      expect(useEliteStore.getState().datasetStatus).toEqual(mockDataset);
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      // Populate
      useEliteStore.setState({
        activeTab: 'training',
        trainingMode: 'grpo',
        systemMode: 'train',
        vramLoading: true,
        trainingHistory: [{ id: 'j1' } as TrainingJob],
      });

      useEliteStore.getState().reset();

      const state = useEliteStore.getState();
      expect(state.activeTab).toBe('models');
      expect(state.trainingMode).toBe('sft');
      expect(state.systemMode).toBeNull();
      expect(state.vramLoading).toBe(false);
      expect(state.trainingHistory).toEqual([]);
      expect(state.vram).toBeNull();
      expect(state.trainingJob).toBeNull();
      expect(state.datasetStatus).toBeNull();
    });
  });
});
