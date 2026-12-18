// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-228 — one walk of the tree, one policy table.
 *
 * THIS FILE HOLDS NO LOGIC. Every rule lives in `scripts/lib/mock-policy.mjs`
 * as data, and `scripts/mock-policy-gate.mjs` is the same module behind a real
 * exit code. Putting the walk here too would recreate the defect: three
 * hand-written copies of one tree walk, each with its own SKIP_DIRS, its own
 * `vi.mock` matcher and its own carve-out list.
 *
 * WHAT IT REPLACES, AND WHAT WAS MEASURED BEFORE IT DID
 * ----------------------------------------------------
 *   apps/desktop/src/lib/__tests__/p0-218-api-mock-shape.test.ts    (44B) DELETED
 *   the two exact-set `it()` blocks in
 *   apps/desktop/src/stores/__tests__/
 *       p0-225-store-doubles-cannot-invent-a-shape.test.ts          (45C) REMOVED
 *
 * A NEWLY UN-BLINDED GATE'S FIRST OUTPUT IS A CLAIM ABOUT THE GATE. Before
 * either was touched, both were re-implemented verbatim beside this module and
 * diffed against it on the live tree (2026-09-13). Four sets, and the result:
 *
 *   @/lib/api            must-spread   old 0   unified 0   IDENTICAL
 *   @/lib/api            must-name     old 1   unified 1   IDENTICAL
 *   @/lib/store-registry must-spread   old 1   unified 1   IDENTICAL
 *   @/stores/toolsStore  no-mock       old 0   unified 0   IDENTICAL
 *
 * The only differences in the first run were the two old gate files themselves,
 * which quote every pattern they police in their own failure messages — both
 * carried an explicit SELF carve-out for exactly that — and those files are now
 * gone. The `must-name` row was RED in both, on
 * `p0-241-authenticated-image.test.tsx`, which spread `@/lib/api` and inherited
 * the live `apiFetch`; that is a real network leak in a jsdom test, it predates
 * this row, and it was fixed rather than carved out.
 *
 * THREE DRIFTS THE COPIES HAD ALREADY ACCUMULATED, found by writing the diff:
 *   - p0-218 used `RegExp.exec` with no `g`, so it audited only the FIRST
 *     `vi.mock('@/lib/api', …)` in a file. One file had four.
 *   - p0-225 decided "hand-listed" by the presence of a `() =>` arrow, where
 *     p0-218 decided it by the absence of `...actual`. A factory written
 *     `function () {}`, or taking a parameter, was a violation to one and
 *     invisible to the other.
 *   - both hard-coded a SKIP_DIRS predating scripts/lib/file-census.mjs and
 *     differing from it in both directions.
 */

import { describe, it, expect } from 'vitest';
import path from 'path';

import {
  auditTree,
  MOCK_POLICY,
  findMockCalls,
  spreadsOriginal,
  overrides,
} from '../../../../../scripts/lib/mock-policy.mjs';

const DESKTOP_ROOT = path.resolve(__dirname, '../../../../..');
const result = auditTree({ root: DESKTOP_ROOT, label: 'mock-policy' });

