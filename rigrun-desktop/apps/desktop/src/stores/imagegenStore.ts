// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { create } from 'zustand';
import { registerStoreReset, registerStoreRef } from '@/lib/store-registry';
import {
  CAPABILITY_NOT_CONFIGURED,
  apiErrorProblemType,
  apiErrorStatus,
  apiFetch,
  apiFetchRaw,
  getBackendUrlAsync,
} from '@/lib/api';
import { reportUnhandledSSEEvent } from '@rigrun/network';

// ---------------------------------------------------------------------------
// imagegenStore
//
// Zustand store for local image generation via ComfyUI / SD WebUI
// (Feature 7). Tracks generation requests, progress, completed images,
// provider status, and default parameters.
//
// Mirrors the codegenStore pattern for consistency.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GenerationRequest {
  prompt: string;
  negative_prompt: string;
  width: number;
  height: number;
  steps: number;
  cfg_scale: number;
  seed: number; // -1 for random
  sampler: string;
  model: string;
  batch_size: number;
  provider: 'comfyui' | 'sdwebui';
  source_image_path?: string;
  denoising_strength?: number;
}

export interface GeneratedImage {
  file_id: string;
  width: number;
  height: number;
  index: number;
}

export interface Generation {
  id: string;
  request: GenerationRequest;
  status: 'pending' | 'generating' | 'complete' | 'error';
  progress: number; // 0.0-1.0
  currentStep: number;
  totalSteps: number;
  images: GeneratedImage[];
  seed: number | null;
  duration: number | null;
  error: string | null;
  createdAt: number;
  /**
   * P0-471. True for a generation rebuilt from the file store on start rather
   * than observed live. The distinction is load-bearing: a restored generation
   * knows its FILE and nothing else -- no prompt, no seed, no sampler, no
   * dimensions -- so anything that renders those must not present a restored
   * one's defaults as the parameters that produced it.
   */
  restored?: boolean;
  /** The stored filename, which is the only description a restored one has. */
  restoredFilename?: string | null;
}

/**
 * One row of `GET /v1/files`. Mirrors `files.FileMetadata`'s json tags.
 *
 * Only the fields this store actually reads are declared; the handler returns
 * more. Declaring the rest would imply they had been considered.
 */
interface StoredFile {
  id: string;
  filename?: string;
  original_filename?: string;
  purpose?: string;
  status?: string;
  created_at?: string;
}

export interface ModelInfo {
  name: string;
  filename: string;
  type: string;
}

/**
 * What the backend said when it was asked about image generation — FOUR
 * outcomes, not two, for the reason `useVoiceAvailability` documents on the
 * voice side: flattening "could not ask" into "answered no" is how a dead
 * feature stays invisible.
 *
 * - `loading`  — the question is in flight, or has not been asked yet.
 * - `ready`    — the backend answered. The list may still be empty or all
 *                unavailable; that is a real answer about a real backend.
 * - `absent`   — the backend answered, determinately, that it does no image
 *                generation. `/v1/imagegen/*` is registered only when
 *                `RIGRUN_COMFYUI_URL` or `RIGRUN_SDWEBUI_URL` is set
 *                (`go-server/cmd/serve/main.go`). TWO shapes of that answer
 *                exist and both are this state (P0-1623): a bare **404** from
 *                Go's default mux on an older server, and — since P0-442 —
 *                **501** carrying `urn:rigrun:error:capability:not_configured`,
 *                which is the same fact said properly.
 * - `unknown`  — the question could not be answered (offline, timeout, 5xx).
 *                NOT the same as `absent`, and must not be rendered as one.
 */
export type ProvidersState = 'loading' | 'ready' | 'absent' | 'unknown';

/**
 * What the "has this user generated anything before?" question produced.
 *
 * Four outcomes for the same reason `ProvidersState` has four (P3-16, and
 * `useVoiceAvailability` before it): flattening "could not ask" into "there is
 * nothing" is how an empty gallery becomes indistinguishable from a broken one.
 *
 * - `idle`     -- not asked yet.
 * - `loading`  -- in flight.
 * - `restored` -- the backend answered. The list may be empty; that is a real
 *                 answer about a real file store.
 * - `unknown`  -- the question could not be answered. NOT "there are none".
 */
