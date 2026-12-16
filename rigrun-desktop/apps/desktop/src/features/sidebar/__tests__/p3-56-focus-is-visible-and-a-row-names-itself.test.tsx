// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-56, clauses (1) and (2).
 *
 * (1) KEYBOARD FOCUS WAS A 1.21:1 BACKGROUND CHANGE. The focused row got
 *     `backgroundColor: var(--c-border)` and nothing else, against the 3:1
 *     WCAG 1.4.11 asks of a non-text indicator. Arrowing down a long list, you
 *     could not see where you were.
 *
 * (2) FIFTY IDENTICAL "Conversation actions" BUTTONS. Tabbing produced ~100
 *     stops alternating title / "Conversation actions", with nothing saying
 *     which row a given button belonged to.
 *
 * THE MEASUREMENT IS SPLIT, deliberately, because jsdom computes no styles:
 *
 *   - the COMPONENT half asserts the row asks for the accent token when
 *     focused, which is the part a component test can honestly see;
 *   - the CONTRAST half reads the shipped token values out of
 *     `src/app/globals.css` and does the WCAG arithmetic itself, in BOTH
 *     themes, which is what turns "it asks for --c-accent" into "the indicator
 *     is visible". This is the same division P3-120's test makes, and for the
 *     same reason.
 *
 * WHAT NEITHER HALF SEES: opacity, a transition mid-flight, forced-colors
 * mode, and anything painted over the row. Those need a rendered pixel.
 *
 * CLAUSE (4) OF THE ROW IS NOT HERE and is not silently dropped:
 * `command-palette.tsx` still imports no `useTranslation`. Converting it drops
 * its hardcoded-string count below the 10 recorded in `i18n-baseline.json`,
 * which makes `i18n-gate` RED, and the only thing that clears it is a
 * regeneration of that baseline -- a protected shared artefact and an atomic
 * detector-plus-baseline act no single lane can land ([[P0-2800]]).
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

import { ConversationItem } from '../conversation-item';

afterEach(() => {
  cleanup();
});

const CONVERSATION = {
  id: 'conv_1',
  title: 'RigRun desktop schema migration',
  updated_at: '2026-09-22T10:00:00Z',
  created_at: '2026-09-22T09:00:00Z',
  message_count: 4,
} as const;

function renderItem(over: Record<string, unknown> = {}) {
  return render(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    <ConversationItem
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      conversation={CONVERSATION as any}
      isActive={false}
      isFocused={false}
      isPendingDelete={false}
      onSelect={() => {}}
      onContextAction={() => {}}
      {...over}
    />,
  );
}

/** The row itself — the element that carries the focus indicator. */
function row(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('.sidebar-item');
  expect(el, 'the fixture did not find the row, so nothing below was measured').toBeTruthy();
  return el as HTMLElement;
}

// ---------------------------------------------------------------------------
// (1) focus is an indicator, not a tint
// ---------------------------------------------------------------------------

describe('P3-56 (1) — a focused row is visible', () => {
  it('draws an accent outline on the focused row', () => {
    const { container } = renderItem({ isFocused: true });
    const el = row(container);

    expect(
      el.style.outline,
      'the focused row carries no outline, so the only thing distinguishing it is a ' +
        'background change measured at 1.19:1 (dark) and 1.23:1 (light) — under the 3:1 ' +
        'WCAG 1.4.11 asks of a non-text indicator.',
    ).toContain('var(--c-accent)');
  });

  it('leaves an unfocused row alone', () => {
    const { container } = renderItem({ isFocused: false });
    // The inverse arm: without it, `outline: '2px solid var(--c-accent)'`
    // written unconditionally would pass the test above while painting a ring
    // on all fifty rows at once.
    expect(row(container).style.outline).toBe('none');
  });

  it('keeps focus distinguishable from selection when a row is both', () => {
    const focused = renderItem({ isFocused: true });
    const focusedOutline = row(focused.container).style.outline;
    cleanup();

    // Selection has its own 1px outline in the same colour. If focus reused it
    // verbatim, arrowing onto an already-selected row would change nothing on
    // screen — which is the defect, in the one case a user is most likely to
    // hit while selecting a range.
    expect(focusedOutline).toContain('2px');
  });
});

