// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-1621 — ONE FACT, TWO PLACES, AND THE COPY IS THE ONE THE BUTTON READ.
 *
 * `imagegen-prompt-panel.tsx:97` held
 *
 *     const [isGenerating, setIsGenerating] = useState(false);
 *
 * which is a second statement of `generation.status === 'generating'` — a fact
 * the store already owns and that the gallery, the history thumbnails and the
 * progress bar all read from there.
 *
 * The two statements disagree the moment the component instance changes.
 * `content-panel.tsx` renders this panel with no `key` and unmounts it when
 * another content type takes the panel, so the sequence below — press
 * Generate, open something else in the panel, come back while the job is still
 * running — produced a fresh `useState(false)` and **Generate enabled over a
 * running generation**. Pressing it again posts a second generation the user
 * did not know they were starting.
 *
 * This is the class waves 57 and 58 were about, one file over from the one
 * where `imageGenEnabled` was settled; the lane that fixed that neighbour named
 * this instance and left it.
 *
 * THE TEST DRIVES THE REAL `ContentPanel`, for the reason
 * `p0-1300-the-panel-receives-what-imagine-carried.test.tsx` gives at length:
 * the missing `key`, and therefore the unmount, is a property of THAT file. A
 * harness that renders `ImagegenPromptPanel` directly never unmounts it and
 * would pass against the defect.
 *
 * THE SECOND HALF, which is why the fix is not simply "read the store": the
 * store learns of a generation on the SSE `imagegen_start` event, so there is a
 * window between the press and the acknowledgement in which the store knows of
 * no generation at all. A store-only derivation leaves Generate enabled across
 * that window — an eviction double-submit traded for a double-click one — so
 * the last test here holds the window shut too.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';

const { mockApiFetch, mockApiFetchRaw } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockApiFetchRaw: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: mockApiFetchRaw,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
  };
});

vi.mock('@/components/authenticated-image', () => ({
  AuthenticatedImage: ({ src, alt }: { src: string; alt: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} data-testid="authimg" />
  ),
}));

import { ContentPanel } from '../content-panel';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useImagegenStore } from '@/stores/imagegenStore';

/** The button, by testid — P3-19: its LABEL changes when it is pressed. */
function generateButton(): HTMLButtonElement {
  return screen.getByTestId('imagegen-generate') as HTMLButtonElement;
}

const COMFYUI_UP = {
  provider: 'comfyui',
  available: true,
  url: 'http://127.0.0.1:8188',
  current_model: 'sd_xl_base_1.0',
  models: [{ name: 'sd_xl_base_1.0', filename: 'sd_xl_base_1.0.safetensors', type: 'checkpoint' }],
};

/**
 * A backend that really can generate, so `providerAvailable` is true.
 *
 * It answers the panel's OWN `fetchProviders` call rather than being poked into
 * the store: the panel fetches on mount, and a store seeded behind its back is
 * overwritten by that fetch a tick later — which is how the first draft of this
 * file measured a disabled button and blamed the fix.
 */
function providerIsUp(): void {
  mockApiFetch.mockResolvedValue({ providers: [COMFYUI_UP] });
}

async function openPanelWithPrompt(): Promise<void> {
  await act(async () => {
    useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a red fox in snow' });
  });
}

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetch.mockResolvedValue({});
  mockApiFetchRaw.mockReset();
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  useImagegenStore.getState().reset();
});

afterEach(() => {
  cleanup();
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  useImagegenStore.getState().reset();
});

describe('P0-1621 — Generate reads the running job from the store, not from its own memory', () => {
  it('is enabled when nothing is running — the control case', async () => {
    providerIsUp();
    await openPanelWithPrompt();
    await act(async () => {
      render(<ContentPanel />);
    });

    expect(generateButton().disabled).toBe(false);
  });

  it('is disabled while the store says a generation is running', async () => {
    providerIsUp();
    await openPanelWithPrompt();
    await act(async () => {
      render(<ContentPanel />);
    });

    await act(async () => {
      useImagegenStore.getState().startGeneration('gen_1', 'comfyui', 'sd_xl_base_1.0', 'a red fox in snow');
    });

    expect(useImagegenStore.getState().generations.get('gen_1')!.status).toBe('generating');
    expect(generateButton().disabled).toBe(true);
  });

  it('REGRESSION: stays disabled after the panel is evicted and re-opened mid-generation', async () => {
    providerIsUp();
    await openPanelWithPrompt();
    await act(async () => {
      render(<ContentPanel />);
    });

    await act(async () => {
      useImagegenStore.getState().startGeneration('gen_1', 'comfyui', 'sd_xl_base_1.0', 'a red fox in snow');
    });
    expect(generateButton().disabled).toBe(true);

    // Something else takes the content panel. This UNMOUNTS the image panel —
    // the whole mechanism of the defect.
    await act(async () => {
      useContentPanelStore.getState().open('code', { code: 'print(1)', language: 'python' });
    });
    expect(screen.queryByTestId('imagegen-generate')).toBeNull();

    // The job is still running; the user comes back to watch it.
    await openPanelWithPrompt();

    expect(useImagegenStore.getState().generations.get('gen_1')!.status).toBe('generating');
    expect(
      generateButton().disabled,
      'a fresh component instance forgot that a generation is running, and offers ' +
        'to start a second one over it',
    ).toBe(true);
  });

  it('is enabled again once the generation completes', async () => {
    providerIsUp();
    await openPanelWithPrompt();
    await act(async () => {
      render(<ContentPanel />);
    });

    await act(async () => {
      useImagegenStore.getState().startGeneration('gen_1', 'comfyui', 'sd_xl_base_1.0', 'a red fox in snow');
    });
    expect(generateButton().disabled).toBe(true);

    await act(async () => {
      useImagegenStore
        .getState()
        .completeGeneration('gen_1', [{ file_id: 'file_a', width: 512, height: 512, index: 0 }], 99, 1200);
    });

    expect(generateButton().disabled).toBe(false);
  });

  it('closes the pre-acknowledgement window too: disabled from the press, before the server names the job', async () => {
    providerIsUp();
    await openPanelWithPrompt();
    await act(async () => {
      render(<ContentPanel />);
    });

    // A request that is sent and never answered. The store has no generation
    // for it, by construction — which is exactly the state a store-only
    // derivation reads as "nothing is running".
    let release: (() => void) | undefined;
    mockApiFetchRaw.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ ok: true, body: null }); }),
    );

    await act(async () => {
      fireEvent.click(generateButton());
    });

    expect(useImagegenStore.getState().activeGenerationId).toBeNull();
    expect(
      generateButton().disabled,
      'Generate is pressable again while its own request is still in flight',
    ).toBe(true);

    await act(async () => {
      release?.();
      await Promise.resolve();
    });
  });
});
