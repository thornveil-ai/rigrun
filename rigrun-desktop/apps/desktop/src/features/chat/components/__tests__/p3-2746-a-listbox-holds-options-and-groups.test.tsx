// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2746 — `<ul role="listbox">` contains only options and groups.
 *
 * IT CONTAINED SIX CHILDREN THAT ARE NEITHER: a loading row, an empty-state
 * row carrying its own buttons, two `aria-hidden` group headers, and an `<li>`
 * wrapping a four-button `role="radiogroup"`. ARIA requires the children of a
 * listbox to be `option` or `group`, and a screen reader computes its item
 * count and its "5 of 12" position announcements from exactly that membership
 * — so every position this menu announced was measured over a list whose
 * markup misdescribed it.
 *
 * [[P0-2744]] worked around it instead of fixing it: the option list is read
 * from the DOM by `[role="option"]`, and keys raised inside the radiogroup are
 * left to the radiogroup. Both are still true and are now belt and braces.
 *
 * THE FIX IS THE ROW'S OWN TWO SUGGESTIONS, TAKEN TOGETHER. The depth control
 * and the empty state move OUT of the list, below it, beside "Manage
 * models..."; the group headers become real `role="group"` elements wrapping
 * their own options. Neither alone is enough — a group cannot contain a
 * radiogroup either.
 *
 * WHAT THIS CANNOT SEE: jsdom is not a screen reader, so "NVDA now says 3 of
 * 5" is not measured. What is measured is the membership the announcement is
 * computed FROM, which is the thing that was wrong.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
      throw new Error('P3-2746: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';

/** Roles a listbox child is permitted to have. */
const ALLOWED = new Set(['option', 'group']);

function localModel(name: string) {
  return {
    name,
    size: 4_000_000_000,
    size_human: '4.0 GB',
    digest: `sha256-${name}`,
    modified_at: '2026-01-01T00:00:00Z',
  };
}

/**
 * Both groups populated on purpose: the row is about the SECTIONING, and a
 * fixture with only local models would never render the second group.
 */
const LOCAL = ['gemma4:e4b', 'qwen3:8b'].map(localModel);
const CLOUD = [
  { id: 'anthropic/claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', free: false },
  { id: 'openai/gpt-4o', name: 'GPT-4o', free: false },
];

async function openMenu(): Promise<HTMLElement> {
  render(<ModelSelector value="auto" onChange={() => {}} />);
  const trigger = document.querySelector('button') as HTMLElement;
  const user = userEvent.setup();
  await act(async () => {
    trigger.focus();
  });
  await user.keyboard('{Enter}');
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
  const list = document.querySelector<HTMLElement>('[role="listbox"]');
  expect(list, 'the model menu did not open, so nothing was checked').toBeTruthy();
  return list as HTMLElement;
}

beforeEach(() => {
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
  };
  useModelStore.setState({
    localModels: LOCAL,
    cloudModels: CLOUD,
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

describe('P3-2746 — the listbox membership is what it claims', () => {
  it('every direct child of the listbox is an option or a group', async () => {
    const list = await openMenu();
    const children = Array.from(list.children);
    expect(children.length, 'the listbox rendered no children at all').toBeGreaterThan(0);

    for (const child of children) {
      const role = child.getAttribute('role');
      expect(
        role && ALLOWED.has(role),
        `a ${child.tagName.toLowerCase()} with role=${role ?? 'null'} is a direct child of the listbox: "${(child.textContent ?? '').slice(0, 60)}". A screen reader counts it as an item.`,
      ).toBe(true);
    }
  });

  it('every group names itself, because that is the only thing a group announces', async () => {
    const list = await openMenu();
    for (const group of Array.from(list.querySelectorAll('[role="group"]'))) {
      expect(
        group.getAttribute('aria-label') || group.getAttribute('aria-labelledby'),
        'a group inside the listbox has no accessible name, so it sections the list into anonymous halves',
      ).toBeTruthy();
    }
  });

  it('the thinking radiogroup is no longer inside the listbox', async () => {
    const list = await openMenu();
    const radiogroup = document.querySelector('[role="radiogroup"]');
    expect(radiogroup, 'the thinking control disappeared entirely; it was meant to move, not to go').toBeTruthy();
    expect(
      list.contains(radiogroup),
      'a radiogroup is still a descendant of the listbox; it is neither an option nor a group and its four buttons are not list items',
    ).toBe(false);
  });

  it('no option contains a button, because an option is not a container for controls', async () => {
    const list = await openMenu();
    for (const option of Array.from(list.querySelectorAll('[role="option"]'))) {
      expect(
        option.querySelectorAll('button').length,
        `an option carries ${option.querySelectorAll('button').length} button(s): "${(option.textContent ?? '').slice(0, 40)}"`,
      ).toBe(0);
    }
  });

  it('the options are still reachable by the selector the keyboard model uses', async () => {
    // P0-2744 reads the option list from the DOM. Nesting them inside groups
    // must not break that, and a descendant query is why it does not.
    const list = await openMenu();
    expect(list.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  });
});