export type RestoreState = 'idle' | 'loading' | 'restored' | 'unknown';

export interface ProviderStatus {
  provider: string;
  available: boolean;
  url: string;
  current_model: string;
  models: ModelInfo[];
}

// ---------------------------------------------------------------------------
// Default generation parameters
// ---------------------------------------------------------------------------

/**
 * What the user is told when the generation stream stops without a result.
 *
 * It names the capability, names what went wrong, and STOPS. There is no
 * action to offer here and so none is invented — the failure is on the
 * backend's side of the wire and the user cannot act on it from this panel.
 * WAVES.md: an error that diagnoses correctly and then hands over a homework
 * assignment is not done, and neither is one that suggests a retry that will
 * fail the same way.
 */
const STREAM_TRUNCATED =
  'Image generation stopped before it finished. The backend ended the stream without sending a result, so no image was produced.';

/**
 * Shown when RigRun could not find out whether this backend does image
 * generation at all. Deliberately NOT the same sentence as "it does not" —
 * see the ProvidersState doc comment.
 */
const PROVIDERS_UNREACHABLE =
  'RigRun could not ask this backend whether it can generate images, so the answer below is unknown rather than no.';

/** A 2xx with no body at all. Distinct from a stream that started and died. */
const STREAM_NO_BODY =
  'Image generation did not start. The backend accepted the request but sent no generation stream.';

/**
 * The `purpose` the server stamps on a generated image.
 *
 * FINISH.md P0-471. This is the SECOND spelling of a string whose first
 * spelling is `imagegenapi.PurposeGenerated` in
 * `go-server/internal/server/imagegenapi/userfilestore.go`, whose own comment
 * says: *"Exported because the listing and any gallery filter on it, and a
 * second spelling of the same string in the renderer is how two halves of one
 * feature come to disagree."*
 *
 * The second spelling exists anyway, because there is no generated client type
 * carrying it. It is pinned by a test that reads the Go source and fails when
 * the constant there changes -- the P3-361 shape for an unavoidable
 * cross-module text match.
 */
export const IMAGEGEN_FILE_PURPOSE = 'imagegen';

/**
 * Why a restored generation reports no dimensions.
 *
 * P3-498 declared three non-goals in the server source rather than filling them
 * with zeroes, and one of them is *"no Width/Height on metadata"*. So the file
 * listing genuinely does not know how big a generated image is. Writing 512x512
 * here -- the panel default -- would be a fabricated measurement in a feature
 * whose entire defect class is fabricated measurements, so the restored image
 * carries 0 and the gallery renders no dimension badge rather than a wrong one.
 */
const RESTORED_DIMENSION_UNKNOWN = 0;

