// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-3222 — the empty-state suggestion tablist is ONE tab stop.
 *
 * [[P3-120]]'s defect in a second place, and its own close named this file's
 * subject as deliberately out of scope so it would not be rediscovered as new:
 * `empty-state.tsx:193` is a real `role="tablist"` whose chips all carried the
 * browser's default tabIndex of 0 and which answered no arrow keys. Five Tab
 * presses to cross the first thing a keyboard user meets in an empty
 * conversation, and the one navigation WAI-ARIA specifies for a tablist did
 * nothing at all.
 *
 * THE CASE THAT IS NOT IN P3-120, and the reason this is not a copied test:
 * this tablist's selection can be NULL, because clicking the selected chip
 * closes the panel. A roving stop keyed only on `aria-selected` leaves the
 * whole list out of the tab order in that state — strictly worse than the five
 * stops it replaced, and invisible to any assertion written only about the
 * selected case. The last test below is that case.
 *
 * WHAT THIS FILE CANNOT SEE: jsdom does not implement sequential focus
 * navigation, so "one tab stop" is measured as "one element inside the list
 * matches the tabbable selector", exactly as P3-120 measures it. It proves the
 * markup a browser would walk, not the walk.
 */

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

import { EmptyState } from '../empty-state';

const TABBABLE = 'button:not([disabled]):not([tabindex="-1"]), [tabindex="0"]';

afterEach(() => {
  cleanup();
});

function tablist(container: HTMLElement): HTMLElement {
  const list = container.querySelector<HTMLElement>('[role="tablist"]');
  expect(list, 'the empty state rendered no tablist at all, so nothing was checked').toBeTruthy();
  return list as HTMLElement;
}

describe('P3-3222 — the suggestion tablist is one tab stop', () => {
  it('stops Tab exactly once across all the category chips', () => {
    const { container } = render(<EmptyState onSuggestionClick={() => {}} />);
    const list = tablist(container);

    const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
    expect(tabs.length, 'the fixture found fewer chips than the row measured').toBeGreaterThan(3);

    const stops = Array.from(list.querySelectorAll(TABBABLE));
    expect(
      stops.length,
      `Tab stops inside the suggestion tablist: ${stops.length}. A tablist is ONE stop; ` +
        `${tabs.length} means every chip is in the sequential order and reaching a suggestion ` +
        `costs that many presses.`,
    ).toBe(1);

    // And the stop is the SELECTED chip, not whichever is first in the DOM.
    expect(stops[0].getAttribute('aria-selected')).toBe('true');
  });

  it('moves with the arrows and selects as it goes', () => {
    const { container } = render(<EmptyState onSuggestionClick={() => {}} />);
    const list = tablist(container);
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));

    tabs[0].focus();
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(document.activeElement, 'ArrowRight did not move focus inside the tablist').toBe(tabs[1]);
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');

    fireEvent.keyDown(list, { key: 'End' });
    expect(document.activeElement).toBe(tabs[tabs.length - 1]);

    fireEvent.keyDown(list, { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('leaves the vertical arrows alone — this list is horizontal', () => {
    const { container } = render(<EmptyState onSuggestionClick={() => {}} />);
    const list = tablist(container);
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
    tabs[0].focus();

    // Swallowing ArrowDown in a horizontal list is the reading-key defect
    // P0-246 was filed for in the sidebar.
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('keeps a tab stop when the chip is toggled OFF and nothing is selected', () => {
    const { container } = render(<EmptyState onSuggestionClick={() => {}} />);
    const list = tablist(container);
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));

    // Clicking the selected chip closes the panel: the tablist now has no
    // selected tab at all.
    fireEvent.click(tabs[0]);
    expect(
      list.querySelectorAll('[role="tab"][aria-selected="true"]').length,
      'the fixture failed to reach the no-selection state, so the case below is untested',
    ).toBe(0);

    const stops = Array.from(list.querySelectorAll(TABBABLE));
    expect(
      stops.length,
      'with nothing selected the tablist fell out of the tab order entirely. A roving stop ' +
        'keyed only on aria-selected does that, and it is worse than the defect it replaced: ' +
        'the chips become unreachable by keyboard rather than merely expensive.',
    ).toBe(1);
    expect(stops[0]).toBe(tabs[0]);
  });
});
