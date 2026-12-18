// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch, apiFetchRaw, API_BASE, getFileApiBase } from '@/lib/api';
import { useToastStore } from './toastStore';
import i18n from '@/lib/i18n';

// ---------------------------------------------------------------------------
// modelStore
//
// Manages local Ollama models and OpenRouter cloud models for the model
// selector and settings UI.  Handles model discovery, pull/delete lifecycle,
// GPU status monitoring, and cloud model favourites persistence.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LocalModel {
  name: string;
  size: number;           // bytes
  size_human: string;     // "8.4 GB"
  digest: string;
  modified_at: string;
  family?: string;
  parameter_size?: string;
  quantization?: string;
  tier?: string;          // "best" | "balanced" | "fast" | "oversized" | ""
  vram_estimate_mb?: number;
  fits_vram?: boolean;    // false when the model exceeds the detected GPU VRAM
  // P3-1835. The server's own three-state flags, published beside the numbers
  // they qualify (go-server localModelInfo): "so a client can render a
  // placeholder instead of a fabricated 0 B / 6 GB / fits:true". Optional
  // because a backend older than the flags omits them entirely.
  size_known?: boolean;
  vram_estimate_known?: boolean;
  /**
   * FINISH.md P0-2680. Can this model read an image, ANSWERED BY THE SERVER
   * from `llm.VisionSupport` -- the same function call as the gate that
   * accepts or refuses the image.
   *
   * Three states, and the third is not the second:
   *
   *   true      the one table says it can
   *   false     the one table says it cannot. A CLAIM, and the only state
   *             that earns the composer's warning.
   *   null      nobody has catalogued this model. NOT a synonym for false.
   *
   * `undefined` means a backend older than the field, which lands on the same
   * 'unknown' as null and for the same reason: an absence of knowledge is not
   * a verdict.
   */
  vision?: boolean | null;
}

export interface GPUInfo {
  name: string;
  vram_gb: number | null;
  vram_known?: boolean;
  vram_source?: string;
  driver?: string;
  is_available: boolean;
  type: string;           // "nvidia" | "amd" | "apple" | "cpu"
}

export interface ModelRecommendation {
  model_name: string;
  description: string;
  quality: string;        // "best" | "balanced" | "fast"
  vram_needed_mb: number;
}

export interface CloudModel {
  id: string;            // "anthropic/claude-3.5-sonnet"
  name: string;          // "Claude 3.5 Sonnet"
  context_length: number;
  pricing: {
    prompt: string;      // per-token price string
    completion: string;
  };
  top_provider?: {
    max_completion_tokens: number;
  };
}

export interface PullProgress {
  modelName: string;
  status: string;
  completed: number;
  total: number;
  percent: number;
}

/** Option format consumed by the model selector dropdown. */
export interface DynamicModelOption {
  id: string;              // "local/gemma4:26b" or "cloud/anthropic/claude-3.5-sonnet"
  provider: 'local' | 'cloud';
  label: string;           // local: the model id verbatim (P3-135); cloud: "Claude 3.5 Sonnet"
  sublabel?: string;       // tier badge "best" or provider "Anthropic"
  description: string;     // "14B params · 10GB VRAM" or "$3.00/$15.00 per 1M tokens"
  backendId: string;       // What to send to backend
  contextLength?: number;
  free?: boolean;
  visionCapable?: boolean; // Whether the model supports image/vision input
  quantization?: string;   // e.g. "Q4_K_M", "Q5_K_S" — from local model metadata
}

// ---------------------------------------------------------------------------
// Vision capability detection
// ---------------------------------------------------------------------------

/** Cloud model IDs known to support vision input. */
const VISION_CLOUD_MODEL_PATTERNS = [
  'claude-3-5-sonnet',
  'claude-3-opus',
  'gpt-4o',
  'gpt-4-turbo',
  'gemini-1.5-pro',
  'gemini-1.5-flash',
  'gemini-2',
] as const;

