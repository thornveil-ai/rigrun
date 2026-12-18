// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-120 — the Settings tablist is ONE tab stop with arrow
 * navigation, and an ON switch reads as on.
 *
 * WHAT THE ROW SAID, and what measuring it added.
 *
 *  1. TWELVE TAB STOPS. `tabindex` was null on every tab and the arrow keys
 *     did nothing, so reaching the content of Settings cost twelve Tab
 *     presses. Per WAI-ARIA a tablist is one stop and the arrows move inside
 *     it. Fixed with a roving tab stop plus automatic activation, the same
 *     treatment P0-2603 gave the composer's model listbox.
 *
 *  2. THE ON SWITCH SCANNED AS OFF. The row named light mode. BOTH themes
 *     failed, and the arithmetic is in this file rather than in prose:
 *     the knob was `--c-text-primary` in both states, so switching ON took it
 *     from 10.10:1 against the off track to 2.51:1 against the accent (light)
 *     and from 9.43:1 to 2.21:1 (dark) — under the 3:1 WCAG 1.4.11 asks of a
 *     UI component, and in both themes the ON state was HARDER to see than
 *     the OFF state it was supposed to contrast with.
 *
 * TWO CLAUSES OF THE ROW ARE DELIBERATELY NOT ACTED ON, and saying so is part
 * of the close:
 *
 *  - "The tabpanel has no `tabindex="-1"` and never receives focus on change."
 *    Moving focus into the panel is the MANUAL-activation pattern. With
 *    automatic activation — which is what makes the swap audible, because the
 *    screen reader announces the newly selected tab — moving focus to the
 *    panel would mean the next arrow press was no longer in the tablist, i.e.
 *    it would break the navigation this change exists to add. And the panel is
 *    the dialog's scroll container: Chromium makes a scrollable region
 *    keyboard-focusable precisely so it can be scrolled, and `tabindex="-1"`
 *    takes that away. Both costs are real; the announcement is delivered by
 *    the tab, which is where the APG puts it.
 *
 *  - "`[role="tab"][aria-selected="true"]` also matches a suggestion chip
 *    behind the modal first." That chip is in `empty-state.tsx`'s OWN
 *    tablist and is legitimately a tab. The finding is about a CRAWLER's
 *    selector, not about this markup. (That tablist has the same roving-stop
 *    gap and is not this row's subject; it is named here so it is not
 *    rediscovered as new.)
 *
 * WHAT THIS FILE CANNOT SEE: jsdom computes no styles, so the contrast half
 * reads the shipped token values out of `src/app/globals.css` and does the
 * WCAG arithmetic itself. It therefore proves the TOKENS are far enough apart
 * and that the component asks for the right one; it does not prove what a
 * screen renders. Opacity, the `transition-colors` mid-flight and any
 * forced-colors mode are outside it.
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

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
      throw new Error('P3-120: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsDialog } from '@/features/sidebar/settings-dialog';

/** Elements the browser will stop on when Tab is pressed. */
const TABBABLE = 'button:not([disabled]):not([tabindex="-1"]), [tabindex="0"]';

/**
 * Two tablists render: the >=900px vertical sidebar and the narrow horizontal
 * bar. They are told apart by orientation, which is also what decides which
 * arrow keys move in them.
 *
 * `document.querySelectorAll` rather than `getAllByRole`, deliberately: the
 * component inlines its own `<style>`, jsdom applies it, and the default
 * window is NARROW -- so `.settings-sidebar-nav { display: none }` holds and
 * the vertical list is (correctly) absent from the accessibility tree. It is
 * still in the document and its markup is still this row's subject.
 */
function tablist(orientation: 'vertical' | 'horizontal'): HTMLElement {
  const lists = Array.from(
    document.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Settings sections"]'),
  );
  expect(lists.length, 'the Settings dialog rendered no tablist at all').toBe(2);
  const found = lists.find((l) => l.getAttribute('aria-orientation') === orientation);
  expect(found, `no ${orientation} tablist was rendered, so nothing was checked`).toBeTruthy();
  return found as HTMLElement;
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

describe('P3-120 — the Settings tablist is one tab stop', () => {
  it('stops Tab exactly once in a list of thirteen tabs', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="models" />);

    for (const orientation of ['vertical', 'horizontal'] as const) {
      const list = tablist(orientation);
      const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
      expect(
        tabs.length,
        `the ${orientation} tablist rendered fewer tabs than the row measured`,
      ).toBeGreaterThan(10);

      const stops = Array.from(list.querySelectorAll(TABBABLE));
      expect(
        stops.length,
        `Tab stops inside the ${orientation} tablist: ${stops.length}. A tablist is ONE stop; ${tabs.length} means every tab is in the sequential order and reaching the panel costs that many presses.`,
      ).toBe(1);

      // And the one stop is the SELECTED tab, not whichever is first in the DOM.
      expect((stops[0] as HTMLElement).getAttribute('data-tab-key')).toBe('models');
      expect(stops[0].getAttribute('aria-selected')).toBe('true');
    }
  });

  it('moves with the arrows and selects as it goes', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);

    // The horizontal bar is the list jsdom actually lays out; the vertical
    // one is display:none at this width, and a display:none element cannot
    // take focus. The handler is the same function with the other key pair.
    const list = tablist('horizontal');
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
    tabs[0].focus();
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(document.activeElement, 'ArrowRight did not move focus inside the tablist').toBe(tabs[1]);
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');

    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('answers only the arrows its own orientation declares', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    const list = tablist('horizontal');
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
    tabs[0].focus();

    // A horizontal tablist must leave the vertical arrows alone: they are
    // the reading keys, and swallowing them is the defect P0-246 was filed
    // for in the sidebar.
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('wraps at both ends and answers Home and End', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);

    const list = tablist('horizontal');
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
    const last = tabs.length - 1;

    tabs[0].focus();
    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    expect(document.activeElement, 'ArrowLeft from the first tab did not wrap').toBe(tabs[last]);

    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(document.activeElement, 'ArrowRight from the last tab did not wrap').toBe(tabs[0]);

    fireEvent.keyDown(list, { key: 'End' });
    expect(document.activeElement).toBe(tabs[last]);

    fireEvent.keyDown(list, { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('declares its orientation, because that is what says which arrows move', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    const orientations = Array.from(
      document.querySelectorAll('[role="tablist"][aria-label="Settings sections"]'),
    ).map((l) => l.getAttribute('aria-orientation'));
    expect(orientations).toContain('vertical');
    expect(orientations).toContain('horizontal');
  });
});

// ---------------------------------------------------------------------------
// The other half of the row: an ON switch has to read as on.
// ---------------------------------------------------------------------------

// apps/desktop/src/features/sidebar/__tests__ -> rigrun-desktop
const GLOBALS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', '..', '..', '..',
  'src', 'app', 'globals.css',
);

function luminance(hex: string): number {
  const ch = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * ch(parseInt(hex.slice(1, 3), 16))
    + 0.7152 * ch(parseInt(hex.slice(3, 5), 16))
    + 0.0722 * ch(parseInt(hex.slice(5, 7), 16))
  );
}

