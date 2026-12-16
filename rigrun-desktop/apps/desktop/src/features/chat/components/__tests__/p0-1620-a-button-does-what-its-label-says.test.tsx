// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-1620 — "Use as img2img" did not do img2img.
 *
 * WHAT IT DID, verbatim:
 *
 *     const handleUseAsImg2Img = useCallback(() => {
 *       if (!selectedImage || !generation) return;
 *       openPanel('imagegen-prompt', { prefillPrompt: generation.request.prompt });
 *     }, [selectedImage, generation, openPanel]);
 *
 * `GenerationRequest` carries `source_image_path` and `denoising_strength`.
 * This handler set neither, so the selected image never reached the request —
 * the button copied a prompt and nothing else. On a RESTORED generation
 * (P0-471, which knows a file and not a prompt) it copied the empty string, so
 * it opened a blank panel and did nothing at all.
 *
 * Every gate in this repository called it green: it is present, reachable,
 * enabled, focusable, clickable, and it opens the panel it is supposed to open.
 * The only thing wrong with it is the sentence written on it, and no selector
 * asks that.
 *
 * WHY RENAMED AND NOT WIRED. Three measured facts, each pinned below so that a
 * later lane which changes one of them is told to revisit the decision rather
 * than discovering this comment by accident:
 *
 *   1. ComfyUI — the panel's DEFAULT provider — refuses img2img outright in
 *      `go-server/internal/imagegen/comfyui.go`.
 *   2. The only way to name a source image is `SourceImagePath`, which
 *      `sdwebui.go` hands straight to `os.ReadFile`. That is a server-local
 *      filesystem path chosen by the client; the renderer holds a `file_id`.
 *   3. Teaching the renderer to name a source image means a SECOND way of
 *      naming one, which is a new option on a request every provider reads.
 *      Waves 57 and 58 removed two such options.
 *
 * So the control says what it does. The test for the fix is not "the label
 * changed" — it is that the label and the behaviour now describe the same act,
 * and that a control with nothing to do is not rendered at all.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

vi.mock('@/components/authenticated-image', () => ({
  AuthenticatedImage: ({ src, alt, className }: { src: string; alt: string; className?: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} className={className} data-testid="authimg" />
  ),
}));

import { useImagegenStore, type Generation } from '@/stores/imagegenStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { ContentPanelImagegenGallery } from '../content-panel-imagegen-gallery';

// src/features/chat/components/__tests__ -> ... -> rigrun
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..', '..', '..');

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

/** The same generation as the product rebuilds it from `GET /v1/files`. */
const RESTORED: Generation = {
  ...LIVE,
  id: 'restored:file_9e825b9094e05a2d',
  request: { ...LIVE.request, prompt: '', width: 0, height: 0 },
  restored: true,
  restoredFilename: 'gen_196cb08bfbe8feefcc9241ee_0.png',
  seed: null,
  images: [{ file_id: 'file_9e825b9094e05a2d', width: 0, height: 0, index: 0 }],
};

function show(gen: Generation) {
  useImagegenStore.setState({
    generations: new Map([[gen.id, gen]]),
    activeGenerationId: gen.id,
  });
  render(<ContentPanelImagegenGallery data={{ generationId: gen.id }} />);
  return waitFor(() => {
    expect(screen.getAllByTestId('authimg').length).toBeGreaterThan(0);
  });
}

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetch.mockResolvedValue({});
  useImagegenStore.getState().reset();
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
});

afterEach(() => {
  cleanup();
  useImagegenStore.getState().reset();
});

describe('P0-1620 — the gallery names its actions after what they do', () => {
  it('offers no control claiming img2img, because it cannot perform img2img', async () => {
    await show(LIVE);

    expect(
      screen.queryByRole('button', { name: /img2img/i }),
      'a control still names a capability this panel does not invoke',
    ).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(/img2img/i);
  });

  it('the control that IS there delivers exactly what its name promises', async () => {
    await show(LIVE);

    const btn = screen.getByRole('button', { name: /reuse this prompt/i });
    fireEvent.click(btn);

    const panel = useContentPanelStore.getState();
    expect(panel.contentType).toBe('imagegen-prompt');
    expect(panel.contentData).toEqual({ prefillPrompt: 'a red fox in snow' });
  });

  it('delivers no source image, so the name and the payload agree', async () => {
    await show(LIVE);
    fireEvent.click(screen.getByRole('button', { name: /reuse this prompt/i }));

    // The inverse assertion, and the one that would catch a half-wiring: if a
    // later lane makes this button carry an image, it must also stop calling
    // itself "Reuse this prompt". Either state is honest; this pins that they
    // move together.
    const data = (useContentPanelStore.getState().contentData ?? {}) as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(['prefillPrompt']);
  });

  it('is not rendered at all over a restored image, which has no prompt to reuse', async () => {
    await show(RESTORED);

    expect(RESTORED.request.prompt, 'the premise of this test').toBe('');
    expect(
      screen.queryByRole('button', { name: /reuse this prompt/i }),
      'a button whose entire effect would be to copy an empty string',
    ).toBeNull();
    // The rest of the sidebar still works: Download is unconditional.
    expect(screen.getByRole('button', { name: /download/i })).toBeTruthy();
  });

  it('pins fact 1: ComfyUI, this panel default provider, still refuses img2img', () => {
    const src = readFileSync(
      join(REPO_ROOT, 'go-server', 'internal', 'imagegen', 'comfyui.go'),
      'utf8',
    );
    expect(
      /img2img is not yet supported for ComfyUI provider/.test(src),
      'ComfyUI now supports img2img. The rename in P0-1620 rested on it NOT ' +
        'supporting it; revisit whether the gallery should offer img2img rather ' +
        'than deleting this assertion.',
    ).toBe(true);
  });

  it('pins fact 2: the only source-image field is still a server-local path', () => {
    const src = readFileSync(
      join(REPO_ROOT, 'go-server', 'internal', 'imagegen', 'sdwebui.go'),
      'utf8',
    );
    expect(
      /readFileAsBase64\(req\.SourceImagePath\)/.test(src),
      'the source image is no longer named by a client-supplied filesystem ' +
        'path. That was reason 2 of 3 for renaming rather than wiring; revisit.',
    ).toBe(true);
  });
});
