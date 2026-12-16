// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2603 — a listbox with no arrow keys
// ---------------------------------------------------------------------------
//
// What the markup promised and what the code did were two different things.
// `<ul role="listbox">` with `<li role="option" aria-selected>` is announced by
// every screen reader as a list of N items whose arrow keys move the selection.
// `model-selector.tsx` handled `Enter` and `Space` and nothing else, and put
// `tabIndex={0}` on EVERY option — so the only way through eight models was
// eight presses of Tab, and the only way back was eight of Shift+Tab, after
// which Tab left the menu entirely from wherever you happened to be.
//
// Open WebUI's hand-rolled `Selector.svelte:1084-1177` does this correctly
// without a component library, so it is not the price of avoiding Radix.
//
// THESE TESTS DRIVE KEYS AT THE ELEMENT THAT HAS FOCUS. They never call a
// handler and never dispatch a synthetic keydown at the list container —
// [[P0-283]] records what that hides: a menu whose `onKeyDown` sat on a div
// nothing ever focused passed every test it had and was dead in the product.
//
// MEASURED against the code before this change: 7 failed, 2 passed.
//   FAIL  opens with focus on an option          (focus stayed on the trigger)
//   FAIL  ArrowDown / ArrowUp / wrap / Home+End  (focus never moved at all)
//   FAIL  keeps exactly one tab stop             (all five options were 0)
//   FAIL  returns focus to the trigger on close  (focus fell to <body>)
//   PASS  selects the focused option with Enter  } the positive controls: this
//   PASS  selects the focused option with Space  } did not buy the arrow keys
//                                                } by breaking activation.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// P0-218's rule: spread the real module and override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: () => undefined,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';

function localModel(name: string) {
  return {
    name,
    size: 4_000_000_000,
    size_human: '4.0 GB',
    digest: `sha256-${name}`,
    modified_at: '2026-01-01T00:00:00Z',
  };
}

/** Four installed models, so "Auto" plus four options: five in the listbox. */
const FOUR_MODELS = ['gemma4:e4b', 'qwen3:8b', 'llama4:8b', 'phi5:mini'].map(localModel);

function optionElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
}

async function openTheMenu(value = 'auto', onChange: (id: string) => void = () => {}) {
  const user = userEvent.setup();
  render(<ModelSelector value={value} onChange={onChange} />);
  const trigger = document.querySelector('button') as HTMLElement;
  // Keyboard, not a click: this is the path the row is about.
  await act(async () => {
    trigger.focus();
  });
  await user.keyboard('{Enter}');
  // The open effect focuses an option on the next animation frame.
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
  return { user, trigger };
}

describe('P0-2603 — the model listbox is operable with the arrow keys', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).rigrun = {
      preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    };
    useModelStore.setState({
      localModels: FOUR_MODELS,
      cloudModels: [],
      favoritedCloudModels: [],
      loadingLocal: false,
      loadingCloud: false,
      localError: null,
      servedModel: null,
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('opens with focus on an option rather than leaving it on the trigger', async () => {
    await openTheMenu();
    const options = optionElements();
    expect(options.length).toBe(5);
    expect(options).toContain(document.activeElement as HTMLElement);
  });

  it('moves down the list with ArrowDown', async () => {
    const { user } = await openTheMenu();
    const options = optionElements();
    const start = options.indexOf(document.activeElement as HTMLElement);

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[start + 1]);

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[start + 2]);
  });

  it('moves back up with ArrowUp', async () => {
    const { user } = await openTheMenu();
    const options = optionElements();

    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
    const start = 0; // "auto" is selected, and it is the first option
    expect(document.activeElement).toBe(options[start + 1]);
  });

  it('wraps at both ends, so the list has no dead press', async () => {
    const { user } = await openTheMenu();
    const options = optionElements();

    // Up from the first option lands on the last.
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(options[options.length - 1]);
    // ...and down from the last comes back to the first.
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[0]);
  });

  it('answers Home and End', async () => {
    const { user } = await openTheMenu();
    const options = optionElements();

    await user.keyboard('{End}');
    expect(document.activeElement).toBe(options[options.length - 1]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(options[0]);
  });

  // The roving tab stop is the other half of the fix and the reason the arrows
  // are worth having: with `tabIndex={0}` on every option, Tab walked the list
  // one model at a time whether the arrows worked or not.
  it('keeps exactly one tab stop in the list, and it follows focus', async () => {
    const { user } = await openTheMenu();
    const options = optionElements();

    const tabbable = () => optionElements().filter((el) => el.getAttribute('tabindex') === '0');
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toBe(document.activeElement);

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toBe(document.activeElement);
    expect(tabbable()[0]).toBe(options[2]);
  });

  it('returns focus to the trigger when the menu closes, instead of dropping it on the body', async () => {
    const onChange = vi.fn();
    const { user, trigger } = await openTheMenu('auto', onChange);

    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(trigger);
  });

  // POSITIVE CONTROLS — the operability that already existed still exists.
  //
  // These two reach the option by focusing it directly rather than by arrowing
  // to it, because the point of a positive control is that it passes BEFORE
  // and after. Focusing an option was the only way to reach one under the old
  // code (Tab, N times); the assertion is about what the key does once you are
  // there, and that half was never broken.
  it('selects the focused option with Enter', async () => {
    const onChange = vi.fn();
    const { user, options } = await openAndFocusOption(1, onChange);
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('local/gemma4:e4b');
    expect(options[1].getAttribute('role')).toBe('option');
  });

  it('selects the focused option with Space', async () => {
    const onChange = vi.fn();
    const { user } = await openAndFocusOption(2, onChange);
    await user.keyboard(' ');
    expect(onChange).toHaveBeenCalledWith('local/qwen3:8b');
  });
});

/**
 * Open the menu with the mouse and put focus on option `index` directly. No
 * arrow key is involved, so this drives the same path on the code before this
 * change as on the code after it.
 */
async function openAndFocusOption(index: number, onChange: (id: string) => void) {
  const user = userEvent.setup();
  render(<ModelSelector value="auto" onChange={onChange} />);
  await user.click(document.querySelector('button') as HTMLElement);
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
  const options = optionElements();
  await act(async () => {
    options[index].focus();
  });
  return { user, options };
}