function ratio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Token values as globals.css ships them, per theme. */
function palette(): Record<string, Record<string, string>> {
  const css = fs.readFileSync(GLOBALS, 'utf8');
  const darkAt = css.indexOf('[data-theme="dark"]');
  expect(darkAt, 'globals.css has no dark block — this gate read the wrong file').toBeGreaterThan(-1);
  const out: Record<string, Record<string, string>> = { light: {}, dark: {} };
  const decl = /(--c-[a-z-]+):\s*(#[0-9A-Fa-f]{6})\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = decl.exec(css)) !== null) {
    out[m.index < darkAt ? 'light' : 'dark'][m[1]] = m[2];
  }
  return out;
}

/** WCAG 1.4.11: a UI component's boundary needs 3:1 against what is behind it. */
const NON_TEXT_MIN = 3;

describe('P3-120 — a toggle that is ON reads as on', () => {
  const themes = palette();

  for (const theme of ['light', 'dark']) {
    it(`${theme}: the knob on the accent track clears 3:1`, () => {
      const p = themes[theme];
      for (const token of ['--c-accent', '--c-accent-foreground', '--c-toggle-track', '--c-text-primary']) {
        expect(p[token], `${theme} palette is missing ${token}`).toBeTruthy();
      }

      const on = ratio(p['--c-accent-foreground'], p['--c-accent']);
      const off = ratio(p['--c-text-primary'], p['--c-toggle-track']);

      expect(
        on,
        `${theme}: knob ${p['--c-accent-foreground']} on accent ${p['--c-accent']} is ${on.toFixed(2)}:1. Under 3:1 a switch that is ON is not distinguishable from its own track.`,
      ).toBeGreaterThanOrEqual(NON_TEXT_MIN);

      // The defect was not only "below a threshold" — the ON state was
      // WEAKER than the OFF state, which is what made an on switch scan as
      // off. Measured before the fix: 2.51 vs 10.10 (light), 2.21 vs 9.43
      // (dark). Half the off-state contrast is the floor asserted here.
      expect(
        on,
        `${theme}: ON reads at ${on.toFixed(2)}:1 against OFF at ${off.toFixed(2)}:1. The engaged state must not be the fainter one.`,
      ).toBeGreaterThan(off / 2);
    });
  }

  it('the old knob colour is what fails, so this gate is not vacuous', () => {
    for (const theme of ['light', 'dark']) {
      const p = themes[theme];
      const before = ratio(p['--c-text-primary'], p['--c-accent']);
      expect(
        before,
        `${theme}: --c-text-primary on --c-accent is ${before.toFixed(2)}:1, which is what the toggle used to paint`,
      ).toBeLessThan(NON_TEXT_MIN);
    }
  });

  it('the toggle asks for the accent foreground only while it is on', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    const switches = screen.getAllByRole('switch');
    expect(switches.length, 'no switch rendered on the General tab').toBeGreaterThan(0);

    const knobOf = (el: HTMLElement) => el.querySelector('div') as HTMLElement;
    const on = switches.find((s) => s.getAttribute('aria-checked') === 'true');
    expect(on, 'no switch was in the ON state, so the ON colour was never read').toBeTruthy();
    expect(knobOf(on as HTMLElement).getAttribute('style') ?? '').toContain('--c-accent-foreground');

    fireEvent.click(on as HTMLElement);
    expect((on as HTMLElement).getAttribute('aria-checked')).toBe('false');
    const offStyle = knobOf(on as HTMLElement).getAttribute('style') ?? '';
    expect(offStyle).toContain('--c-text-primary');
    expect(offStyle).not.toContain('--c-accent-foreground');
  });
});
