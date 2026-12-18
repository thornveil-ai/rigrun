// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-75 / P3-98 — 50V
//
// Two client-side halves of "image generation cannot succeed, and the failure
// is invisible":
//
//   1. The SSE reader `break`s on `done` and fell out of `generateImages`
//      normally no matter what had arrived. The shipped binary passes `nil`
//      where the FileStorer belongs (`go-server/cmd/serve/main.go`), so every
//      SUCCESSFUL generation panics at the moment of persisting output — after
//      the SSE headers have gone out. The client saw a stream that simply
//      stopped, resolved the promise, cleared `isGenerating`, and left
//      `generateError` null. The card sat at "Generating..." with a full
//      progress bar forever.
//
//   2. `fetchProviders` swallowed every failure into a `console.warn` that
//      only fires in development, leaving `providers` at `[]`. The panel reads
//      that length, so on a default install — where `/v1/imagegen/providers`
//      answers 404, measured — the Model field said "Loading models..." for as
//      long as the panel stayed open.
//
// Both are FOUR-OUTCOME problems collapsed into two, which is the same shape
// P3-16 spent a wave on for voice: an unknown rendered as a determinate no.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockGetBackendUrlAsync, mockApiFetch, mockApiFetchRaw } = vi.hoisted(() => ({
  mockGetBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
  mockApiFetch: vi.fn().mockResolvedValue({}),
  mockApiFetchRaw: vi.fn(),
}));

// P0-218: spread the real module, override only the network. `apiErrorStatus`
// stays REAL on purpose — it is the thing under test on the providers half.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: mockApiFetchRaw,
    getBackendUrlAsync: mockGetBackendUrlAsync,
    API_BASE: 'http://127.0.0.1:8787/api/v1',
  };
});

vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return { ...actual, resetAllStores: vi.fn() };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

import { useImagegenStore } from '../imagegenStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a Response-shaped object whose body streams the given SSE text. */
function sseResponse(chunks: string[]): { ok: boolean; body: ReadableStream<Uint8Array> } {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[i++]));
      },
    }),
  };
}

const START = 'event: imagegen_start\ndata: {"generation_id":"gen_1","provider":"comfyui","model":"sd15","prompt":"a cat"}\n\n';
const PROGRESS = 'event: imagegen_progress\ndata: {"generation_id":"gen_1","step":15,"total_steps":30,"progress":0.5}\n\n';
const COMPLETE = 'event: imagegen_complete\ndata: {"generation_id":"gen_1","images":[{"file_id":"f1","width":512,"height":512}],"seed":7,"duration":13}\n\n';
const ERROR_EVENT = 'event: imagegen_error\ndata: {"generation_id":"gen_1","error":"provider refused"}\n\n';

function statusError(status: number): Error {
  const err = new Error(`HTTP ${status}`) as Error & { status?: number };
  err.status = status;
  return err;
}

const request = () => useImagegenStore.getState().getDefaultRequest();

beforeEach(() => {
  useImagegenStore.getState().reset();
  mockApiFetch.mockReset();
  mockApiFetchRaw.mockReset();
  mockGetBackendUrlAsync.mockResolvedValue('http://127.0.0.1:8787');
});

// ---------------------------------------------------------------------------
// 1 — a stream that stops without a terminal event is a FAILURE
// ---------------------------------------------------------------------------

