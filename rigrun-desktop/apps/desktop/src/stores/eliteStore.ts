// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch } from '@/lib/api';

// =============================================================================
// Types
// =============================================================================

// These mirror what GET /api/v1/elite/models actually returns, which is not
// what this file used to claim.
//
// The store previously called GET /elite/vram and typed the reply as
// { total_mb, used_mb, available_mb, models[] }. That endpoint returns
// { total_vram_mb, used_vram_mb, free_vram_mb, reserved_vram_mb, model_count }
// — every key different, and no models array at all. So the panel rendered
// "NaN / NaN MB", a NaN-width bar, and "No models loaded" while the backend
// was reporting two models resident in VRAM. The unit test passed throughout
// because it asserted against a mock of the invented shape.
//
// /elite/models is the endpoint that carries both the totals and the slots,
// so it is the one used now.

export interface ModelSlot {
  name: string;
  role: string;
  /** Bytes, not MB — the backend reports raw model size. */
  size_vram: number;
  size_disk?: number;
  is_loaded?: boolean;
  /** Unix seconds; 0 when the pool did not record a load time. */
  loaded_at?: number;
  last_used?: number;
}

export interface VRAMStatus {
  total_vram_mb: number;
  used_vram_mb: number;
  free_vram_mb: number;
  reserved_vram_mb?: number;
  models: ModelSlot[];
  primary_model?: string;
}

export type TrainingMode = 'sft' | 'simpo' | 'grpo' | 'sapo';

export interface TrainingConfig {
  base_model: string;
  output_model: string;
  loss_type: TrainingMode;
  lora_r: number;
  lora_alpha: number;
  use_dora: boolean;
  load_in_4bit: boolean;
  use_fp8: boolean;
  epochs: number;
  batch_size: number;
  learning_rate: number;
  max_seq_length: number;
  quantize: string;
  num_generations?: number;
  save_steps?: number;
}

export interface TrainingJob {
  id: string;
  status: string;
  config: TrainingConfig;
  progress: number;
  loss: number;
  dataset_size: number;
  started_at: string;
  completed_at: string;
  error: string;
}

export interface TrainingModeInfo {
  id: TrainingMode;
  name: string;
  description: string;
  dataset: string;
}

export type SystemMode = 'chat' | 'train';

export interface DatasetStatus {
  status?: string;
  total_entries?: number;
  categories?: Record<string, number>;
}

// =============================================================================
// Store
// =============================================================================

// The 'evaluation' tab is gone, along with the /elite/eval/* calls that fed it.
//
// Not because the endpoints were missing — they exist and are implemented. The
// evaluator is constructed only when a test-prompts.json is found next to the
// server binary, which no build ships, so /elite/eval/results answers
// {"enabled": false} and /elite/eval/run answers 400 on every install. Staging
// the prompts file does make the evaluator initialise (verified: "Evaluator
// initialized (358 prompts)", results then 200 with an empty set) — and the run
// STILL produces nothing, permanently, because the handler launches it as
// `go func() { evaluator.RunEvaluation(r.Context(), …) }()`. The request
// context is cancelled the instant the 202 is written, RunEvaluation checks
// ctx.Err() at the top of its loop, and it returns before the first prompt.
// Observed live: "152/358 prompts applicable", then running:false with zero
// results milliseconds later.
//
// A Run button that returns 202 and can never yield a result is the exact
// thing FINISH.md exists to stop shipping, so the panel goes rather than being
// wired. See the report for the one-line Go fix (r.Context() →
// context.WithoutCancel / context.Background) that would bring it back.
//
// The 'ab' tab is gone too, along with /elite/ab/* — FINISH.md P3-127, and the
// same judgement for a worse reason. A/B testing never split any traffic:
// ABManager.SelectModel (which picks A or B) and RecordFeedback (which scores
// the answer) had ZERO callers anywhere in the repo, so both counters stayed at
// zero forever. Promote() then compared two zero win rates, fell to its else
// branch and returned Model A every single time, regardless of the models, and
// promoted it nowhere: no default model changed, nothing was persisted, and the
// history died with the process.
//
// This panel was the part that made it look real. It rendered
// `(win_rate ?? 0) * 100` as "Win Rate: 0.0%" when the honest answer was "no
// data", and coloured the winner with `>=` — so Model A was painted green as
// the winner at zero requests. A feature that reports a winner it cannot have
// measured is worse than an absent one.