/**
 * FINISH.md P0-2680. `VISION_LOCAL_PREFIXES` USED TO BE HERE, AND IT WAS THE
 * FIFTH VISION TABLE.
 *
 * It held `[llava, bakllava, llama3.2-vision, moondream, minicpm-v]` --
 * byte-for-byte the contents of go-server's `llm.visionModelPrefixes` from
 * BEFORE P0-280 unified the other four onto one function. P0-280 counted four
 * and there were five, so with gemma4:e4b, :12b and :26b installed this file
 * answered `false` for all three, including the two that were MEASURED reading
 * a freshly minted nonce out of a PNG through this product's own
 * /v1/chat/completions.
 *
 * It is not replaced with a corrected list. A corrected list is the sixth
 * copy, and the row's own warning is that the next wave finds it again.
 * `GET /v1/models/local` now carries `vision` per model, computed by the one
 * table, so the badge beside a model and the gate that accepts its images are
 * the same function call.
 *
 * The CLOUD list below is deliberately left alone and is NOT covered by this:
 * cloud options come from OpenRouter's catalogue rather than from the local
 * engine, and there is no per-model answer on that payload today. Naming what
 * a fix does not cover, beside the fix -- P3-2750's rule.
 */

function isVisionCapableCloud(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return VISION_CLOUD_MODEL_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * The server's answer, mapped onto the option field.
 *
 * FINISH.md P0-2680. The predicate this replaces returned a BOOLEAN FOR EVERY
 * INPUT, so `visionCapable` was never `undefined`, so the `'unknown'` that
 * P0-355/P0-431 built could not occur for an installed model -- a three-state
 * contract fed by a two-state producer ([[P3-1835]]). `null` and a missing
 * field both become `undefined` here, which is the one input
 * `visionCapabilityOf` turns into 'unknown'.
 */
function localVisionCapability(model: LocalModel): boolean | undefined {
  return typeof model.vision === 'boolean' ? model.vision : undefined;
}

// Embedding models (nomic-embed-text, mxbai-embed, *-bert, etc.) are installed
// locally to power semantic memory — they are NOT chat models and must never
// appear as a selectable option in the chat model picker (picking one would
// produce a broken/garbage completion).
export function isEmbeddingModel(model: { name: string; family?: string }): boolean {
  const name = model.name.toLowerCase();
  const family = (model.family ?? '').toLowerCase();
  return (
    name.includes('embed') ||
    name.includes('rerank') ||
    family.includes('bert')
  );
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

interface ModelStore {
  // Local models
  localModels: LocalModel[];
  /** True once an installed-models list has been received at least once. */
  localModelsLoaded: boolean;
  loadingLocal: boolean;
  localError: string | null;
  gpuInfo: GPUInfo | null;
  recommendation: ModelRecommendation | null;
  /**
   * WHY there is no recommendation. FINISH.md P0-173.
   *
   * P3-240 made the server answer `recommendation: null` on a machine whose
   * VRAM nobody measured, which is right — a recommendation whose input is
   * unknown is not a weaker recommendation, it is not a recommendation. But the
   * models tab renders that block behind `{recommendation && ...}`, so the card
   * simply stopped appearing, and a user whose hardware probe lost its startup
   * race got an empty panel with no path forward. Silence is not an
   * explanation.
   *
   * The server has always sent `recommendation_known` beside it and this store
   * dropped it. Three values, and the third is not the second:
   *
   *	true   measured, and here is the model
   *	false  measured, and the answer is that nothing can be recommended
   *	null   nobody has asked yet, or the ask failed — not a finding about
   *	       this machine, and it must not be rendered as one
   */
  recommendationKnown: boolean | null;
  /**
   * Whether the machine's VRAM was measured at all, straight from the server's
   * `gpu.vram_known`. Separate from the flag above because "no GPU was found"
   * and "a GPU was found and none of the catalog fits" are different sentences
   * to put in front of a person.
   */
  vramKnown: boolean | null;
  localModelStatus: {
    ollamaHealthy: boolean;
    runningModels: Array<{ name: string; size: number; size_vram: number }>;
  };

  // Cloud models
  cloudModels: CloudModel[];
  cloudModelsLoaded: boolean;
  loadingCloud: boolean;
  cloudError: string | null;
  cloudConfigured: boolean;
  favoritedCloudModels: string[]; // Persisted to localStorage

  // Pull state
  pullProgress: Record<string, PullProgress>; // keyed by model name

  // The backend's actual served default model (from GET /v1/models).
  servedModel: string | null;

  // Actions
  fetchLocalModels: () => Promise<void>;
  fetchServedModel: () => Promise<void>;
  fetchCloudModels: () => Promise<void>;
  fetchGPUStatus: () => Promise<void>;
  fetchRecommendation: () => Promise<void>;
  pullModel: (name: string) => void;     // Starts SSE-based download
  cancelPull: (name: string) => void;
  deleteModel: (name: string) => Promise<void>;
  toggleFavorite: (modelId: string) => void;

  // Computed
  getModelOptions: () => DynamicModelOption[];

  // Reset
  reset: () => void;
}

// ---------------------------------------------------------------------------
// Format helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  return `${bytes} B`;
}

/**
 * The label a local model is offered under: its own id, verbatim.
 *
 * FINISH.md P3-135. This used to re-spell the id -- split the base on
 * `[-_.]`, capitalise each piece, rejoin on spaces, then append the tag
 * upper-cased. Three measured outputs:
 *
 *   qwen2.5-coder:14b          -> "Qwen2 5 Coder 14B"
 *   llama3.1:8b-instruct-q4_K_M -> "Llama3 1 8B-INSTRUCT-Q4_K_M"
 *   gemma4:e4b                  -> "Gemma4 E4B"
 *
 * The first two destroy a VERSION NUMBER -- `2.5` and `3.1` are not word
 * separators, and a model called "Qwen2 5 Coder" is not a model anyone can
 * find. Its own doc comment claimed `"gemma4:26b" -> "Gemma 4 2.5 Coder 14B"`,
 * an output it cannot produce from that input by any reading.
 *
 * WHY VERBATIM RATHER THAN A BETTER FORMATTER. The defect on screen was not
 * ugliness, it was DISAGREEMENT: Settings > Models lists these ids raw and
 * correct, the streaming pill and the footer show the raw id, and only the
 * picker showed the re-spelled one -- so the name changed mid-turn, from
 * "Gemma4 E4B" before the stream to `gemma4:e4b` during it. A model id is an
 * identifier the user types into `ollama pull` and greps the logs for; any
 * transform re-opens the same gap the moment a new naming convention arrives.
 * One name per model, and it is the model's own.
 *
 * Kept as a named function rather than inlined so the rule has somewhere to be
 * asserted, and so a future "prettier label" lands here with the test attached.
 */
function formatModelLabel(name: string): string {
  return name;
}

function formatPrice(prompt: string, completion: string): string {
  const p = parseFloat(prompt) * 1e6;
  const c = parseFloat(completion) * 1e6;
  return `$${p.toFixed(2)}/$${c.toFixed(2)} per 1M tokens`;
}

// ---------------------------------------------------------------------------
// Favorites persistence
// ---------------------------------------------------------------------------

const FAVORITES_STORAGE_KEY = 'rigrun:model:favoritedCloudModels';

function loadFavorites(): string[] {
  if (typeof window === 'undefined') return [];
  // FIX(T-36): Migrate from old unencrypted key to rigrun:-prefixed key so
  // resetAllStores() purges it on logout.
  const legacyKey = 'rigrun_favorited_cloud_models';
  const legacy = localStorage.getItem(legacyKey);
  if (legacy) {
    localStorage.setItem(FAVORITES_STORAGE_KEY, legacy);
    localStorage.removeItem(legacyKey);
  }
  const stored = localStorage.getItem(FAVORITES_STORAGE_KEY);
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored);
    // FIX: Validate that every element is a string. Corrupted localStorage
    // data could contain non-string values that crash .includes() comparisons.
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function saveFavorites(ids: string[]): void {
  // FIX: SSR guard -- localStorage is unavailable during server-side rendering
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // localStorage unavailable — ignore
  }
}

