// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1302 — the gallery printed the store's DEFAULTS as the
 * parameters that produced a picture it found on disk.
 *
 * WHAT WAS WRONG, MEASURED
 * ------------------------
 * `imagegenStore.restoreGenerations` rebuilds a generation from
 * `GET /v1/files`, and its own comment is explicit about the limit:
 *
 *     What a restored Generation deliberately does NOT claim: its prompt, its
 *     seed, its sampler, its step count or its dimensions.
 *
 * `Generation.request` is not optional, so the restore fills it with
 * `DEFAULT_GENERATION_PARAMS` — and `content-panel-imagegen-gallery.tsx`
 * printed that filler into an info sidebar as fact: `Sampler euler_a`,
 * `Steps 30`, `CFG Scale 7`, `Size 0x0`, `Seed random`, `Provider ComfyUI`,
 * beside a real image. The `restored` flag, declared for exactly this, was
 * read NOWHERE in that file.
 *
 * P0-471 hardened the THUMBNAIL — "0x0 over a picture that plainly has a size
 * is a measurement claim the product cannot back" — and left the sidebar the
 * thumbnail opens making the same claim in seven more fields. This is the
 * other half of that fix.
 *
 * WHY IT IS A TRUTH DEFECT AND NOT A COSMETIC ONE. The 2026-09-15 audit named
 * the provenance discipline (estimated / measured on your hardware / measured
 * elsewhere) one of the three best things in the product. Defaults printed as
 * measurements is that discipline inverted, on the one surface where a user is
 * asking how a picture was made.
 *
 * THIS TEST DRIVES THE REAL RESTORE PATH, not a hand-built fixture. A fixture
 * could assert the panel behaves when handed `restored: true`; only the real
 * path proves the values the panel was printing were the store's defaults.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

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

// AuthenticatedImage fetches bytes with a bearer token; P0-241 owns that.
vi.mock('@/components/authenticated-image', () => ({
  AuthenticatedImage: ({ src, alt, className }: { src: string; alt: string; className?: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} className={className} data-testid="authimg" />
  ),
}));

import { useImagegenStore, type Generation } from '@/stores/imagegenStore';
import { ContentPanelImagegenGallery } from '../content-panel-imagegen-gallery';

/** One row of `GET /v1/files`, exactly the shape the handler writes. */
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

/** A generation this session actually watched happen, for the control case. */
const LIVE: Generation = {
  id: 'gen-live',
  request: {
    prompt: 'a red fox in snow',
    negative_prompt: '',
    width: 768,
    height: 768,
    steps: 24,
    cfg_scale: 6.5,
    seed: 4242,
    sampler: 'dpm++_2m',
    model: 'sd_xl_base_1.0',
    batch_size: 1,
    provider: 'sdwebui',
  },
  status: 'complete',
  progress: 1,
  currentStep: 24,
  totalSteps: 24,
  images: [{ file_id: 'file_live', width: 768, height: 768, index: 0 }],
  seed: 4242,
  duration: 8100,
  error: null,
  createdAt: Date.now(),
};

/** The exact strings the panel printed over a restored image. */
const FABRICATIONS = ['euler_a', 'Sampler', 'CFG Scale', '0x0', 'ComfyUI'];

async function restoreOne(): Promise<string> {
  mockApiFetch.mockResolvedValueOnce([STORED_PNG]);
  await useImagegenStore.getState().restoreGenerations();
  const id = `restored:${STORED_PNG.id}`;
  const gen = useImagegenStore.getState().generations.get(id);
  expect(gen, 'the real restore path produced no generation').toBeTruthy();
  expect(gen!.restored).toBe(true);
  return id;
}

describe('P0-1302 — a restored image states no parameters it does not have', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockApiFetch.mockResolvedValue({});
    useImagegenStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useImagegenStore.getState().reset();
  });

  it('the restore really does fill `request` with the store defaults — the reason this matters', async () => {
    const id = await restoreOne();
    const gen = useImagegenStore.getState().generations.get(id)!;

    // Not an assumption: these ARE the values the panel used to print as the
    // parameters of a picture the product found on disk.
    expect(gen.request.sampler).toBe('euler_a');
    expect(gen.request.steps).toBe(30);
    expect(gen.request.cfg_scale).toBe(7);
    expect(gen.request.width).toBe(0);
    expect(gen.request.height).toBe(0);
    expect(gen.seed).toBeNull();
  });

  it('prints none of them, and says what it does know instead', async () => {
    const id = await restoreOne();

    render(<ContentPanelImagegenGallery data={{ generationId: id }} />);
    await waitFor(() => {
      expect(screen.getAllByTestId('authimg').length).toBeGreaterThan(0);
    });

    const text = document.body.textContent ?? '';
    for (const fabricated of FABRICATIONS) {
      expect(text, `still printing "${fabricated}" for a restored image`).not.toContain(fabricated);
    }
    // And it is not silent about the gap — this product's refusals name what
    // is known and what is not.
    expect(text).toContain('Found on disk');
    expect(text).toContain('not the prompt');
    // The one thing the file store genuinely knows about it.
    expect(text).toContain(STORED_PNG.original_filename);
  });

  it('still prints the real parameters of a generation it watched happen', async () => {
    useImagegenStore.setState({
      generations: new Map([[LIVE.id, LIVE]]),
      activeGenerationId: LIVE.id,
    });

    render(<ContentPanelImagegenGallery data={{ generationId: LIVE.id }} />);
    await waitFor(() => {
      expect(screen.getAllByTestId('authimg').length).toBeGreaterThan(0);
    });

    const text = document.body.textContent ?? '';
    expect(text).toContain('a red fox in snow');
    expect(text).toContain('dpm++_2m');
    expect(text).toContain('768x768');
    expect(text).toContain('4242');
    expect(text).not.toContain('Found on disk');
  });
});