interface EliteStore {
  // Tab state
  activeTab: 'models' | 'training';

  // Models
  vram: VRAMStatus | null;
  vramLoading: boolean;

  // Training
  trainingJob: TrainingJob | null;
  trainingHistory: TrainingJob[];
  datasetStatus: DatasetStatus | null;
  trainingLoading: boolean;
  trainingMode: TrainingMode;
  trainingModes: TrainingModeInfo[];

  // System mode
  /**
   * FINISH.md P3-130(4). `null` until the backend has been ASKED.
   *
   * It used to initialise to 'chat' and change only after a successful
   * switch, which made the panel's sentence a claim about a machine
   * nobody had questioned: reload the window with the backend in train
   * mode and it still read 'Serving models -- ready for chat'.
   */
  systemMode: SystemMode | null;

  /**
   * Last failure from a mutating Elite action, for display.
   *
   * Every mutation here used to be a bare `await apiFetch(...)` with no catch
   * and no state, so a rejected request surfaced as absolutely nothing: the
   * user pressed Start Training, the promise rejected inside an onClick, and
   * the panel sat unchanged. Silent is the one thing these controls must not
   * be, because the backend's async jobs fail instantly and invisibly.
   */
  lastError: string | null;

  // Actions
  setActiveTab: (tab: EliteStore['activeTab']) => void;
  fetchVRAM: () => Promise<void>;
  loadModel: (model: string) => Promise<void>;
  evictModel: (model: string) => Promise<void>;
  fetchTrainingStatus: () => Promise<void>;
  fetchTrainingHistory: () => Promise<void>;
  startTraining: (config?: Partial<TrainingConfig>) => Promise<void>;
  startSimPO: (config?: Partial<TrainingConfig>) => Promise<void>;
  startGRPO: (config?: Partial<TrainingConfig>) => Promise<void>;
  startSAPO: (config?: Partial<TrainingConfig>) => Promise<void>;
  cancelTraining: () => Promise<void>;
  buildDataset: () => Promise<void>;
  fetchDatasetStatus: () => Promise<void>;
  setTrainingMode: (mode: TrainingMode) => void;
  fetchTrainingModes: () => Promise<void>;
  switchMode: (mode: SystemMode) => Promise<void>;
  /** P3-130(4). Reads `GET /elite/mode`; leaves `systemMode` null on failure. */
  fetchSystemMode: () => Promise<void>;
  clearError: () => void;
  reset: () => void;
}

/**
 * The mode the backend reports, or `null` for every other answer.
 *
 * FINISH.md P3-130(4) and P0-294. Three inputs collapse to null and they are
 * different facts, which is exactly why none of them may become 'chat':
 * `available:false` (this build has no mode machinery), a mode string this
 * client does not know, and a body that is not an object at all.
 */
function readSystemMode(v: unknown): SystemMode | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { available?: unknown; mode?: unknown };
  if (o.available !== true) return null;
  return o.mode === 'chat' || o.mode === 'train' ? o.mode : null;
}

/** Message from an unknown thrown value, without leaking "[object Object]". */
function errText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const s = typeof e === 'string' ? e : '';
  return s || 'Request failed';
}

const initialState = {
  activeTab: 'models' as const,
  vram: null,
  vramLoading: false,
  trainingJob: null,
  trainingHistory: [] as TrainingJob[],
  datasetStatus: null,
  trainingLoading: false,
  trainingMode: 'sft' as TrainingMode,
  trainingModes: [] as TrainingModeInfo[],
  systemMode: null as SystemMode | null,
  lastError: null,
};

