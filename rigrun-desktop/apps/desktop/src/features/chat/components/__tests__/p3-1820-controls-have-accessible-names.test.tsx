// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-1820 — CONTROLS WITH NO ACCESSIBLE NAME, IN THE IMAGE GEN PANEL.
 *
 * Seven controls on one panel were labelled by text that was not attached to
 * them: `<label>Sampler</label>` with no `htmlFor`, beside a `<select>` with no
 * `id` and no `aria-label`. To the accessibility tree that label is decoration.
 * A screen reader announced "combobox, euler_a" and never said what it chooses.
 *
 * HOW THIS WAS FOUND, and why it is filed rather than worked around: the
 * P0-1300 harness needed the sampler dropdown, could not name it, and found it
 * by scanning every `<select>` on the page for one whose options contain
 * `euler_a` — with a comment saying so. A test that quietly copes teaches the
 * next reader that the markup is fine. That helper is replaced by the role
 * query in the same commit as this file.
 *
 * TWO MORE were pick-one-of-N groups rendered as plain `<button>`s (Resolution,
 * Batch Size): the chosen member was signalled by colour and a border, so
 * nothing in the tree said which one holds. Same shape as P3-1005 on onboarding
 * step 4, which is fixed in `src/app/__tests__/p3-1821-*`.
 *
 * EVERY ASSERTION BELOW IS THE ROLE QUERY THAT THREW BEFORE THE FIX. Reading
 * the markup and agreeing it looks right is what let this ship; `getByRole`
 * with a name is the only thing that asks the accessibility tree the question a
 * screen reader asks it.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: vi.fn().mockResolvedValue({ ok: true, body: null }),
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

async function openPanel(): Promise<void> {
  await act(async () => {
    useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a red fox' });
  });
  await act(async () => {
    render(<ContentPanel />);
  });
}

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetch.mockResolvedValue({ providers: [COMFYUI_UP] });
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  useImagegenStore.getState().reset();
});

afterEach(() => {
  cleanup();
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  useImagegenStore.getState().reset();
});

describe('P3-1820 — the Image Gen panel names its controls', () => {
  it('the sampler dropdown can be found by the name printed above it', async () => {
    await openPanel();

    // This is verbatim the query that threw: "Unable to find an accessible
    // element with the role "combobox" and name `/sampler/i`".
    const sampler = screen.getByRole('combobox', { name: /sampler/i }) as HTMLSelectElement;
    expect(Array.from(sampler.options).map((o) => o.value)).toContain('euler_a');
  });

  it('the model dropdown too, when there is a model list to choose from', async () => {
    await openPanel();

    const model = screen.getByRole('combobox', { name: /^model$/i }) as HTMLSelectElement;
    expect(Array.from(model.options).map((o) => o.value)).toContain('sd_xl_base_1.0');
  });

  it('Steps and CFG Scale are sliders with names, not anonymous ranges', async () => {
    await openPanel();

    const steps = screen.getByRole('slider', { name: /steps/i }) as HTMLInputElement;
    const cfg = screen.getByRole('slider', { name: /cfg scale/i }) as HTMLInputElement;
    expect(steps.type).toBe('range');
    expect(cfg.type).toBe('range');
    // Two sliders, two distinct ids — a shared id would name both and change
    // the wrong one.
    expect(steps.id).not.toBe(cfg.id);
    expect(steps.id).not.toBe('');
  });

  it('the seed field is reachable by its name', async () => {
    await openPanel();

    const seed = screen.getByRole('spinbutton', { name: /seed/i }) as HTMLInputElement;
    expect(seed.type).toBe('number');
  });

  it('Resolution is a named group whose members say which one is chosen', async () => {
    await openPanel();

    const group = screen.getByRole('radiogroup', { name: /resolution/i });
    const options = screen.getAllByRole('radio', { name: /^\d+ x \d+$/ });
    expect(options.length).toBe(5);
    expect(options.every((o) => group.contains(o))).toBe(true);

    const checked = options.filter((o) => o.getAttribute('aria-checked') === 'true');
    expect(
      checked.length,
      'exactly one resolution is in force and the tree must say which',
    ).toBe(1);
    expect(checked[0].textContent).toContain('512 x 512');
  });

  it('Batch Size is too', async () => {
    await openPanel();

    const group = screen.getByRole('radiogroup', { name: /batch size/i });
    const options = screen.getAllByRole('radio', { name: /^[1-4]$/ });
    expect(options.length).toBe(4);
    expect(options.every((o) => group.contains(o))).toBe(true);
    expect(options.filter((o) => o.getAttribute('aria-checked') === 'true').length).toBe(1);
  });

  it('no control in the panel is a select or range with no name at all', async () => {
    await openPanel();

    // The general form of the defect, so a control added later is caught even
    // though no test names it. Anything focusable that CHOOSES a value must be
    // findable by a name.
    const unnamed: string[] = [];
    for (const el of Array.from(document.querySelectorAll('select, input[type=range], input[type=number]'))) {
      const id = el.getAttribute('id');
      const labelled =
        (id && document.querySelector(`label[for="${id}"]`)) ||
        el.getAttribute('aria-label') ||
        el.getAttribute('aria-labelledby');
      if (!labelled) unnamed.push(el.outerHTML.slice(0, 120));
    }
    expect(unnamed, 'controls with no accessible name').toEqual([]);
  });
});
