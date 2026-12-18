// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// ---------------------------------------------------------------------------
// FINISH.md P0-471 -- THE PRODUCT MADE ITS FIRST IMAGE AND NEVER SHOWED IT,
// THEN FORGOT IT.
//
// 52A, packaged build `d1fb034`. The full ComfyUI wire ran with no panic and
// wrote a valid 70-byte PNG into the user's file store with
// `"purpose":"imagegen"`, `"status":"ready"` and the owning user id. Then:
//
//   * ZERO `<img>` elements existed document-wide for 180 seconds, and
//   * after a restart on the same profile, with the file still on disk, the
//     "Recent Generations" section was gone entirely.
//
// TWO separate defects, and the brief's instruction was to MEASURE whether the
// halves existed before building either. They did:
//
//   1. The thumbnail's SUCCESS branch rendered a static inline SVG of a
//      picture frame. `AuthenticatedImage` -- which exists, and which the
//      gallery panel two files over already uses on the same `/v1/files/{id}`
//      path -- was never called from it.
//   2. `GET /v1/files` already lists every file for the authenticated user,
//      `FileMetadata` already carries `purpose`, and the server already stamps
//      `imagegen`. Nothing read it. The generation list was a zustand Map and
//      nothing else.
//
// Neither half was missing. Neither half was joined. That is this repo's
// signature defect landing on the one capability that had never previously got
// far enough to show it.
// ---------------------------------------------------------------------------

const { mockGetBackendUrlAsync, mockApiFetch } = vi.hoisted(() => ({
  mockGetBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
  mockApiFetch: vi.fn().mockResolvedValue({}),
}));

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

vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return { ...actual, resetAllStores: vi.fn() };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

// AuthenticatedImage fetches bytes with a bearer token. This test is about
// WHETHER IT IS CALLED, not about its own network behaviour (P0-241 owns
// that), so it is replaced by a plain <img> carrying the same src -- which is
// also exactly the element 52A's document-wide query was looking for and did
// not find.
vi.mock('@/components/authenticated-image', () => ({
  AuthenticatedImage: ({ src, alt, className }: { src: string; alt: string; className?: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} className={className} data-testid="authimg" />
  ),
}));

import { useImagegenStore, IMAGEGEN_FILE_PURPOSE } from '../imagegenStore';
import { ImagegenPromptPanel } from '@/features/chat/components/imagegen-prompt-panel';

const STORED_PNG = {
  id: 'file_9e825b9094e05a2d',
  filename: 'file_9e825b9094e05a2d.png',
  original_filename: 'gen_196cb08bfbe8feefcc9241ee_0.png',
  mime_type: 'image/png',
  size_bytes: 70,
  purpose: 'imagegen',
  user_id: 'aae185cd-1347-4059-bb99-9882e2dd2fe3',
  created_at: '2026-09-13T12:00:00Z',
  status: 'ready',
};

const STORED_UPLOAD = {
  id: 'file_anattachment',
  filename: 'notes.pdf',
  original_filename: 'notes.pdf',
  purpose: 'assistants',
  user_id: 'aae185cd-1347-4059-bb99-9882e2dd2fe3',
  created_at: '2026-09-13T11:00:00Z',
  status: 'ready',
};

