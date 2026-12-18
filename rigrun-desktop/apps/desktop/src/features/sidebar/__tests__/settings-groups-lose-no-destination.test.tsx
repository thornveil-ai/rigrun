// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Grouping the Settings sidebar must not lose a destination.
 *
 * WHY THIS EXISTS. The sidebar used to render `tabs.map(...)` -- every tab, by
 * construction. It now renders group by group, and each group is a FILTER:
 * `tabs.filter((t) => t.group === group.key)`. A tab whose `group` matches no
 * entry in `GROUPS` and is not `null` is in neither pass, so it renders in
 * nowhere -- silently, with no type error, because the value is still a valid
 * string. The panel would still exist, the keyboard handler would still walk
 * the tabs that DID render, and nothing anywhere would say a section of
 * Settings had become unreachable.
 *
 * That is this repository's signature defect wearing a new costume: a feature
 * that is fully built and simply not joined up -- `TruncateForContext`,
 * `CodeModeController` and `loadArtifacts` all shipped with zero callers. The
 * cost of the guard is one render; the cost of the defect is a tab nobody can
 * open.
 *
 * SO THE CHECK IS AGAINST THE PANELS, NOT AGAINST A LIST WRITTEN HERE. A
 * hardcoded list of thirteen labels is a fourteenth copy that goes stale the
 * day a tab is added -- and it would go stale SILENTLY, in the direction that
 * passes. The horizontal bar still renders flat from `tabs`, so it is the
 * unfiltered rendering of the same array: the vertical list must offer exactly
 * what it offers, no more and no less.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getFileApiBase: () => 'http://127.0.0.1:8787/api/v1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsDialog } from '@/features/sidebar/settings-dialog';

/**
 * The two tablists, told apart by orientation.
 *
 * `document.querySelectorAll` rather than `getAllByRole`: the component inlines
 * its own `<style>`, jsdom applies it, and the default window is narrow -- so
 * `.settings-sidebar-nav { display: none }` holds and the vertical list is
 * correctly absent from the accessibility tree while still being in the
 * document and still being the subject here.
 */
function keysIn(orientation: 'vertical' | 'horizontal'): string[] {
  const lists = Array.from(
    document.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Settings sections"]'),
  );
  const found = lists.find((l) => l.getAttribute('aria-orientation') === orientation);
  expect(found, `no ${orientation} tablist rendered, so nothing was checked`).toBeTruthy();
  return Array.from((found as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')).map(
    (t) => t.dataset.tabKey ?? '(no data-tab-key)',
  );
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (q: string) => ({
      matches: false, media: q, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  apiFetchMock.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the grouped Settings sidebar loses no destination', () => {
  it('offers exactly what the flat list offers', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);

    const grouped = keysIn('vertical');
    const flat = keysIn('horizontal');

    // A positive control first. Both readings coming back empty would satisfy
    // any comparison between them, and would mean the dialog rendered nothing.
    expect(flat.length, 'the flat tab bar rendered no tabs at all').toBeGreaterThan(10);

    expect(
      [...grouped].sort(),
      'the grouped sidebar and the flat bar render different sets of destinations. ' +
        'A tab whose `group` matches no GROUPS entry and is not null falls out of both ' +
        'passes and becomes unreachable, with no type error to say so. ' +
        `Grouped: ${grouped.join(', ')}. Flat: ${flat.join(', ')}.`,
    ).toEqual([...flat].sort());

    // No duplicates: a tab listed in a group AND in the ungrouped pass would
    // render twice, which breaks the roving tab stop and P3-120's arrow walk.
    expect(
      grouped.length,
      `a destination is rendered more than once in the grouped sidebar: ${grouped.join(', ')}`,
    ).toBe(new Set(grouped).size);
  });

  it('reads down the column in the same order the arrows walk', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    // P3-120's handler collects `[role="tab"]` in DOCUMENT order, so the order
    // a person reads is the order the arrows move. Group headings are plain
    // divs precisely so they cannot appear here; if one ever claimed a role,
    // this is where it shows up.
    expect(keysIn('vertical')).toEqual(keysIn('horizontal'));
  });

  it('labels the groups, and the labels are not tabs', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    const nav = Array.from(
      document.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Settings sections"]'),
    ).find((l) => l.getAttribute('aria-orientation') === 'vertical') as HTMLElement;

    const headings = Array.from(nav.querySelectorAll<HTMLElement>('[aria-hidden="true"]'));
    expect(
      headings.length,
      'the grouped sidebar rendered no group headings, so it is still a flat list of thirteen',
    ).toBeGreaterThan(1);

    for (const h of headings) {
      expect(
        h.getAttribute('role'),
        `a group heading (${h.textContent}) claims a role, which would put a stop in the ` +
          'middle of the tablist it exists to label',
      ).toBeNull();
    }
  });
});
