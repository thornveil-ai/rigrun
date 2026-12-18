// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The keyboard focus ring must be the product's colour, not the browser's.
 *
 * MEASURED in the packaged build on 2026-09-27, with getComputedStyle on the
 * focused element, while verifying PARITY 8.10. The brand accent is
 * rgb(77, 172, 176). The Response Length range input focused to
 * `outline-style: auto` in **rgb(229, 151, 0)** -- orange, a colour that
 * appears nowhere in this design system -- and a `role="switch"` button in the
 * same dialog focused to the same `auto` style in rgb(225, 236, 232),
 * near-white. Two different rings, neither of them ours, on two controls one
 * scroll apart.
 *
 * WHY IT SURVIVED. `--tw-ring-color` is set to the brand teal in globals.css,
 * with a comment explaining that Tailwind v4 otherwise defaults it to
 * currentColor. That variable colours the `ring-*` UTILITIES. A control that
 * carries no such utility never consults it and falls through to the browser
 * default, so the fix looked complete from the stylesheet and was not.
 *
 * It is the same shape as P3-1240 one level up: that one found native radios
 * painting themselves in the platform accent (RED, the product's danger
 * colour) because `accent-color` defaulted to `auto`, and fixed it with one
 * inherited declaration rather than a per-control audit. Same bargain here.
 *
 * WHAT THIS TEST CAN AND CANNOT DO. jsdom does not run the real cascade for
 * `:focus-visible`, so it cannot reproduce the measurement above; asserting
 * against a jsdom computed style would be asserting against jsdom. What is
 * checkable hermetically is that the rule exists, reaches native controls, and
 * is written so that it cannot silently outrank the focus styles components
 * already define. That is the part a future edit would break.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const CSS = fs.readFileSync(
  path.resolve(__dirname, '..', '..', '..', '..', '..', 'src', 'app', 'globals.css'),
  'utf8',
);

/** The rule under test, isolated by its selector. */
const RULE = (() => {
  const i = CSS.indexOf(':where(a, button, input');
  if (i === -1) return null;
  return CSS.slice(i, CSS.indexOf('}', i) + 1);
})();

describe("the focus ring is the product's own", () => {
  it('reads the stylesheet it thinks it does', () => {
    expect(CSS.length, 'globals.css was not found or is empty').toBeGreaterThan(1000);
    expect(CSS).toContain('--c-accent');
  });

  it('declares a focus-visible outline at all', () => {
    expect(
      RULE,
      'no global :focus-visible outline rule. Without one, a control that carries ' +
        'no ring-* utility draws the browser default -- measured as orange on the ' +
        'Response Length slider and near-white on a switch, in one dialog.',
    ).toBeTruthy();
  });

  it('paints it in the accent rather than a literal', () => {
    expect(RULE).toMatch(/outline:[^;]*var\(--c-accent\)/);
    // A hard-coded teal would drift from the token the moment the theme moves,
    // and the theme has two of them (light and dark).
    expect(RULE).not.toMatch(/#[0-9a-f]{3,8}/i);
  });

  it('reaches the two control kinds that were measured wrong', () => {
    expect(RULE).toContain('input');
    expect(RULE).toContain('button');
  });

  // The whole safety of a blanket focus rule. :where() contributes zero
  // specificity, so any component that styles its own focus still wins and
  // this is a floor rather than an override.
  it('cannot outrank a component that styles its own focus', () => {
    expect(
      RULE?.startsWith(':where('),
      'the selector is not wrapped in :where(), so this rule now competes with ' +
        'every component focus style instead of backstopping them',
    ).toBe(true);
  });

  // An outline drawn ON the control's edge reads as a border change rather
  // than as a ring, which is what made the native one hard to place.
  it('sits outside the control', () => {
    expect(RULE).toMatch(/outline-offset:\s*[1-9]/);
  });

  it('does not disable focus rings anywhere', () => {
    // `outline: none` without a replacement is the classic way a focus ring
    // disappears for keyboard users while looking tidy to a mouse user.
    const offenders = CSS.split('\n')
      .map((l, i) => [i + 1, l] as const)
      .filter(([, l]) => /outline:\s*(none|0)\s*;/.test(l) && !/\/\*/.test(l));
    expect(
      offenders.map(([n, l]) => `${n}: ${l.trim()}`),
      'a bare `outline: none` removes the keyboard focus indicator',
    ).toEqual([]);
  });
});