const DEFAULT_GENERATION_PARAMS: GenerationRequest = {
  prompt: '',
  negative_prompt: '',
  width: 512,
  height: 512,
  steps: 30,
  cfg_scale: 7,
  seed: -1,
  sampler: 'euler_a',
  model: '',
  batch_size: 1,
  provider: 'comfyui',
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface ImagegenStore {
  /** Map of generation ID to generation state. */
  generations: Map<string, Generation>;
  /** Currently active (displayed) generation ID. */
  activeGenerationId: string | null;
  /** Available image generation providers and their status. */
  providers: ProviderStatus[];
  /** Which of the four outcomes the providers question produced. */
  providersState: ProvidersState;
  /** The failure text when `providersState` is `unknown`. */
  providersError: string | null;
  /**
   * The BACKEND's own words about that failure, kept separate.
   *
   * P3-1019. These two used to be one string, built as
   * `${PROVIDERS_UNREACHABLE} (${message})` -- an outer envelope explaining
   * that the answer is unknown, with the inner envelope's entire text
   * concatenated into it inside parentheses. The inner sentence is the best
   * writing in the product ("The request reached the right address; there is
   * nothing behind it here. Chat, documents and code all work normally") and
   * it was being read mid-parenthesis, halfway through another sentence,
   * while ALSO appearing verbatim as a toast.
   *
   * Nothing is shortened and neither sentence is dropped. They are two facts
   * -- what RigRun does not know, and what the backend said -- so they are
   * two fields and the panel renders them as two blocks.
   */
  providersErrorDetail: string | null;
  /** User-customized default parameters. */
  defaultParams: Partial<GenerationRequest>;
  /** Whether image generation is enabled in the toggle menu. */
  imageGenEnabled: boolean;
  /** What the restore-from-disk question produced. See RestoreState. */
  restoreState: RestoreState;
  /** The failure text when `restoreState` is `unknown`. */
  restoreError: string | null;

  // -------------------------------------------------------------------------
  // FINISH.md P0-1635 — THE PROMPT IS ONE VALUE, NOT TWO BOXES' WORTH.
  //
  // The Image Generator's prompt used to be `useState` inside
  // `imagegen-prompt-panel.tsx`. That is what made the panel a SECOND text box
  // rather than a view of the composer's text: the main composer and the panel
  // each held their own idea of "what the user wants generated", and a person
  // looking at two boxes 750 px apart had no way to tell which one the product
  // would read. The audit measured the consequence -- the panel's own suggested
  // example typed into the main composer, which sent it to the chat.
  //
  // Lifting it here is what lets the composer be the front door (P0-1080's
  // precedent) WITHOUT deleting the panel's field: the field is now an editable
  // view of this value, which is what makes "Enhance Prompt", a seed re-roll and
  // a parameter tweak possible at all. One value, two views, one writer at a
  // time.
  //
  // The PARAMETERS deliberately stay in the panel's own state, negative prompt
  // included -- see the note on `submitFromComposer`.
  // -------------------------------------------------------------------------
  /** The prompt text, shared by the main composer and the panel's field. */
  promptDraft: string;
  /**
   * Bumped by `submitFromComposer`. The panel watches it and runs its own
   * `handleGenerate`, so the parameters stay where they are declared and the
   * composer does not have to know that steps, CFG or sampler exist.
   */
  composerSubmitSeq: number;

  // Actions
  startGeneration: (id: string, provider: string, model: string, prompt: string) => void;
  updateProgress: (id: string, step: number, totalSteps: number, progress: number) => void;
  completeGeneration: (id: string, images: GeneratedImage[], seed: number, duration: number) => void;
  setError: (id: string, error: string) => void;
  setProviders: (providers: ProviderStatus[]) => void;
  setDefaultParams: (params: Partial<GenerationRequest>) => void;
  setImageGenEnabled: (enabled: boolean) => void;
  /** Replace the shared prompt. Written by the panel's field and by `/imagine`. */
  setPromptDraft: (prompt: string) => void;
  /**
   * The main composer pressed Enter with Image Gen armed. Stores the text and
   * asks the panel to generate with the parameters it already holds.
   *
   * WHY THE NEGATIVE PROMPT DOES NOT COME THROUGH HERE, and it is the one
   * genuinely interesting half of P0-1635. A negative prompt is not a second
   * thing the user is saying this time; it is a standing statement about how
   * they want images rendered -- and the product already classifies it that
   * way, because `handleGenerate` writes it into `setDefaultParams` alongside
   * sampler, steps, CFG and size, while the prompt itself is deliberately NOT
   * persisted. A value that survives the next generation is a parameter. So it
   * belongs with the parameters, in the panel, and there is no composer
   * equivalent to invent.
   */
  submitFromComposer: (prompt: string) => void;
  fetchProviders: () => Promise<void>;
  restoreGenerations: () => Promise<void>;
  generateImages: (request: GenerationRequest) => Promise<void>;
  enhancePrompt: (prompt: string) => Promise<string>;
  getDefaultRequest: () => GenerationRequest;
  reset: () => void;
}

const initialState = {
  generations: new Map<string, Generation>(),
  activeGenerationId: null as string | null,
  providers: [] as ProviderStatus[],
  providersState: 'loading' as ProvidersState,
  providersError: null as string | null,
  providersErrorDetail: null as string | null,
  defaultParams: {} as Partial<GenerationRequest>,
  imageGenEnabled: false,
  restoreState: 'idle' as RestoreState,
  restoreError: null as string | null,
  promptDraft: '',
  composerSubmitSeq: 0,
};

export const useImagegenStore = create<ImagegenStore>((set, get) => ({
  ...initialState,

  startGeneration: (id, provider, model, prompt) => {
    const request: GenerationRequest = {
      ...DEFAULT_GENERATION_PARAMS,
      ...get().defaultParams,
      prompt,
      provider: provider as 'comfyui' | 'sdwebui',
      model,
    };

    const generation: Generation = {
      id,
      request,
      status: 'generating',
      progress: 0,
      currentStep: 0,
      totalSteps: request.steps,
      images: [],
      seed: null,
      duration: null,
      error: null,
      createdAt: Date.now(),
    };

    set((state) => {
      const newMap = new Map(state.generations);
      newMap.set(id, generation);
      return {
        generations: newMap,
        activeGenerationId: id,
      };
    });
  },

  updateProgress: (id, step, totalSteps, progress) =>
    set((state) => {
      const gen = state.generations.get(id);
      if (!gen || gen.status !== 'generating') return state;

      const updated: Generation = {
        ...gen,
        currentStep: step,
        totalSteps,
        progress,
      };
      const newMap = new Map(state.generations);
      newMap.set(id, updated);
      return { generations: newMap };
    }),

  completeGeneration: (id, images, seed, duration) =>
    set((state) => {
      const gen = state.generations.get(id);
      if (!gen) return state;

      const indexedImages: GeneratedImage[] = images.map((img, i) => ({
        ...img,
        index: i,
      }));

      const updated: Generation = {
        ...gen,
        status: 'complete',
        progress: 1.0,
        images: indexedImages,
        seed,
        duration,
      };
      const newMap = new Map(state.generations);
      newMap.set(id, updated);
      return { generations: newMap };
    }),

  setError: (id, error) =>
    set((state) => {
      const gen = state.generations.get(id);
      if (!gen) return state;

      const updated: Generation = {
        ...gen,
        status: 'error',
        error,
      };
      const newMap = new Map(state.generations);
      newMap.set(id, updated);
      return { generations: newMap };
    }),

  setProviders: (providers) =>
    set({ providers, providersState: 'ready', providersError: null, providersErrorDetail: null }),

  setDefaultParams: (params) =>
    set((state) => ({
      defaultParams: { ...state.defaultParams, ...params },
    })),

  setImageGenEnabled: (enabled) => set({ imageGenEnabled: enabled }),

  setPromptDraft: (prompt) => set({ promptDraft: prompt }),

  // The seq is bumped in the SAME `set` as the text, so the panel's effect can
  // never observe a new request carrying the previous prompt.
  submitFromComposer: (prompt) =>
    set((s) => ({ promptDraft: prompt, composerSubmitSeq: s.composerSubmitSeq + 1 })),

  // FINISH.md P3-75 / P3-98, 50V.
  //
  // This used to swallow every failure into a `console.warn` that only fires
  // in development, leaving `providers` at `[]` forever. The panel reads
  // `providers.length === 0` and rendered **"Loading models..."** — so on a
  // default install, where `/v1/imagegen/providers` answers **404** (measured:
  // the routes are registered only when RIGRUN_COMFYUI_URL or
  // RIGRUN_SDWEBUI_URL is set), the user saw a spinner sentence that could
  // never resolve. A cheerful default standing in for a determinate answer.
  //
  // The four outcomes are kept apart here, and the failure is NOT flattened
  // into an empty list.
  fetchProviders: async () => {
    set({ providersState: 'loading', providersError: null, providersErrorDetail: null });
    try {
      const baseUrl = await getBackendUrlAsync();
      const data = await apiFetch<{ providers?: ProviderStatus[] }>('/v1/imagegen/providers', {
        baseUrl,
        method: 'GET',
        timeoutMs: 10_000,
        // P3-1019 / P3-1281: this panel renders the failure itself, in full,
        // and the automatic 5xx toast was the third simultaneous rendering of
        // one error — covering the bottom 110 px of the panel, including the
        // Generate button it was explaining. This call used to carry a
        // per-caller suppress-the-toast flag; that option is gone and
        // `apiFetch` no longer
        // toasts the server's typed capability refusal for ANY caller, which is
        // the same fix without a flag each new panel has to remember.
      });
      const providers = Array.isArray(data.providers) ? data.providers : [];
      set({ providers, providersState: 'ready', providersError: null, providersErrorDetail: null });
    } catch (err) {
      // 404 is the backend answering, not the backend failing: this build
      // registers no imagegen routes at all. That is determinate, and it is
      // the SAME state as "no provider configured", which the panel already
      // describes correctly — so it carries no extra reason text.
      //
      // Anything else is an unknown, and an unknown rendered as a determinate
      // "no" is the exact defect P3-16 spent a wave on for voice.
      //
      // P0-1623 — AND THE HEDGE WAS STALE BY THIS ONE LINE.
      //
      // `=== 404` was written when a bare `404 page not found` was the whole of
      // the server's answer. It is not any more: P0-442 replaced it with
      // `httputil.ProblemCapabilityUnavailable`, a typed RFC 7807 document
      // answered as **501 Not Implemented** whose own constructor comment
      // explains why it is 501 and not 404 ("404 says the URL is wrong. It is
      // not"). So the *better* answer — the one with a URN, a title and a
      // sentence naming what still works — was landing in the `unknown` branch
      // that the narrower, dumber answer escaped.
      //
      // What that produced on screen, measured in the 56U audit: the panel
      // printed "RigRun could not ask this backend whether it can generate
      // images, so the answer below is **unknown rather than no**" directly
      // above the backend's own "Image generation is not set up on this
      // machine, so RigRun did not start it." Both sentences were true of the
      // state the store was in; the store was in the wrong state. An upgrade
      // to the server's honesty was read by the client as a loss of it.
      //
      // The fix is the classification, not the wording: neither sentence is
      // touched, and PROVIDERS_UNREACHABLE stays exactly as written, because
      // it is correct for the case it is now the only case of.
      const problemType = apiErrorProblemType(err);
      const absent =
        apiErrorStatus(err) === 404 || problemType === CAPABILITY_NOT_CONFIGURED;
      const message = err instanceof Error ? err.message : String(err);
      set({
        providers: [],
        providersState: absent ? 'absent' : 'unknown',
        providersError: absent ? null : PROVIDERS_UNREACHABLE,
        providersErrorDetail: absent ? null : message,
      });
    }
  },

  // -------------------------------------------------------------------------
  // FINISH.md P0-471 -- THE PRODUCT MADE ITS FIRST IMAGE AND FORGOT IT.
  //
  // 52A, build `d1fb034`: the whole ComfyUI wire ran, a 70-byte PNG with a
  // valid IHDR landed at
  // `...\data\files\aae185cd-...\file_9e825b9094e05a2d.png`, and its metadata
  // record carried `"purpose":"imagegen"`, `"status":"ready"` and the owning
  // user. The app was then restarted on the SAME profile and came back with
  // **no "Recent Generations" section at all** and zero image elements
  // document-wide.
  //
  // THE PREMISE WAS MEASURED BEFORE ANYTHING WAS BUILT, as the brief asked.
  // The verdict is the repo's signature defect, not a missing feature:
  //
  //   * `GET /v1/files` ALREADY EXISTS and already does exactly this
  //     (`fileapi/service.go:857 handleListFiles` -> `store.List(userID)`),
  //     returning every FileMetadata for the authenticated user.
  //   * `FileMetadata` ALREADY CARRIES `purpose`, and the server ALREADY stamps
  //     `imagegen` on generated images, with a comment saying the listing and
  //     a gallery would filter on it.
  //   * `AuthenticatedImage` ALREADY renders a `/v1/files/{id}` path with a
  //     bearer token an `<img>` cannot send.
  //   * The gallery panel ALREADY renders a generation's images correctly.
  //
  // Nothing was missing. Nothing CALLED any of it. The generation list lived in
  // a zustand Map and nowhere else, so the server persisted the work and the
  // renderer never asked. That is P3-494 -- measure, then carry the measurement
  // to a screen -- landing on the one capability that had never previously got
  // far enough to show it.
  //
  // What a restored Generation deliberately does NOT claim: its prompt, its
  // seed, its sampler, its step count or its dimensions. None of those are on
  // the file record (P3-498 declared Width/Height an explicit non-goal), and
  // inventing them is the failure this whole ledger is about. It claims what
  // the file store actually knows: a file, its id, its owner, and when it was
  // written.
  // -------------------------------------------------------------------------
  restoreGenerations: async () => {
    set({ restoreState: 'loading', restoreError: null });
    try {
      const baseUrl = await getBackendUrlAsync();
      const listed = await apiFetch<StoredFile[] | { files?: StoredFile[] }>('/v1/files', {
        baseUrl,
        method: 'GET',
        timeoutMs: 15_000,
      });
      // The handler writes a bare JSON array. Accepting an envelope too costs
      // one line and means a later pagination wrapper is not a silent blank.
      const files: StoredFile[] = Array.isArray(listed)
        ? listed
        : Array.isArray(listed?.files)
          ? listed.files
          : [];

      const generated = files
        .filter((f) => f && f.purpose === IMAGEGEN_FILE_PURPOSE && f.status === 'ready' && !!f.id)
        .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''));

      set((state) => {
        const merged = new Map(state.generations);
        // Every file already known to a live generation is skipped, so a
        // restore during a session cannot duplicate the image on screen.
        const liveFileIds = new Set<string>();
        for (const [, gen] of state.generations) {
          for (const img of gen.images) liveFileIds.add(img.file_id);
        }

        for (const f of generated) {
          if (liveFileIds.has(f.id)) continue;
          const createdAt = Date.parse(f.created_at ?? '');
          merged.set(`restored:${f.id}`, {
            id: `restored:${f.id}`,
            request: {
              ...DEFAULT_GENERATION_PARAMS,
              // The prompt is NOT on the file record. An empty string is the
              // honest value; the thumbnail's tooltip renders the filename
              // instead of pretending to know what was asked for.
              prompt: '',
              width: RESTORED_DIMENSION_UNKNOWN,
              height: RESTORED_DIMENSION_UNKNOWN,
            },
            status: 'complete',
            progress: 1,
            currentStep: 0,
            totalSteps: 0,
            images: [{
              file_id: f.id,
              width: RESTORED_DIMENSION_UNKNOWN,
              height: RESTORED_DIMENSION_UNKNOWN,
              index: 0,
            }],
            seed: null,
            duration: null,
            error: null,
            createdAt: Number.isFinite(createdAt) ? createdAt : 0,
            restored: true,
            restoredFilename: f.original_filename || f.filename || null,
          });
        }
        return { generations: merged, restoreState: 'restored', restoreError: null };
      });
    } catch (err) {
      // A 404 here is NOT "no images": `/v1/files` is registered only when the
      // server has a file store at all, so it is the determinate "this backend
      // stores no files", and it is still not an empty gallery -- it is a
      // gallery that cannot exist. Either way it is not an assertion that the
      // user has generated nothing, so neither is flattened into `restored`.
      const message = err instanceof Error ? err.message : String(err);
      set({
        restoreState: 'unknown',
        restoreError: `RigRun could not read this profile's stored images, so "Recent Generations" below may be incomplete. (${message})`,
      });
    }
  },

  generateImages: async (request) => {
    try {
      const baseUrl = await getBackendUrlAsync();
      const res = await apiFetchRaw('/v1/imagegen/generate', {
        baseUrl,
        method: 'POST',
        body: JSON.stringify(request),
        // FINISH.md P0-362. This was 300_000 — EXACTLY `generationTimeout` in
        // imagegenapi/service.go, which is `5 * time.Minute`. A client deadline
        // equal to the server's inner budget is a race the client loses
        // (P3-501): the two clocks start at different instants and the client's
        // abort can only ever land on a request that was about to succeed, with
        // the user told "timed out" for an image the server had finished. 330 s
        // clears it.
        timeoutMs: 330_000,
      });
      // apiFetchRaw throws on non-ok responses, so we can proceed directly.
      // Read SSE stream from the response body
      const reader = res.body?.getReader();
      if (!reader) {
        // A 2xx with no body is not a generation. Returning here resolved the
        // promise, which the panel reads as success (P3-75).
        throw new Error(STREAM_NO_BODY);
      }
      const decoder = new TextDecoder();
      let buffer = '';
      // FINISH.md P3-75 / P3-98, 50V. The loop below used to `break` on `done`
      // and fall out of the function normally no matter WHAT had arrived, so a
      // stream that stopped mid-flight — which is what a panicking handler
      // produces, and the shipped binary passes `nil` where the FileStorer
      // belongs, so every SUCCESSFUL generation panics — resolved as success.
      // `isGenerating` cleared, `generateError` stayed null, and the card sat
      // at "Generating... 100%" forever with no error anywhere on screen.
      //
      // An SSE stream that ends without `imagegen_complete` or
      // `imagegen_error` is a FAILED generation. It is recorded as one on the
      // generation itself and thrown so the caller's catch can show it.
      let terminalEvent = false;
      let startedGenerationId: string | null = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        let currentEvent = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith('data: ') && currentEvent) {
            try {
              const data = JSON.parse(line.slice(6));
              // FIX: Get fresh store snapshot inside each case to avoid stale state
              switch (currentEvent) {
                case 'imagegen_start':
                  startedGenerationId = data.generation_id ?? null;
                  useImagegenStore.getState().startGeneration(data.generation_id, data.provider, data.model, data.prompt);
                  break;
                case 'imagegen_progress':
                  useImagegenStore.getState().updateProgress(data.generation_id, data.step, data.total_steps, data.progress);
                  break;
                case 'imagegen_complete':
                  terminalEvent = true;
                  useImagegenStore.getState().completeGeneration(data.generation_id, data.images, data.seed, data.duration);
                  break;
                case 'imagegen_error':
                  terminalEvent = true;
                  useImagegenStore.getState().setError(data.generation_id, data.error);
                  break;
                default:
                  reportUnhandledSSEEvent('imagegenStore', String(currentEvent));
                  break;
              }
            } catch { /* skip malformed events */ }
            currentEvent = '';
          }
        }
      }

      if (!terminalEvent) {
        if (startedGenerationId) {
          useImagegenStore.getState().setError(startedGenerationId, STREAM_TRUNCATED);
        }
        throw new Error(STREAM_TRUNCATED);
      }
    } catch (err) {
      if (process.env.NODE_ENV === 'development') {
        console.error('[imagegen] Generation request failed:', err);
      }
      throw err;
    }
  },

  enhancePrompt: async (prompt) => {
    try {
      const baseUrl = await getBackendUrlAsync();
      const data = await apiFetch<{ enhanced?: string }>('/v1/imagegen/enhance-prompt', {
        baseUrl,
        method: 'POST',
        body: JSON.stringify({ prompt }),
        timeoutMs: 30_000,
      });
      return data.enhanced ?? prompt;
    } catch (err) {
      if (process.env.NODE_ENV === 'development') {
        console.warn('[imagegen] Prompt enhancement failed:', err);
      }
      return prompt;
    }
  },

  getDefaultRequest: () => ({
    ...DEFAULT_GENERATION_PARAMS,
    ...get().defaultParams,
  }),

  reset: () =>
    set({
      generations: new Map<string, Generation>(),
      activeGenerationId: null,
      providers: [],
      providersState: 'loading',
      providersError: null,
      providersErrorDetail: null,
      defaultParams: {},
      imageGenEnabled: false,
      restoreState: 'idle',
      restoreError: null,
      // P0-1635. The prompt is user-authored text, so it is cleared with
      // everything else on logout rather than surviving into the next session.
      // `composerSubmitSeq` resets with it: a stale seq against a fresh panel
      // would fire a generation nobody asked for.
      promptDraft: '',
      composerSubmitSeq: 0,
    }),
}));

// Register for global store reset (security: called on logout)
registerStoreReset('imagegen', () => useImagegenStore.getState().reset());
registerStoreRef('imagegenStore', useImagegenStore);