export const useEliteStore = create<EliteStore>((set) => ({
  ...initialState,

  setActiveTab: (tab) => set({ activeTab: tab }),

  // --- Models ---
  fetchVRAM: async () => {
    set({ vramLoading: true });
    try {
      // /elite/models, not /elite/vram — see the note on VRAMStatus. When the
      // pool is off the backend answers 200 {"enabled": false} rather than an
      // error, so an absent `models` array is the disabled signal and must not
      // be mistaken for "connected, nothing loaded".
      const data = await apiFetch<VRAMStatus & { enabled?: boolean }>('/elite/models');
      if (data && data.enabled === false) {
        set({
          vram: null,
          vramLoading: false,
          lastError: 'Elite mode is not enabled on this backend (no GPU detected).',
        });
        return;
      }
      // Deliberately does NOT clear lastError on success.
      //
      // Found by driving it: pressing Load with a model the pool rejects gave
      // a 500, loadModel recorded it — and the handler's follow-up fetchVRAM()
      // succeeded a few milliseconds later and wiped the message before it
      // could be read. The button appeared to do nothing, which is the exact
      // behaviour the banner was added to remove. Reads report their own
      // failures and otherwise leave the banner alone; mutations clear it when
      // they start, and the banner has a dismiss button.
      set({ vram: { ...data, models: data.models ?? [] }, vramLoading: false });
    } catch (e) {
      set({ vramLoading: false, lastError: errText(e) });
    }
  },

  loadModel: async (model) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/models/load', {
        method: 'POST',
        body: JSON.stringify({ model }),
      });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  evictModel: async (model) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/models/evict', {
        method: 'POST',
        body: JSON.stringify({ model }),
      });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  // --- Training ---
  fetchTrainingStatus: async () => {
    set({ trainingLoading: true });
    try {
      // With no job running the backend replies 200
      // {"status":"idle","message":"No active training job"} — a truthy object
      // with no id. Storing it as-is made the panel render its "there is a
      // job" branch for a job that does not exist: a blank id, a status dot,
      // "Dataset: undefined entries", and a Cancel button for nothing. An
      // idle reply is the absence of a job, so it is stored as null.
      const data = await apiFetch<TrainingJob & { enabled?: boolean }>('/elite/training/status');
      const isJob = Boolean(data?.id) && data.status !== 'idle';
      set({ trainingJob: isJob ? data : null, trainingLoading: false });
    } catch {
      set({ trainingLoading: false });
    }
  },

  fetchTrainingHistory: async () => {
    try {
      const data = await apiFetch<{ jobs: TrainingJob[] }>('/elite/training/history');
      set({ trainingHistory: data.jobs ?? [] });
    } catch { /* ignore */ }
  },

  startTraining: async (config) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/training/start', {
        method: 'POST',
        body: config ? JSON.stringify(config) : undefined,
      });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  startSimPO: async (config) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/training/simpo', {
        method: 'POST',
        body: config ? JSON.stringify(config) : undefined,
      });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  startGRPO: async (config) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/training/grpo', {
        method: 'POST',
        body: config ? JSON.stringify(config) : undefined,
      });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  // SAPO has its own route now. It used to be posted to /elite/training/grpo
  // as {loss_type: 'sapo'}, and the GRPO handler overwrote that field
  // immediately after decoding it — so selecting SAPO in the panel ran GRPO,
  // returned 202, and said nothing.
  startSAPO: async (config) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/training/sapo', {
        method: 'POST',
        body: config ? JSON.stringify(config) : undefined,
      });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  cancelTraining: async () => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/training/cancel', { method: 'POST' });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  buildDataset: async () => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/dataset/build', { method: 'POST' });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  setTrainingMode: (mode) => set({ trainingMode: mode }),

  fetchTrainingModes: async () => {
    try {
      const data = await apiFetch<{ modes: TrainingModeInfo[] }>('/elite/training/modes');
      set({ trainingModes: data.modes ?? [] });
    } catch { /* ignore */ }
  },

  fetchSystemMode: async () => {
    try {
      // P0-294: `unknown` and narrowed, not `apiFetch<T>` and trusted. A
      // backend with no orchestrator answers `available:false`, and that is NOT
      // 'chat' -- leaving it null keeps the panel honest instead of inventing
      // the more comfortable of the two states.
      set({ systemMode: readSystemMode(await apiFetch('/elite/mode')) });
    } catch {
      // A failed read is not a mode. The panel says it does not know.
      set({ systemMode: null });
    }
  },

  switchMode: async (mode) => {
    set({ lastError: null });
    try {
      await apiFetch('/elite/mode/switch', {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      // Only claim the new mode once the backend accepted it. Setting it
      // unconditionally meant a rejected switch still flipped the toggle, so
      // the panel reported "Training mode — models unloaded" while the pool
      // was still serving chat.
      set({ systemMode: mode, lastError: null });
    } catch (e) {
      set({ lastError: errText(e) });
    }
  },

  fetchDatasetStatus: async () => {
    try {
      const data = await apiFetch<DatasetStatus>('/elite/dataset/status');
      set({ datasetStatus: data });
    } catch { /* ignore */ }
  },

  clearError: () => set({ lastError: null }),

  reset: () => set(initialState),
}));

registerStoreReset('elite', () => useEliteStore.getState().reset());