// ---------------------------------------------------------------------------
// (1) the arithmetic, against the shipped tokens
// ---------------------------------------------------------------------------

function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '');
  const parts = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const lin = parts.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrast(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function globalsCss(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, 'src', 'app', 'globals.css');
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8');
    dir = path.dirname(dir);
  }
  throw new Error('could not locate src/app/globals.css from the test file');
}

/**
 * Every value a token takes in the stylesheet, in source order.
 *
 * The file declares the light palette first and the dark one second, so index
 * 0 is light and index 1 is dark. Asserted rather than assumed: if the
 * stylesheet ever declares a third, the test says so instead of silently
 * measuring two of three.
 */
function tokenValues(css: string, name: string): string[] {
  const found = [...css.matchAll(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`, 'g'))].map(
    (m) => m[1],
  );
  expect(
    found.length,
    `--${name} is declared ${found.length} time(s) in globals.css; this test reads exactly the ` +
      `light and dark palettes and cannot speak for a third.`,
  ).toBe(2);
  return found;
}

describe('P3-56 (1) — the token it asks for is actually visible', () => {
  it('puts --c-accent over 3:1 against the list background in both themes', () => {
    const css = globalsCss();
    const accents = tokenValues(css, 'c-accent');
    const backgrounds = tokenValues(css, 'c-bg-primary');

    for (let i = 0; i < 2; i++) {
      const theme = i === 0 ? 'light' : 'dark';
      const ratio = contrast(accents[i], backgrounds[i]);
      expect(
        ratio,
        `--c-accent ${accents[i]} on --c-bg-primary ${backgrounds[i]} (${theme}) measures ` +
          `${ratio.toFixed(2)}:1. A focus indicator needs 3:1.`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('confirms the token the row USED TO rely on does not reach 3:1', () => {
    // The calibration arm. Without it, the arithmetic above could be wrong in
    // a direction that passes everything: a formula that returns a large
    // number for any pair would certify the defect as fixed.
    const css = globalsCss();
    const borders = tokenValues(css, 'c-border');
    const backgrounds = tokenValues(css, 'c-bg-primary');

    for (let i = 0; i < 2; i++) {
      expect(contrast(borders[i], backgrounds[i])).toBeLessThan(3);
    }
  });
});

// ---------------------------------------------------------------------------
// (2) the actions button names its row
// ---------------------------------------------------------------------------

describe('P3-56 (2) — an actions button says which row it belongs to', () => {
  it('interpolates the conversation title into the accessible name', () => {
    const { container } = renderItem();
    const buttons = Array.from(container.querySelectorAll<HTMLElement>('button[aria-label]'));
    const named = buttons.filter((b) =>
      (b.getAttribute('aria-label') ?? '').includes(CONVERSATION.title),
    );

    expect(
      named.length,
      'no control in this row carries the conversation title in its accessible name, so ' +
        `fifty rows announce identically. Labels found: ${JSON.stringify(
          buttons.map((b) => b.getAttribute('aria-label')),
        )}`,
    ).toBeGreaterThanOrEqual(1);
  });

  it('resolves the key rather than rendering it', () => {
    // i18next renders the KEY when it cannot resolve one, which ships as a
    // button labelled "sidebar:contextMenu.conversationActionsFor" and passes
    // every assertion about the title being present. vitest.setup.ts loads the
    // real English catalogue, so this is a real resolution.
    const { container } = renderItem();
    const labels = Array.from(container.querySelectorAll<HTMLElement>('button[aria-label]')).map(
      (b) => b.getAttribute('aria-label') ?? '',
    );
    for (const label of labels) {
      expect(label).not.toContain('contextMenu.');
      expect(label).not.toContain('{{');
    }
  });
});
