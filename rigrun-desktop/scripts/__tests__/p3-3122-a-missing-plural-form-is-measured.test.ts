// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-3122 -- a missing Arabic plural form was invisible to every
// instrument in this repository, and the row exists because a test CLAIMED to
// catch one and did not. Deleting `allLoaded_two` from `ar/sidebar.json` left
// all six cases of `p3-1010-the-sidebar-first-three-sentences` green, because
// i18next falls back to `_other` -- which renders perfectly and is
// grammatically wrong.
//
// That is why this is a gate and not a render test. THE FAILURE HAS NO
// RENDERING. There is no raw `sidebar:list.allLoaded` on screen to notice, no
// missing-key warning, no empty element. A person who does not read Arabic
// cannot see it at all, and a person who does would have to be counting.
//
// Three things this file asserts, and the third is the one that matters:
//
//   1. The gate PRINTS a plural line on every run, with a denominator. Before
//      this rule the gate said nothing about plural forms, so "green" could
//      not be told apart from "nobody looked".
//   2. The required sets are the ones ICU reports, not a list somebody typed.
//      A hand-written table drifts from the library it is gating; this one
//      cannot, because it is read from the same CLDR data i18next resolves
//      against.
//   3. REMOVING A FORM FAILS THE GATE. Done by actually removing one -- the
//      exact key the row names -- and restoring the file byte for byte.
//
// WHAT THIS FILE CANNOT SEE: whether a form that EXISTS is correct Arabic.
// `allLoaded_few` and `allLoaded_many` could hold the same sentence, or the
// wrong one, and every arm here would pass. Completeness is measurable from
// the repository; correctness needs a reader of the language.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';

const REPO = path.resolve(__dirname, '..', '..');
const GATE = path.join(REPO, 'scripts', 'i18n-gate.mjs');
const AR_SIDEBAR = path.join(REPO, 'apps', 'desktop', 'src', 'locales', 'ar', 'sidebar.json');

function runGate(): { status: number; out: string } {
  try {
    const out = execFileSync('node', [GATE], {
      cwd: REPO,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 2, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

const PLURAL_LINE = /i18n-gate: plural forms .* (\d+) famil\(ies\) across ([^,]+), (.+)$/m;

describe('P3-3122 -- a missing plural form is measured', () => {
  it('the gate reports plural completeness on every run, with a denominator', () => {
    const { out } = runGate();
    const m = out.match(PLURAL_LINE);
    expect(
      m,
      'the gate printed no plural line, so a reader cannot tell a complete locale '
        + 'from one nobody examined',
    ).toBeTruthy();

    const [, count, sets] = m as RegExpMatchArray;
    expect(Number(count), 'zero plural families examined -- the rule stopped seeing its subject')
      .toBeGreaterThan(0);
    // The required sets, read off the gate's own output rather than assumed.
    expect(sets).toContain('en:one/other');
    expect(sets).toContain('ar:zero/one/two/few/many/other');
  });

  it('the required sets come from ICU, so they cannot drift from what i18next resolves', () => {
    // Not a duplicate of the assertion above: that one checks the gate PRINTS
    // these sets; this one checks the sets are what the platform says, which is
    // what makes the gate's list unable to go stale.
    // Compare as sets: ICU 74 (Node 20) and ICU 76 (Node 25) return the exact
    // same six Arabic CLDR categories in different array orders.
    expect(new Set(new Intl.PluralRules('en').resolvedOptions().pluralCategories))
      .toEqual(new Set(['one', 'other']));
    expect(new Set(new Intl.PluralRules('ar').resolvedOptions().pluralCategories))
      .toEqual(new Set(['zero', 'one', 'two', 'few', 'many', 'other']));
  });

  it('removing ar allLoaded_two fails the gate and names it -- the row\u2019s own case', () => {
    // CALIBRATION. If the tree ALREADY fails the plural rule, the arm below
    // would report this rule working while measuring somebody else's defect --
    // the wave-59 lesson that a fixture is an instrument and gets calibrated on
    // the unmodified subject before it is believed about the modified one.
    expect(
      runGate().out,
      'the tree already fails the plural rule, so this arm cannot attribute its own result',
    ).not.toMatch(/a plural family is missing a form its language requires/);

    const original = fs.readFileSync(AR_SIDEBAR);
    const sha = crypto.createHash('sha256').update(original).digest('hex');
    const text = original.toString('utf8');

    // The line as it sits in the file, matched rather than reconstructed.
    const line = text.split(/\r?\n/).find((l) => l.includes('"allLoaded_two"'));
    expect(line, 'ar/sidebar.json no longer carries allLoaded_two, so this arm tests nothing')
      .toBeTruthy();

    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const cut = text.replace(`${line as string}${eol}`, '');
    expect(cut.length, 'the removal did not change the file').toBeLessThan(text.length);

    try {
      fs.writeFileSync(AR_SIDEBAR, cut, 'utf8');
      const { status, out } = runGate();
      expect(status, 'the gate passed with an Arabic plural form deleted').toBe(1);
      expect(out).toMatch(/a plural family is missing a form its language requires/);
      expect(out).toMatch(/ar\/sidebar:list\.allLoaded/);
      expect(out).toMatch(/missing two/);
    } finally {
      fs.writeFileSync(AR_SIDEBAR, original);
    }

    // Byte-for-byte, because a locale file rewritten by a test is a defect that
    // would outlive the test run.
    expect(crypto.createHash('sha256').update(fs.readFileSync(AR_SIDEBAR)).digest('hex')).toBe(sha);
  });
});