describe('P3-75: a generation stream that ends without a result is not a success', () => {
  it('rejects, and marks the generation errored, when the stream just stops', async () => {
    // Exactly what a panicking handler produces: headers out, start and
    // progress delivered, then nothing.
    mockApiFetchRaw.mockResolvedValue(sseResponse([START, PROGRESS]));

    await expect(useImagegenStore.getState().generateImages(request())).rejects.toThrow(
      /stopped before it finished/i,
    );

    const gen = useImagegenStore.getState().generations.get('gen_1');
    expect(gen).toBeDefined();
    // The defect: this stayed 'generating' forever, with a 0.5 progress bar.
    expect(gen?.status).toBe('error');
    expect(gen?.error).toMatch(/without sending a result/i);
  });

  // The bytes below are not invented. They were captured on 2026-09-13 from
  // the real `cmd/serve` binary built at 0079f22b, running on :18950 with
  // RIGRUN_COMFYUI_URL pointed at a stub ComfyUI that completes successfully.
  // The server answered **HTTP 200**, sent one event, and then panicked at
  // `internal/imagegen/comfyui.go:590` — `p.fileStore.SaveFile` on the nil
  // FileStorer that `cmd/serve/main.go` passes — after which the recovery
  // middleware's "superfluous response.WriteHeader" appended the literal text
  // `Internal Server Error` to a stream that had already begun.
  //
  // 200 means apiFetchRaw does not throw. This is THE case.
  it('handles the real captured wire from a successful-then-panicking generation', async () => {
    const CAPTURED =
      'event: imagegen_start\n' +
      'data: {"generation_id":"igen_1789363144219371100","model":"stub-model.safetensors","prompt":"a cat","provider":"comfyui"}\n' +
      '\n' +
      'Internal Server Error';

    mockApiFetchRaw.mockResolvedValue(sseResponse([CAPTURED]));

    await expect(useImagegenStore.getState().generateImages(request())).rejects.toThrow(
      /stopped before it finished/i,
    );

    const gen = useImagegenStore.getState().generations.get('igen_1789363144219371100');
    expect(gen?.status).toBe('error');
  });

  it('rejects when the backend returns 2xx with no body at all', async () => {
    mockApiFetchRaw.mockResolvedValue({ ok: true, body: null });

    await expect(useImagegenStore.getState().generateImages(request())).rejects.toThrow(
      /did not start/i,
    );
  });

  it('still resolves, and completes, when imagegen_complete arrives', async () => {
    mockApiFetchRaw.mockResolvedValue(sseResponse([START, PROGRESS, COMPLETE]));

    await expect(useImagegenStore.getState().generateImages(request())).resolves.toBeUndefined();

    const gen = useImagegenStore.getState().generations.get('gen_1');
    expect(gen?.status).toBe('complete');
    expect(gen?.images).toHaveLength(1);
  });

  it('treats an explicit imagegen_error as terminal — it does not throw over it', async () => {
    mockApiFetchRaw.mockResolvedValue(sseResponse([START, ERROR_EVENT]));

    await expect(useImagegenStore.getState().generateImages(request())).resolves.toBeUndefined();

    const gen = useImagegenStore.getState().generations.get('gen_1');
    expect(gen?.status).toBe('error');
    // The server's own reason survives; it is not overwritten by ours.
    expect(gen?.error).toBe('provider refused');
  });
});

// ---------------------------------------------------------------------------
// 2 — the providers question has four answers, not two
// ---------------------------------------------------------------------------

describe('P3-75: a providers fetch that fails does not look like one that is still loading', () => {
  it('starts at loading, so the panel does not claim an answer it has not got', () => {
    expect(useImagegenStore.getState().providersState).toBe('loading');
  });

  it('404 is a determinate "this backend does no image generation", not an error', async () => {
    mockApiFetch.mockRejectedValue(statusError(404));

    await useImagegenStore.getState().fetchProviders();

    expect(useImagegenStore.getState().providersState).toBe('absent');
    expect(useImagegenStore.getState().providersError).toBeNull();
    expect(useImagegenStore.getState().providers).toEqual([]);
  });

  it('any other failure is UNKNOWN, and says so in words', async () => {
    mockApiFetch.mockRejectedValue(statusError(503));

    await useImagegenStore.getState().fetchProviders();

    expect(useImagegenStore.getState().providersState).toBe('unknown');
    expect(useImagegenStore.getState().providersError).toMatch(
      /unknown rather than no/i,
    );
  });

  it('a network failure with no status is UNKNOWN too', async () => {
    mockApiFetch.mockRejectedValue(new Error('Failed to fetch'));

    await useImagegenStore.getState().fetchProviders();

    expect(useImagegenStore.getState().providersState).toBe('unknown');
    // P3-1019. The backend's own words are still carried in full -- in their
    // OWN field now, rather than concatenated into the "unknown rather than
    // no" sentence inside parentheses. Both facts, neither shortened, and the
    // envelope no longer swallows the message.
    expect(useImagegenStore.getState().providersError).toMatch(/unknown rather than no/i);
    expect(useImagegenStore.getState().providersErrorDetail).toContain('Failed to fetch');
    expect(useImagegenStore.getState().providersError).not.toContain('Failed to fetch');
  });

  it('an answer — even an empty one — is ready, not unknown', async () => {
    mockApiFetch.mockResolvedValue({ providers: [] });

    await useImagegenStore.getState().fetchProviders();

    expect(useImagegenStore.getState().providersState).toBe('ready');
    expect(useImagegenStore.getState().providersError).toBeNull();
  });
});
