// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-201 (3) -- A BRAND-NEW PROFILE WITH NO PREFERENCES AT ALL
// LOGGED "Ollama component disabled by user preference -- skipping".
//
// Measured on a live first run. Nobody had made that choice; the product had.
// That is [[P3-163]]'s absent-versus-known conflation reaching the launch
// path, and it matters more here than in most places it has been found: the
// startup log is the first thing anybody reads when a fresh install does not
// do what they expected, and this sentence sends them looking for a setting
// they never touched.
//
// The CODE was right and stays right. Ollama is a deliberate opt-in
// ([[P3-81]]) and the default is off. What was wrong is that three log lines
// stated a REASON the process had not established, because the boolean they
// read had already collapsed `null` and `'false'` into one value one line
// after the preference was read.
//
// THIS IS A SOURCE READ AND THAT IS THE RIGHT INSTRUMENT HERE, because the
// subject is a SENTENCE: which words the process writes when a component is
// off. Driving it would mean booting Electron's main process, and what a boot
// could show -- that the line is reachable -- is not what is in doubt.
// WHAT IT CANNOT SEE: whether `readPreferenceSafe` really answers null on a
// fresh profile (it is the same function all three components use, and
// [[P3-81]] pins its predicate on both sides of the bridge), and whether a
// FOURTH component added later follows the same rule.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../../../..');
const MAIN = path.join(ROOT, 'electron/main/index.ts');

/** The source with comments removed -- the fix's own comment quotes the old line. */
function code(): string {
  return fs
    .readFileSync(MAIN, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const COMPONENTS = ['server', 'pyros', 'ollama'] as const;

describe('P3-201 -- an absent preference is not a user choice', () => {
  it('CALIBRATION: the three component-off lines are still in this file', () => {
    // Without this, every assertion below passes over a file that no longer
    // logs anything at all, which is not a fix.
    const src = code();
    for (const c of COMPONENTS) {
      const label = c[0].toUpperCase() + c.slice(1);
      expect(
        src,
        `no "${label} component off" log line -- this test is reading the wrong file`,
      ).toContain(`${label} component off`);
    }
  });

  it('no component reports a user preference the process has not seen', () => {
    // THE FINDING. All three lines said "disabled by user preference"
    // unconditionally.
    expect(
      code().includes('disabled by user preference'),
      'a component-off log line asserts the user made a choice, on a code path that '
        + 'is reached when no preference exists at all. A fresh profile has no user '
        + 'preferences, and saying otherwise sends the reader after a setting they '
        + 'never touched.',
    ).toBe(false);
  });

  it('the raw preference value survives the boolean, per component', () => {
    // The mechanism, not the symptom: the sentence can only tell absent from
    // chosen if the unparsed value is still in scope where the line is written.
    // `serverEnabled = serverPref !== 'false'` has already lost it.
    const src = code();
    for (const c of COMPONENTS) {
      expect(
        src,
        `${c}: the preference is read straight into a boolean, so nothing downstream `
          + 'can tell an absent preference from a chosen one',
      ).toMatch(new RegExp(`const ${c}Pref = await readPreferenceSafe\\('component_${c}_enabled'\\)`));
      expect(src).toMatch(new RegExp(`offBecause\\(${c}Pref\\)`));
    }
  });

  it('the two reasons are different sentences, so the distinction is visible', () => {
    // A fix that routed both cases to one string would satisfy every assertion
    // above and say exactly as little as the line it replaced.
    const src = code();
    expect(src).toContain('no stored preference, so the default applies');
    expect(src).toMatch(/user preference \(\$\{pref\}\)/);
  });
});
