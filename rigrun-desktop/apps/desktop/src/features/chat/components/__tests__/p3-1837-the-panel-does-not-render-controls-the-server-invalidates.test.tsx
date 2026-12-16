// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1837 -- THE IMAGE GENERATOR RENDERED 25 LIVE CONTROLS OVER A
// CAPABILITY THE SERVER REFUSES WITH A TERMINAL 501.
//
// Resolution, Steps, CFG, Seed, Sampler, Model and Batch Size were all
// interactive; `Model` read "No models available from selected provider" and
// still opened. Exactly one control in the panel honoured `providerAvailable`
// -- the Generate button, which the row credits explicitly: honestly
// `disabled`, opacity 0.4, cursor not-allowed. So the panel disagreed with
// itself, and the half that was right was the half nobody reaches first.
//
// The fix is a single `<fieldset disabled>` rather than twenty-five `disabled=`
// props, and that choice is the point: twenty-five copies of one condition is
// the duplicate-implementation class in a UI costume, and a control added to
// that section next month would have been born live the same way these were.
// HTML disables every form control inside a disabled fieldset, so the new
// control inherits the panel's honesty instead of having to be told.
//
// WHAT THIS FILE DOES NOT COVER, from the same row, because they are defects
// in the store rather than in this panel's layout:
//   * the ~9-probe burst of the same terminal 501 when the panel opens
//     (idle rate afterwards measured at 0 in 10s);
//   * the co-occurring React "Cannot update a component while rendering a
//     different component" warning;
//   * the notice still being a paragraph in the middle of the panel rather
//     than BEING the panel.
// Naming them here is deliberate: a fix that closes three doors of five while
// looking like it closed all five is the February remediation record's mistake.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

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

const COMFYUI_UP = {
  provider: 'comfyui',
  available: true,
  url: 'http://127.0.0.1:8188',
  current_model: 'sd_xl_base_1.0',
  models: [{ name: 'sd_xl_base_1.0', filename: 'sd_xl_base_1.0.safetensors', type: 'checkpoint' }],
};

const COMFYUI_DOWN = {
  provider: 'comfyui',
  available: false,
  url: 'http://127.0.0.1:8188',
  current_model: '',
  models: [],
};

function providersAre(...providers: unknown[]): void {
  mockApiFetch.mockResolvedValue({ providers });
}

async function openPanel(): Promise<void> {
  await act(async () => {
    useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a red fox in snow' });
  });
}

async function mount(): Promise<void> {
  await act(async () => {
    render(<ContentPanel />);
  });
}

function parameterBlock(): HTMLFieldSetElement {
  return screen.getByTestId('imagegen-parameters') as HTMLFieldSetElement;
}

/** Every control a person could operate inside the parameter block. */
function parameterControls(): HTMLElement[] {
  return Array.from(
    parameterBlock().querySelectorAll<HTMLElement>('button, input, select, textarea'),
  );
}

/**
 * Whether a control is ACTUALLY disabled, which is not what `.disabled` says.
 *
 * `HTMLButtonElement.disabled` reflects the content ATTRIBUTE, so a button
 * inside a disabled `<fieldset>` reports `false` while being completely
 * inert -- in jsdom and in every browser. Reading `.disabled` here would have
 * reported this fix broken; the first draft of this file did exactly that.
 * `:disabled` is the selector that matches "actually disabled" per the HTML
 * standard, and it is what a stylesheet and an assistive technology both see.
 */
function isActuallyDisabled(el: HTMLElement): boolean {
  return el.matches(':disabled');
}

/** The behavioural check the selector above stands in for. */
function acceptsAClick(el: HTMLElement): boolean {
  let fired = 0;
  const count = () => { fired += 1; };
  el.addEventListener('click', count);
  try {
    el.click();
  } finally {
    el.removeEventListener('click', count);
  }
  return fired > 0;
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

describe('P3-1837 -- the panel does not render controls the server invalidates', () => {
  it('CALIBRATION: with a provider up, every parameter control is operable', async () => {
    // First, and not last. A gate that asserts "disabled" can pass by finding
    // nothing at all, and this panel's controls are reached through a store
    // fetch that a wrong mock would leave empty. This arm establishes both that
    // the controls exist and that the block does not disable them wrongly.
    providersAre(COMFYUI_UP);
    await openPanel();
    await mount();

    const controls = parameterControls();
    expect(
      controls.length,
      'no parameter controls rendered at all, so the disabled arm below would pass vacuously',
    ).toBeGreaterThan(10);
    expect(parameterBlock().disabled).toBe(false);
    expect(controls.filter(isActuallyDisabled)).toEqual([]);
    // And the calibration that matters: at least one of them really takes a
    // click, so "no live controls" in the next arm is a change of state rather
    // than a property of the harness.
    expect(controls.some(acceptsAClick)).toBe(true);
  });

  it('with no provider, the whole parameter block is disabled -- not just Generate', async () => {
    providersAre(COMFYUI_DOWN);
    await openPanel();
    await mount();

    const controls = parameterControls();
    expect(controls.length, 'the parameter block vanished rather than being disabled')
      .toBeGreaterThan(10);

    // THE FINDING IN ONE ASSERTION. Before the fix this list was every control
    // in the block: Resolution, Steps, CFG, Seed, Sampler, Model, Batch Size.
    const live = controls.filter((c) => !isActuallyDisabled(c));
    expect(
      live.map((c) => c.getAttribute('aria-label') ?? c.getAttribute('id') ?? c.tagName),
      'these controls are operable over a capability the server refuses with a terminal '
        + '501. The user can set a sampler and a seed for a generation that cannot happen.',
    ).toEqual([]);

    // Behaviour, not only the selector: nothing in the block answers a click.
    expect(controls.filter(acceptsAClick)).toEqual([]);
  });

  it('the Generate button was already honest, and still is', async () => {
    // The row credits this explicitly. A fix that made the panel consistent by
    // making Generate LIVE would satisfy "one condition, one place" and be the
    // wrong direction, so the credited behaviour is pinned rather than assumed.
    providersAre(COMFYUI_DOWN);
    await openPanel();
    await mount();

    const generate = screen.getByTestId('imagegen-generate') as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
  });

  it('the panel still shows the server\u2019s own explanation while the controls are off', async () => {
    // The other half of the acceptance: "when the server writes the honest
    // sentence, the panel's job is to show it". Disabling the controls without
    // showing the reason would be a quieter version of the same defect.
    providersAre(COMFYUI_DOWN);
    await openPanel();
    await mount();

    expect(screen.getByText(/Image generation needs an image server\./)).toBeTruthy();
  });
});
