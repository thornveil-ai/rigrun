// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1300, the receiving half — BY SIGHT, in the real panel.
 *
 * `p0-1300-imagine-delivers-or-keeps-the-words.test.tsx` proves the composer
 * hands the words to `contentPanelStore`. That is only half a delivery, and
 * the half that was broken is this one: the panel READ the prop once.
 *
 *     const [prompt, setPrompt] = useState(data?.prefillPrompt ?? '');
 *
 * `useState` seeds on the first commit and ignores every later prop, and
 * `content-panel.tsx` renders `<ImagegenPromptPanel>` with no `key`. So the
 * seed worked from the gallery — where `contentType` changes and React mounts
 * a fresh element — and silently did NOT work when the Image Generator was
 * already the occupant, which is the only case `/imagine` has once a user has
 * the panel open. The composer cleared itself; the panel kept the old text;
 * nothing said anything.
 *
 * This drives the REAL `ContentPanel`, not a stand-in that renders
 * `ImagegenPromptPanel` directly — the missing `key` is a property of that
 * file, so a harness that mounts the panel itself would pass either way. That
 * is the whole lesson of `scripts/second-front-door-gate.mjs`: a test that
 * cannot see its own defect is worse than none.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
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

/** The one box this feature has. */
function promptBox(): HTMLTextAreaElement {
  return screen.getByLabelText(/prompt/i, { selector: '#imagegen-prompt' }) as HTMLTextAreaElement;
}

/**
 * The sampler dropdown, BY ITS NAME.
 *
 * This used to scan every `<select>` on the page for one whose options contain
 * `euler_a`, because the control had no accessible name: its `<label>` carried
 * no `htmlFor` and the `<select>` no `id` or `aria-label`, so
 * `getByRole('combobox', { name: /sampler/i })` threw. That was recorded here
 * as a finding rather than worked around silently, and P3-1820 fixed it --
 * `apps/desktop/src/features/chat/components/__tests__/p3-1820-controls-have-accessible-names.test.tsx`
 * holds the name in place. The workaround is gone with the defect.
 */
function samplerSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: /sampler/i }) as HTMLSelectElement;
}

describe('P0-1300 — the Image Generator receives what /imagine carried', () => {
  beforeEach(() => {
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
    useImagegenStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
    useImagegenStore.getState().reset();
  });

  it('shows a NEW delivered prompt while it is already the occupant', async () => {
    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a red fox' });
    });
    await act(async () => {
      render(<ContentPanel />);
    });
    expect(promptBox().value).toBe('a red fox');

    // The exact call `/imagine a blue whale` makes with the panel already up.
    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a blue whale' });
    });

    expect(promptBox().value).toBe('a blue whale');
  });

  it('keeps the nine parameters the composer cannot express across a delivery', async () => {
    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a red fox' });
    });
    await act(async () => {
      render(<ContentPanel />);
    });

    // A sampler the user chose. This is the reason the fix is an effect and
    // not a `key`: remounting to deliver a prompt would silently reset it.
    await act(async () => {
      fireEvent.change(samplerSelect(), { target: { value: 'ddim' } });
    });
    expect(samplerSelect().value).toBe('ddim');

    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a blue whale' });
    });

    expect(promptBox().value).toBe('a blue whale');
    expect(samplerSelect().value).toBe('ddim');
  });

  it('an open with no prompt is not a delivery and does not discard what is typed', async () => {
    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', { prefillPrompt: 'a red fox' });
    });
    await act(async () => {
      render(<ContentPanel />);
    });

    // How the ＋ menu and the gallery's empty state ask for this panel.
    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', {});
    });

    expect(promptBox().value).toBe('a red fox');
  });
});
