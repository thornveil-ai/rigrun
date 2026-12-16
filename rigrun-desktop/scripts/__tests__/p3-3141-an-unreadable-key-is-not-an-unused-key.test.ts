// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-3141 -- `i18n-gate`'s key extractor reads the string literal
// after `t(` and nothing else, so `t(n === 1 ? 'a.one' : 'a.other')` -- one
// call, two literals, both plainly in the file -- made FOUR keys look like
// orphans, two of which had been rendering for months.
//
// The gate is RIGHT to read it that way: a key assembled at runtime is a key
// no static reader can prove is rendered ([[P0-1656]] -- existence is a
// STRUCTURE, never a mention). What was wrong is that its failure message said
// "new locale keys that no t() call references", which is a statement about
// the CODE, when the true condition was a statement about the GATE: I could
// not read this call site. A lane that believed the message and raised the
// baseline would have buried two live keys.
//
// So the fix is not a looser extractor. It is that the gate now COUNTS and
// NAMES what it could not read, on every run and again inside the failure.
// This file gates that, and it plants a real call site to do it -- a gate that
// reports "0 unreadable" is indistinguishable from one that stopped looking.
//
// WHAT THIS FILE CANNOT SEE: whether the notice is correct about a call shape
// it was never shown. It plants a ternary, which is the shape the row was
// filed for; a template literal or a variable takes the same branch in the
// extractor (`!ts.isStringLiteral(arg)`) but is not separately proven here.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';

const REPO = path.resolve(__dirname, '..', '..');
const GATE = path.join(REPO, 'scripts', 'i18n-gate.mjs');

/** A subject directory the gate walks. The fixture lives and dies inside it. */
const PLANT_DIR = path.join(REPO, 'apps', 'desktop', 'src', 'features', 'sidebar');
const PLANT = path.join(PLANT_DIR, 'zz-p3-3141-extractor-fixture.tsx');

/** Only `t()` calls -- no JSX text, so the fixture adds no hardcoded-string finding. */
const FIXTURE = [
  "// Copyright (c) 2024-2026 Jesse Morgan",
  "// SPDX-License-Identifier: AGPL-3.0-or-later",
  "// TEMPORARY fixture written by p3-3141-an-unreadable-key-is-not-an-unused-key.test.ts.",
  "// If this file is on disk and no test is running, delete it.",
  "import { useTranslation } from '@/lib/use-translation';",
  "",
  "export function ZzP33141Fixture({ n }: { n: number }) {",
  "  const { t } = useTranslation('sidebar');",
  "  return <span>{t(n === 1 ? 'zz.one' : 'zz.other')}</span>;",
  "}",
  "",
].join('\n');

function runGate(...args: string[]): { status: number; out: string } {
  try {
    const out = execFileSync('node', [GATE, ...args], {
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

const NOTICE = /i18n-gate: key extractor .* (\d+) t\(\) call\(s\) pass a non-literal/;
const CLEAN = /i18n-gate: key extractor .* every t\(\) call in the subject passes a string literal/;

describe('P3-3141 -- an unreadable key is reported as unreadable, not as unused', () => {
  it('the notice is printed on every run and its count is derived from the list', () => {
    const { out } = runGate('--unreadable-list');

    const m = out.match(NOTICE);
    if (!m) {
      // The other legal state: nothing in the tree is unreadable. The notice
      // must still be printed, because a gate that says nothing about what it
      // could not read is the defect this row is about.
      expect(
        out,
        'the key-extractor notice is printed on neither path, so a reader cannot tell '
          + 'whether the unused-key counts are about rendering or about reach',
      ).toMatch(CLEAN);
      return;
    }

    const claimed = Number(m[1]);
    const listed = out
      .split(/\r?\n/)
      .filter((l) => /^\s{2,}\S+\.(tsx?|mjs|jsx):\d+\s{2}/.test(l)).length;
    expect(
      listed,
      `the notice claims ${claimed} unreadable call site(s) and --unreadable-list printed `
        + `${listed}. A count that does not reproduce from its own list is the vacuous half `
        + 'of this row.',
    ).toBe(claimed);
  });

  it('planting a t(ternary) raises the count by one and names the file and line', () => {
    const before = runGate('--unreadable-list');
    const beforeN = Number(before.out.match(NOTICE)?.[1] ?? 0);

    fs.writeFileSync(PLANT, FIXTURE, 'utf8');
    try {
      const after = runGate('--unreadable-list');

      const m = after.out.match(NOTICE);
      expect(m, 'the gate printed no unreadable-call notice with a t(ternary) planted in '
        + 'its subject tree, so the notice is not measuring the shape the row is about').toBeTruthy();
      expect(Number((m as RegExpMatchArray)[1])).toBe(beforeN + 1);

      // The row's real ask: the lane can SEE which call site it could not read.
      expect(after.out).toMatch(/zz-p3-3141-extractor-fixture\.tsx:9\s{2}.*n === 1/);

      // And the notice quotes the CALL, not just the file, so a lane can see
      // the shape it has to split apart without opening the file first.
      expect(after.out).toMatch(/t\(n === 1 \? 'zz\.one' : 'zz\.other'\)/);
    } finally {
      fs.rmSync(PLANT, { force: true });
    }

    // The tree is left exactly as it was found.
    expect(fs.existsSync(PLANT)).toBe(false);
    const restored = runGate('--unreadable-list');
    expect(Number(restored.out.match(NOTICE)?.[1] ?? 0)).toBe(beforeN);
  });
});