describe('P0-471 — a generated image survives a restart', () => {
  beforeEach(() => {
    useImagegenStore.getState().reset();
    vi.clearAllMocks();
    mockGetBackendUrlAsync.mockResolvedValue('http://127.0.0.1:8787');
  });

  it('reads the file store back and rebuilds the generation list', async () => {
    mockApiFetch.mockResolvedValue([STORED_PNG, STORED_UPLOAD]);

    await useImagegenStore.getState().restoreGenerations();

    // It asked the endpoint that already existed, rather than a new one.
    expect(mockApiFetch).toHaveBeenCalledWith('/v1/files', expect.objectContaining({ method: 'GET' }));

    const state = useImagegenStore.getState();
    expect(state.restoreState).toBe('restored');
    // The upload is NOT a generation. `purpose` is what separates them and it
    // is the server's own constant.
    expect(state.generations.size).toBe(1);
    const gen = [...state.generations.values()][0];
    expect(gen.images[0].file_id).toBe(STORED_PNG.id);
    expect(gen.status).toBe('complete');
    expect(gen.restored).toBe(true);
    expect(IMAGEGEN_FILE_PURPOSE).toBe(STORED_PNG.purpose);
  });

  it('claims NOTHING it cannot know about a restored generation', async () => {
    mockApiFetch.mockResolvedValue([STORED_PNG]);
    await useImagegenStore.getState().restoreGenerations();
    const gen = [...useImagegenStore.getState().generations.values()][0];

    // P3-498 declared Width/Height an explicit non-goal on image metadata, so
    // the file record genuinely does not carry them. Writing the panel default
    // (512) would be a fabricated measurement in the one feature whose entire
    // defect class is fabricated measurements.
    expect(gen.images[0].width).toBe(0);
    expect(gen.images[0].height).toBe(0);
    expect(gen.request.prompt).toBe('');
    expect(gen.seed).toBeNull();
    expect(gen.duration).toBeNull();
  });

  it('does not report "there are none" when it could not ask', async () => {
    mockApiFetch.mockRejectedValue(new Error('ECONNREFUSED'));
    await useImagegenStore.getState().restoreGenerations();

    const state = useImagegenStore.getState();
    // The four-outcome rule (P3-16, and ProvidersState in this same file): a
    // failed question rendered as a determinate "no" is how a dead feature
    // stays invisible.
    expect(state.restoreState).toBe('unknown');
    expect(state.restoreState).not.toBe('restored');
    expect(state.restoreError).toContain('could not read');
  });

  it('does not duplicate an image that is already on screen live', async () => {
    useImagegenStore.getState().startGeneration('gen_live', 'comfyui', 'm.safetensors', 'a blue square');
    useImagegenStore.getState().completeGeneration('gen_live', [{ file_id: STORED_PNG.id, width: 512, height: 512, index: 0 }], 42, 1.5);

    mockApiFetch.mockResolvedValue([STORED_PNG]);
    await useImagegenStore.getState().restoreGenerations();

    expect(useImagegenStore.getState().generations.size).toBe(1);
  });
});

describe('P0-471 — the thumbnail renders the image, not a drawing of one', () => {
  beforeEach(() => {
    useImagegenStore.getState().reset();
    vi.clearAllMocks();
    mockGetBackendUrlAsync.mockResolvedValue('http://127.0.0.1:8787');
    mockApiFetch.mockResolvedValue([]);
  });

  it('puts a real <img> on screen for a completed generation', async () => {
    useImagegenStore.getState().startGeneration('gen_1', 'comfyui', 'm.safetensors', 'a small blue square, rr52a probe');
    useImagegenStore.getState().completeGeneration(
      'gen_1',
      [{ file_id: STORED_PNG.id, width: 512, height: 512, index: 0 }],
      42,
      1.5,
    );

    render(<ImagegenPromptPanel />);

    // THE MEASUREMENT 52A TOOK, inverted: it queried the whole document for
    // `img` and got zero for 180 seconds over a real PNG.
    const img = await screen.findByTestId('authimg');
    expect(img.getAttribute('src')).toBe(`/v1/files/${STORED_PNG.id}`);
  });

  it('gives the gallery opener an accessible name', async () => {
    useImagegenStore.getState().startGeneration('gen_1', 'comfyui', 'm.safetensors', 'a small blue square');
    useImagegenStore.getState().completeGeneration('gen_1', [{ file_id: STORED_PNG.id, width: 512, height: 512, index: 0 }], 42, 1.5);

    render(<ImagegenPromptPanel />);

    // 52A: "no control matching a generation card, a gallery, or 'Select image
    // N' was present". The control WAS present; it had no name, only a `title`.
    // An unnameable control is an unreachable one for a driver and for a
    // screen reader alike.
    const opener = await screen.findByRole('button', { name: /Open generated image/i });
    expect(opener).toBeTruthy();
  });

  it('asks the file store once, on open', async () => {
    render(<ImagegenPromptPanel />);
    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith('/v1/files', expect.objectContaining({ method: 'GET' }));
    });
  });
});