describe('P0-228 — one policy table decides every mock rule', () => {
  it('could check: the walk closed its accounting and parsed every call', () => {
    // EXIT 2 FIRST, and separately. If the walk did not close, every set below
    // it is a statement about whatever the walk happened to reach. vitest has no
    // third outcome, so the blockers get their own assertion and their own
    // message rather than being folded into the violation count.
    expect(
      result.blockers,
      'the mock-policy walk COULD NOT CHECK. Nothing below is a verdict about anyone\'s\n' +
        'mocks. `node scripts/mock-policy-gate.mjs` exits 2 on this.\n  ' +
        result.blockers.join('\n  '),
    ).toEqual([]);
  });

  it('is not vacuous: every module in the table meets its own floor', () => {
    // The floor is per module and it lives in the table. p0-218 carried
    // `expect(mocks.length).toBeGreaterThan(30)` for this reason: a scanner that
    // stops finding its subject compares empty to empty and passes.
    const below = MOCK_POLICY.filter((e) => (result.seen.get(e.module) ?? 0) < e.minMocks).map(
      (e) => `${e.module}: found ${result.seen.get(e.module) ?? 0}, floor ${e.minMocks}`,
    );
    expect(below, below.join('\n  ')).toEqual([]);
    expect(result.filesRead, 'the walk audited no test files at all').toBeGreaterThan(200);
  });

  it('no mock violates its module policy', () => {
    const lines = result.violations.map(
      (v) => `${v.module} :: ${v.rule} :: ${v.file} — ${v.detail}`,
    );
    expect(
      lines,
      'run `node scripts/mock-policy-gate.mjs` for the policy, the reason and the fix:\n  ' +
        lines.join('\n  '),
    ).toEqual([]);
  });

  it('no carve-out has outlived its reason', () => {
    // A carve-out that is no longer needed is how an exception list becomes a
    // baseline. Checked in both directions by auditTree: the file still exists,
    // and it still violates the rule the carve-out excuses.
    const stale = result.staleCarveOuts.map((c) => `${c.module} :: ${c.file} — ${c.why}`);
    expect(
      stale,
      'remove these from MOCK_POLICY in scripts/lib/mock-policy.mjs:\n  ' + stale.join('\n  '),
    ).toEqual([]);
  });

  it('every carve-out names a file and a reason', () => {
    // Not decoration. The three gates this replaces each had a carve-out list
    // whose reason lived in a comment beside it, which is what let two of them
    // outlive their reason across a wave boundary. The reason is now a field, so
    // an entry without one cannot be written.
    const bad: string[] = [];
    for (const e of MOCK_POLICY) {
      for (const c of e.carveOuts ?? []) {
        if (!c.file || !c.rule || !c.reason || c.reason.length < 20) {
          bad.push(`${e.module} :: ${JSON.stringify(c)}`);
        }
      }
    }
    expect(bad, bad.join('\n  ')).toEqual([]);
  });

  it('every policy entry states its reason and a legal policy', () => {
    const legal = new Set(['must-spread', 'no-mock', 'leave-alone']);
    const bad = MOCK_POLICY.filter(
      (e) => !legal.has(e.policy) || !e.why || e.why.length < 40 || typeof e.minMocks !== 'number',
    ).map((e) => e.module);
    expect(bad, `these entries are not usable policy rows: ${bad.join(', ')}`).toEqual([]);
  });

  it('leave-alone is a decision the gate prints, not an absence', () => {
    // electron-log and electron-store are hand-listed ON PURPOSE — neither
    // exists in jsdom, so a hand-listed double has no real module to drift from.
    // The row exists so that "we looked and chose not to rule" is on screen
    // instead of looking like an oversight.
    const leaveAlone = MOCK_POLICY.filter((e) => e.policy === 'leave-alone').map((e) => e.module);
    expect(leaveAlone).toEqual(['electron-log', 'electron-store']);
    for (const m of leaveAlone) {
      expect(result.seen.get(m) ?? 0, `${m} is in the table and the walk found none`).toBeGreaterThan(0);
      expect(
        result.violations.some((v) => v.module === m),
        `${m} is leave-alone and the gate reported a violation for it`,
      ).toBe(false);
      expect(result.lines.join('\n')).toContain(m);
    }
  });
});

describe('P0-228 — the matcher itself, on the shapes the copies disagreed about', () => {
  it('finds EVERY call in a file, not just the first', () => {
    // p0-218's defect verbatim: `/…/.exec(src)` with no `g` flag.
    const src = `
      vi.mock('@/lib/api', () => ({ apiFetch: 1 }));
      describe('x', () => {});
      vi.mock('@/lib/api', () => ({ apiFetch: 2 }));
    `;
    expect(findMockCalls(src, '@/lib/api')).toHaveLength(2);
  });

  it('matches a factory whatever its syntax — the p0-225 arrow matcher could not', () => {
    // `\\(\\s*\\)\\s*=>` requires a zero-argument arrow immediately after the
    // comma. All three of these are real factories and only the first matched.
    const shapes = [
      "vi.mock('@/lib/store-registry', () => ({ resetAllStores: 1 }));",
      "vi.mock('@/lib/store-registry', function () { return { resetAllStores: 1 }; });",
      "vi.mock('@/lib/store-registry',\n  (importOriginal) => ({ resetAllStores: 1 }));",
    ];
    for (const s of shapes) {
      const calls = findMockCalls(s, '@/lib/store-registry');
      expect(calls, `not matched: ${s}`).toHaveLength(1);
      expect(calls[0].automock).toBe(false);
      expect(spreadsOriginal(calls[0].block), `wrongly called spreading: ${s}`).toBe(false);
    }
  });

  it('tells an automock from a factory', () => {
    const auto = findMockCalls("vi.mock('@/lib/api');", '@/lib/api');
    expect(auto).toHaveLength(1);
    expect(auto[0].automock).toBe(true);
  });

  it('balances nested parentheses inside a factory', () => {
    const src =
      "vi.mock('@/lib/api', async (importOriginal) => {\n" +
      "  const actual = await importOriginal<typeof import('@/lib/api')>();\n" +
      '  return { ...actual, apiFetch: vi.fn(() => Promise.resolve(new Response(null))) };\n' +
      '});\nconst after = 1;';
    const [call] = findMockCalls(src, '@/lib/api');
    expect(call.block.endsWith('})')).toBe(true);
    expect(call.block).not.toContain('const after');
    expect(spreadsOriginal(call.block)).toBe(true);
    expect(overrides(call.block, 'apiFetch')).toBe(true);
    expect(overrides(call.block, 'apiFetchRaw')).toBe(false);
  });

  it('counts a single-line override as named — p0-218 got this wrong on four files', () => {
    const block = "vi.mock('@/lib/api', async (i) => ({ ...actual, apiFetch: 1, apiFetchRaw: 2 }))";
    expect(overrides(block, 'apiFetch')).toBe(true);
    expect(overrides(block, 'apiFetchRaw')).toBe(true);
  });
});