// ---------------------------------------------------------------------------
// Module-level AbortController map for pull operations
// ---------------------------------------------------------------------------

const pullControllers = new Map<string, AbortController>();

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const initialState = {
  localModels: [] as LocalModel[],
  localModelsLoaded: false,
  // The model the backend actually serves for "auto"/"local" (GET /v1/models,
  // which reports RIGRUN_DEFAULT_MODEL). The Auto pill resolves to THIS, not
  // the catalog's 'best'-tiered model — those disagree whenever the served
  // default isn't the biggest installed model (e.g. a 16GB card serving
  // gemma4:12b while gemma4:26b sits in the catalog tagged 'best').
  servedModel: null as string | null,
  loadingLocal: false,
  localError: null,
  gpuInfo: null as GPUInfo | null,
  recommendation: null as ModelRecommendation | null,
  // null, not false: nothing has been asked yet. Starting at false would make
  // "we have not looked" render as "we looked and there is nothing", which is
  // the confident wrong answer P0-173 exists to stop.
  recommendationKnown: null as boolean | null,
  vramKnown: null as boolean | null,
  localModelStatus: {
    ollamaHealthy: false,
    runningModels: [] as Array<{ name: string; size: number; size_vram: number }>,
  },
  cloudModels: [] as CloudModel[],
  cloudModelsLoaded: false,
  loadingCloud: false,
  cloudError: null,
  cloudConfigured: false,
  favoritedCloudModels: loadFavorites(),
  pullProgress: {} as Record<string, PullProgress>,
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Whether a manually chosen model can still be used. A list that has not
 * loaded yet cannot say otherwise, so the choice is kept until it has.
 */
export function isChosenModelAvailable(modelId: string): boolean {
  const base = modelId
    .replace(/-think-(quick|standard|deep)$/, '')
    .replace(/-extended$/, '');
  const state = useModelStore.getState();
  if (base.startsWith('local/')) {
    if (!state.localModelsLoaded) return true;
    const name = base.slice('local/'.length);
    return state.localModels.some((m) => m.name === name);
  }
  if (base.startsWith('cloud/')) {
    if (!state.cloudModelsLoaded) return true;
    return state.getModelOptions().some((o) => o.id === base);
  }
  return true;
}

export const useModelStore = create<ModelStore>((set, get) => ({
  ...initialState,

  // -------------------------------------------------------------------------
  // fetchLocalModels
  // -------------------------------------------------------------------------
  fetchLocalModels: async () => {
    // In Remote mode there is no local Ollama to query — skip to avoid
    // 502 errors and the red "Issues" badge in the UI.
    if (typeof window !== 'undefined') {
      const mode = ('rigrun' in window)
        ? await window.rigrun.preferences.get('backend_mode').catch(() => null)
        : localStorage.getItem('rigrun_backend_mode');
      if (mode === 'remote') {
        set({ localModels: [], loadingLocal: false });
        return;
      }
    }
    set({ loadingLocal: true, localError: null });
    try {
      const res = await apiFetch<{ models: LocalModel[]; gpu?: GPUInfo | null }>('/models/local');
      set((state) => {
        const nextGpu = res.gpu ?? state.gpuInfo;
        const nextVramKnown =
          typeof res.gpu?.vram_known === 'boolean'
            ? res.gpu.vram_known
            : typeof res.gpu?.vram_gb === 'number'
              ? true
              : state.vramKnown;
        return {
          localModels: Array.isArray(res?.models) ? res.models : state.localModels,
          localModelsLoaded: Array.isArray(res?.models) ? true : state.localModelsLoaded,
          loadingLocal: false,
          localError: null,
          gpuInfo: nextGpu,
          vramKnown: nextVramKnown,
          localModelStatus: {
            ...state.localModelStatus,
            ollamaHealthy: true,
          },
        };
      });
    } catch (err) {
      console.error('[modelStore] Failed to fetch local models:', err);
      set({ loadingLocal: false, localError: err instanceof Error ? err.message : 'Could not reach the local model service.' });
    }
    // Also refresh which model the backend actually serves, so the Auto pill
    // reflects reality rather than the catalog's 'best' tier.
    get().fetchServedModel();
  },

  // -------------------------------------------------------------------------
  // fetchServedModel — GET /v1/models reports the backend's configured default
  // -------------------------------------------------------------------------
  fetchServedModel: async () => {
    try {
      const res = await apiFetch<{ data?: Array<{ id: string }> }>('/models', {
        baseUrl: getFileApiBase(),
      });
      const id = res.data?.[0]?.id ?? null;
      if (id) set({ servedModel: id });
    } catch {
      // Non-fatal: the pill falls back to the catalog 'best' when unknown.
    }
  },

  // -------------------------------------------------------------------------
  // fetchCloudModels
  // -------------------------------------------------------------------------
  fetchCloudModels: async () => {
    set({ loadingCloud: true, cloudError: null });
    try {
      const res = await apiFetch<{ configured: boolean; models: CloudModel[] }>('/models/cloud');
      set({
        cloudModels: res.models ?? [],
        cloudModelsLoaded: true,
        cloudConfigured: res.configured,
        loadingCloud: false,
        cloudError: null,
      });
    } catch (err) {
      console.error('[modelStore] Failed to fetch cloud models:', err);
      set({ loadingCloud: false, cloudError: err instanceof Error ? err.message : 'Could not reach the cloud model service.' });
    }
  },

  // -------------------------------------------------------------------------
  // fetchGPUStatus
  // -------------------------------------------------------------------------
  fetchGPUStatus: async () => {
    try {
      const res = await apiFetch<{
        gpu: GPUInfo;
        memory_percent: number;
        memory_total_mb: number;
        memory_used_mb: number;
        running_models: Array<{ name: string; size: number; size_vram: number }> | null;
        ollama_running: boolean;
        warnings: string[];
      }>('/models/local/status');
      set((state) => {
        const nextGpu = res.gpu ?? state.gpuInfo;
        const nextVramKnown =
          typeof res.gpu?.vram_known === 'boolean'
            ? res.gpu.vram_known
            : typeof res.gpu?.vram_gb === 'number'
              ? true
              : state.vramKnown;
        return {
          gpuInfo: nextGpu,
          vramKnown: nextVramKnown,
          localModelStatus: {
            ollamaHealthy: res.ollama_running,
            runningModels: res.running_models ?? [],
          },
        };
      });
    } catch (err) {
      console.error('[modelStore] Failed to fetch GPU status:', err);
    }
  },

  // -------------------------------------------------------------------------
  // fetchRecommendation
  // -------------------------------------------------------------------------
  fetchRecommendation: async () => {
    try {
      const res = await apiFetch<{
        recommendation: ModelRecommendation | null;
        recommendation_known?: boolean;
        gpu?: Partial<GPUInfo> | null;
      }>('/models/local/recommended');
      set((state) => {
        const recGpu = res.gpu ?? null;
        const mergedGpu: GPUInfo | null =
          state.gpuInfo ??
          (recGpu && typeof recGpu.name === 'string'
            ? {
                name: recGpu.name,
                vram_gb: typeof recGpu.vram_gb === 'number' ? recGpu.vram_gb : null,
                vram_known: recGpu.vram_known,
                vram_source: recGpu.vram_source,
                driver: recGpu.driver,
                is_available: recGpu.is_available ?? true,
                type: recGpu.type ?? 'unknown',
              }
            : null);
        return {
          recommendation: res.recommendation ?? null,
          gpuInfo: mergedGpu,
          // P0-173. The server's own flag when it sent one. The fallback is for
          // an older backend that predates it, and it is derived from the
          // recommendation rather than assumed: a present recommendation IS a
          // known one, and an absent one from a server that cannot tell us why
          // is at worst reported as "measured, nothing to recommend", which is
          // the same screen the user needs either way.
          recommendationKnown:
            typeof res.recommendation_known === 'boolean'
              ? res.recommendation_known
              : res.recommendation != null,
          vramKnown:
            typeof recGpu?.vram_known === 'boolean'
              ? recGpu.vram_known
              : typeof recGpu?.vram_gb === 'number'
                ? true
                : state.vramKnown,
        };
      });
    } catch (err) {
      console.error('[modelStore] Failed to fetch recommendation:', err);
      // BACK TO null, not to false. A request that did not complete established
      // nothing about this machine, and leaving a previous `false` in place
      // would let a transport failure masquerade as a measurement. The tab
      // renders null as "not asked", which is what happened.
      set({ recommendationKnown: null });
    }
  },

  // -------------------------------------------------------------------------
  // pullModel — SSE stream via getReader()
  // -------------------------------------------------------------------------
  pullModel: (name: string) => {
    // Abort any existing pull for this model
    const existing = pullControllers.get(name);
    if (existing) existing.abort();

    const controller = new AbortController();
    pullControllers.set(name, controller);

    // Initialize progress entry
    set((state) => ({
      pullProgress: {
        ...state.pullProgress,
        [name]: { modelName: name, status: 'starting', completed: 0, total: 0, percent: 0 },
      },
    }));

    // Fire-and-forget async — caller doesn't await
    (async () => {
      try {
        // FIX: Use API_BASE instead of hardcoded DEFAULT_BACKEND_URL to respect
        // configured backend URL (e.g. in non-default deployments)
        // FINISH.md P0-361. A model pull is a STREAM that runs for minutes,
        // and this inherited apiFetchRaw's 30 s default. 51A measured it in a
        // packaged build: progress reached 68 % / 2.3 GB and then went silent,
        // while the engine logged `POST "/api/pull" 200 29.9959155s` and left
        // 17 partial blobs on disk. So Settings -> Models could never install
        // a model.
        //
        // Onboarding's pull is FINE -- it goes through the Electron IPC path,
        // which has no such deadline. Two implementations of one capability,
        // one of them broken, which is why no test caught it: the covered path
        // was the working one.
        const res = await apiFetchRaw('/models/local/pull', {
          method: 'POST',
          body: JSON.stringify({ name }),
          signal: controller.signal,
          streaming: true,
        });

        if (!res.body) {
          console.error('[modelStore] Pull request returned no body');
          set((state) => {
            const updated = { ...state.pullProgress };
            delete updated[name];
            return { pullProgress: updated };
          });
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        // FINISH.md P0-2700. A DOWNLOAD IS NOT COMPLETE BECAUSE THE STREAM
        // ENDED. This consumer parsed only `status`/`completed`/`total`, had
        // no `error` branch at all, and on stream end deleted the progress row
        // and refetched the list — so the user watched a progress row vanish,
        // the model was not in the list, and not one word was said. Its
        // `catch` toast could not fire: the server returned 200 and a clean
        // stream.
        let sawSuccess = false;
        let streamError: string | null = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          // Keep the last partial line in the buffer
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            // SSE format: "data: {...}"
            const jsonStr = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
            if (!jsonStr) continue;

            try {
              const data = JSON.parse(jsonStr) as {
                status?: string;
                completed?: number;
                total?: number;
                /** P0-2700: the engine's own reason, now carried all the way. */
                error?: string;
              };

              if (typeof data.error === 'string' && data.error !== '') {
                streamError = data.error;
                continue;
              }
              if (data.status === 'success') sawSuccess = true;

              const completed = data.completed ?? 0;
              const total = data.total ?? 0;
              const percent = total > 0 ? Math.round((completed / total) * 100) : 0;

              // Skip redundant update to avoid re-rendering subscribers 10+/sec
              const existing = get().pullProgress[name];
              if (existing && existing.percent === percent && existing.status === (data.status ?? 'downloading')) {
                continue; // No change — skip set()
              }

              set((state) => ({
                pullProgress: {
                  ...state.pullProgress,
                  [name]: {
                    modelName: name,
                    status: data.status ?? 'downloading',
                    completed,
                    total,
                    percent,
                  },
                },
              }));
            } catch {
              // Skip unparseable lines
            }
          }
        }

        // P0-2700. The stream ending is not the question; whether the
        // engine said "success" is. Both failure shapes are reported here,
        // because both arrive as a 200 and a clean close:
        //   - an `error` frame (Ollama reports a manifest failure that way)
        //   - no success marker at all (a name that does not exist)
        pullControllers.delete(name);
        set((state) => {
          const updated = { ...state.pullProgress };
          delete updated[name];
          return { pullProgress: updated };
        });
        if (streamError !== null) {
          useToastStore
            .getState()
            .addToast('error', i18n.t('chat:models.pullFailedReason', { model: name, reason: streamError }));
        } else if (!sawSuccess) {
          useToastStore
            .getState()
            .addToast('error', i18n.t('chat:models.pullEndedWithoutSuccess', { model: name }));
        }
        get().fetchLocalModels();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          // Cancelled by user — expected
        } else {
          console.error('[modelStore] Pull stream error:', err);
          useToastStore.getState().addToast('error', `Model download failed — check your internet connection.`);
        }
        pullControllers.delete(name);
        set((state) => {
          const updated = { ...state.pullProgress };
          delete updated[name];
          return { pullProgress: updated };
        });
      }
    })();
  },

  // -------------------------------------------------------------------------
  // cancelPull
  // -------------------------------------------------------------------------
  cancelPull: (name: string) => {
    const controller = pullControllers.get(name);
    if (controller) {
      controller.abort();
      pullControllers.delete(name);
    }
    set((state) => {
      const updated = { ...state.pullProgress };
      delete updated[name];
      return { pullProgress: updated };
    });
  },

  // -------------------------------------------------------------------------
  // deleteModel
  // -------------------------------------------------------------------------
  deleteModel: async (name: string) => {
    try {
      const encoded = encodeURIComponent(name);
      await apiFetch<void>(`/models/local/${encoded}`, { method: 'DELETE' });
      // Refresh model list after successful deletion
      get().fetchLocalModels();
    } catch (err) {
      console.error('[modelStore] Failed to delete model:', err);
    }
  },

  // -------------------------------------------------------------------------
  // toggleFavorite
  // -------------------------------------------------------------------------
  toggleFavorite: (modelId: string) => {
    // FIX: Use functional set() to avoid TOCTOU race on rapid toggle clicks
    let updated: string[] = [];
    set((state) => {
      updated = state.favoritedCloudModels.includes(modelId)
        ? state.favoritedCloudModels.filter((id) => id !== modelId)
        : [...state.favoritedCloudModels, modelId];
      return { favoritedCloudModels: updated };
    });
    saveFavorites(updated);
  },

  // -------------------------------------------------------------------------
  // getModelOptions — build DynamicModelOption[] for the selector dropdown
  // -------------------------------------------------------------------------
  getModelOptions: (): DynamicModelOption[] => {
    const { localModels, cloudModels, favoritedCloudModels } = get();
    const options: DynamicModelOption[] = [];

    // Auto option — always first
    options.push({
      id: 'auto',
      provider: 'local',
      label: 'Auto',
      description: 'Best model for the task',
      backendId: 'auto',
    });

    // Local models (excluding embedding/rerank models, which are not chat models)
    for (const model of localModels) {
      if (isEmbeddingModel(model)) continue;
      // P3-1835. `formatBytes(0)` returns the string '0 B', which is TRUTHY,
      // so it survived the `.filter(Boolean)` two lines down and every model
      // from an OpenAI-compatible backend (vLLM, llama-server reports no size)
      // advertised itself as '0 B'. The server had already answered the
      // question — `size_known: false` — and nothing in this tree read it.
      // The `size > 0` fallback is for a backend older than the flag: absent
      // must not mean unknown, or a size every Ollama install knows goes blank.
      const sizeKnown = model.size_known ?? model.size > 0;
      const sizeStr = sizeKnown ? formatBytes(model.size) : '';
      const vramStr = model.vram_estimate_mb ? `${model.vram_estimate_mb} MB VRAM` : '';
      const descParts = [sizeStr, vramStr].filter(Boolean);

      options.push({
        id: `local/${model.name}`,
        provider: 'local',
        label: formatModelLabel(model.name),
        sublabel: model.tier || undefined,
        description: descParts.join(' · '),
        backendId: model.name,
        free: true,
        visionCapable: localVisionCapability(model),
        quantization: model.quantization || undefined,
      });
    }

    // Favorited cloud models
    const favoritedSet = new Set(favoritedCloudModels);
    for (const model of cloudModels) {
      if (!favoritedSet.has(model.id)) continue;

      const provider = model.id.split('/')[0] || 'unknown';

      options.push({
        id: `cloud/${model.id}`,
        provider: 'cloud',
        label: model.name,
        sublabel: provider.charAt(0).toUpperCase() + provider.slice(1),
        description: formatPrice(model.pricing.prompt, model.pricing.completion),
        backendId: `openrouter/${model.id}`,
        contextLength: model.context_length,
        visionCapable: isVisionCapableCloud(model.id),
      });
    }

    return options;
  },

  // -------------------------------------------------------------------------
  // reset
  // -------------------------------------------------------------------------
  reset: () => {
    // Abort all active pulls
    for (const [, controller] of pullControllers) {
      controller.abort();
    }
    pullControllers.clear();

    set({ ...initialState, favoritedCloudModels: loadFavorites() });
  },
}));

// Self-register for global store reset (logout, etc.)
registerStoreReset('model', () => useModelStore.getState().reset());
