// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-81 (2) -- THE MAIN PROCESS DEFAULTED OLLAMA OFF AND THE
 * SETTINGS TAB RENDERED IT ON.
 *
 * `electron/main/index.ts` reads `component_ollama_enabled` as `=== 'true'`,
 * and says why in its own comment: Ollama is an OPT-IN local fallback, off
 * unless the user asked for it. `settings-backend-tab.tsx` read the same
 * preference as `!== 'false'`.
 *
 * On a fresh install the preference is unset, so the two disagree at exactly
 * the moment a new user meets the product: Ollama is not started, Settings
 * shows the toggle ENABLED so the user has no reason to touch it, and the
 * sidebar says "Local engine not running". It self-corrects only if the user
 * happens to press Save, which writes 'true' and makes the panel's claim true
 * after the fact.
 *
 * `component_server_enabled` and `component_pyros_enabled` use the same
 * predicate on both sides and agree. Ollama was the odd one out, which is what
 * makes this a drift rather than a design.
 *
 * THE TEST IS ON BOTH SOURCES AT ONCE. Asserting the renderer's predicate in
 * isolation would pin a spelling and could be satisfied by changing the main
 * process instead -- the defect is the DISAGREEMENT, so what is checked is
 * that the two files answer identically for the three values the preference
 * can hold.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../../../..');
const RENDERER = path.join(ROOT, 'apps/desktop/src/features/sidebar/settings-backend-tab.tsx');
const MAIN = path.join(ROOT, 'electron/main/index.ts');

/**
 * The comparison each file applies to one `component_*_enabled` preference.
 *
 * WIDENED AT WAVE 71 ([[P3-201]]), and the reason is the [[P3-215]] shape:
 * THIS GATE FIRED ON A CORRECT CHANGE. `electron/main/index.ts` used to read
 * and compare on one line; P3-201 split the two so the raw value survives,
 * because a log line has to tell "the user turned it off" from "nobody has
 * said" and a boolean cannot. All three components then read `(none)` here
 * and this file went red over an improvement.
 *
 * The reflex -- put the comparison back on the read line -- would have blurred
 * the product to satisfy a scanner. So the DISCRIMINATOR is widened instead:
 * it follows ONE level of variable assignment, which is the shape the source
 * now has. The contract this file asserts is unchanged: the two files must
 * answer identically for an unset preference.
 *
 * WHAT IT STILL CANNOT SEE: two levels of indirection, a predicate built in a
 * helper, or a comparison against a constant rather than a literal. Each
 * would read `(none)`, which FAILS rather than passing -- the widening keeps
 * the gate's bias toward reporting that it could not look.
 */
function predicateFor(src: string, component: string): string {
  const lines = src
    .split(/\r?\n/)
    // Comments are skipped, and that is not incidental. The fix for this row
    // QUOTES the old predicate in the comment explaining it, so a scanner that
    // reads prose finds the defect it has just removed. Measured: this test
    // stayed red against the corrected code until this line was added.
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));

  const names = new RegExp(
    `component_${component}_enabled|saved${component[0].toUpperCase()}${component.slice(1)}`,
  );
  const literal = /(!==|===)\s*'(true|false)'/;

  for (const line of lines) {
    if (!names.test(line)) continue;

    // (a) read and compare on one line -- the original shape.
    const direct = literal.exec(line);
    if (direct) return `${direct[1]} '${direct[2]}'`;

    // (b) read into a variable here, compared on a later line.
    const bound = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(line);
    if (!bound) continue;
    const user = new RegExp(`\\b${bound[1]}\\b`);
    for (const later of lines) {
      if (later === line || !user.test(later)) continue;
      const m = literal.exec(later);
      if (m) return `${m[1]} '${m[2]}'`;
    }
  }
  return '(none)';
}

/** What a predicate answers for an unset preference. */
function defaultsTo(predicate: string): boolean | null {
  if (predicate === "=== 'true'") return false;
  if (predicate === "!== 'false'") return true;
  return null;
}

describe('P3-81(2) one default per component, on both sides of the bridge', () => {
  const renderer = fs.readFileSync(RENDERER, 'utf8');
  const main = fs.readFileSync(MAIN, 'utf8');

  it.each(['ollama', 'server', 'pyros'])(
    '%s starts and renders from the same rule',
    (component) => {
      const rendererPredicate = predicateFor(renderer, component);
      const mainPredicate = predicateFor(main, component);

      expect(rendererPredicate, `settings-backend-tab.tsx does not read ${component}`).not.toBe('(none)');
      expect(mainPredicate, `electron/main/index.ts does not read ${component}`).not.toBe('(none)');

      expect(
        defaultsTo(rendererPredicate),
        `on a fresh install the settings panel shows ${component} ` +
          `${defaultsTo(rendererPredicate) ? 'ON' : 'OFF'} (${rendererPredicate}) while the main ` +
          `process ${defaultsTo(mainPredicate) ? 'starts' : 'does not start'} it ` +
          `(${mainPredicate})`,
      ).toBe(defaultsTo(mainPredicate));
    },
  );
});
