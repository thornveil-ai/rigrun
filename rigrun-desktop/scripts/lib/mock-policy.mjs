// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ONE WALK OF THE TREE, ONE POLICY TABLE — FINISH.md P0-228.
 *
 * ===========================================================================
 * WHY
 * ===========================================================================
 * Three exact-set mock gates were written by hand, in two waves, by two agents:
 *
 *   apps/desktop/src/lib/__tests__/p0-218-api-mock-shape.test.ts        (44B)
 *       @/lib/api
 *   apps/desktop/src/stores/__tests__/
 *       p0-225-store-doubles-cannot-invent-a-shape.test.ts              (45C)
 *       @/lib/store-registry  and  @/stores/toolsStore
 *
 * Each carries its own copy of the same tree walk, its own SKIP_DIRS, its own
 * `vi.mock` matcher and its own carve-out list. That is the shape of the eight
 * private copies of `mockZustandStore` and of the two hand-maintained model
 * catalogues that were found disagreeing — and the copies had ALREADY drifted
 * before this module was written. Measured 2026-09-13, from the sources:
 *
 *   - p0-218 decides "hand-listed" by the ABSENCE of `importOriginal` and
 *     `...actual`. p0-225 decides it by the PRESENCE of a `() =>` arrow —
 *     `/vi\.mock\(['"]@\/lib\/store-registry['"]\s*,\s*\(\s*\)\s*=>/`. A mock
 *     written `vi.mock('@/lib/store-registry', function () { … })`, or with a
 *     parameter, or spread across a line break after the comma, is a violation
 *     to one gate and invisible to the other.
 *   - p0-218 uses `RegExp.exec` without the global flag, so it sees only the
 *     FIRST `vi.mock('@/lib/api', …)` in a file. A second one in the same file
 *     is unchecked, and nothing says so.
 *   - both hard-code a SKIP_DIRS list that predates scripts/lib/file-census.mjs
 *     and differs from it in both directions (`e2e` and `build` are skipped
 *     there and walked here; `release`, `out-qa` and every `.next-<variant>`
 *     are pruned here and walked there).
 *
 * ===========================================================================
 * WHAT THIS IS AND IS NOT
 * ===========================================================================
 * It is a POLICY TABLE plus ONE walk. Adding a module is three lines of data,
 * and the policy for a module is readable in one place instead of inferred from
 * three scripts.
 *
 * It is deliberately NOT a general "mock linter". `MOCK_POLICY` holds exactly
 * the five modules the three cases prove, and two of those five are
 * `leave-alone`. There is no rule here that was not already being enforced, and
 * no module in the table that was not already named by a gate.
 *
 * ===========================================================================
 * WHY `leave-alone` IS A POLICY AND NOT AN ABSENCE
 * ===========================================================================
 * `electron-log` (26 files) and `electron-store` (12) are hand-listed on
 * purpose. Neither module exists in jsdom — they are main-process modules — so
 * a hand-listed double CANNOT drift into a false green the way `@/lib/api`'s
 * did: there is no real module for it to fall out of step with, and spreading
 * one would import Electron into a renderer test.
 *
 * That is a DECISION, and a decision that is merely absent from a table looks
 * exactly like an oversight. So they are in the table, with the reason, and the
 * gate counts them and prints them. "We looked at this and chose not to rule on
 * it" is a different statement from silence, and the whole of P0-207 is that
 * the difference has to be on screen.
 *
 * ===========================================================================
 * THE POLICY VOCABULARY, AND ONE CORRECTION TO THE BRIEF
 * ===========================================================================
 * The row names three policies — `must-spread`, `must-name`, `leave-alone`.
 * Two of them are right and one does not survive contact with the cases:
 *
 *   must-spread   a factory mock must spread the real module.
 *   leave-alone   recorded, counted, never a violation.
 *   no-mock       may not be mocked AT ALL. This is `@/stores/toolsStore`, and
 *                 it is not expressible as either of the above: a zustand store
 *                 is a singleton, so even a SPREADING mock of it is wrong —
 *                 P0-225's whole finding is "seed the real store, do not
 *                 substitute one". Without this policy the third case cannot be
 *                 expressed, which is the one thing the row says must not
 *                 happen.
 *
 * `must-name` is real but it is not a SIBLING of `must-spread` — it is a
 * modifier on it. `@/lib/api` needs both at once (spread the module AND
 * override `apiFetch`/`apiFetchRaw`, because rule 1 makes an unnamed export the
 * LIVE one and those two open sockets), and a module can only carry one policy.
 * So it is the `mustOverride` field, and the failure message still calls it out
 * by name.
 */

import fs from 'node:fs';
import path from 'node:path';

import { census, accountingError, oversizeError, readTextBounded } from './file-census.mjs';

/** Test files vitest collects. Matches what all three replaced gates matched. */
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/i;

/**
 * THE TABLE.
 *
 * Every entry carries `why`, for the same reason every file-census bucket does:
 * a rule without a stated reason is indistinguishable from an oversight.
 *
 * `minMocks` is the anti-vacuous floor and it is per module, because that is
 * the only place it means anything. p0-218 carried `expect(mocks.length)
 * .toBeGreaterThan(30)` for exactly this: if the scanner stops finding anything
 * — a moved directory, a renamed alias — every set below it compares empty to
 * empty and passes.
 *
 * It is set WELL BELOW the live count on purpose (31 against 82, 10 against 22).
 * A floor that tracks the real number goes red every time somebody legitimately
 * converts a mock away, and WAVES.md P3-215 is explicit that a gate which is
 * usually red is one people learn to ignore. The floor catches "the scanner
 * stopped finding its subject", not "the count moved by two".
 *
 * A floor of 0 is honest for `no-mock`, where zero IS the correct state — and
 * that is exactly the case a floor cannot protect, so `resolvesTo` does it
 * instead: the module's own source file must exist on disk. A renamed alias then
 * fails as COULD NOT CHECK rather than passing as "nobody mocks it".
 *
 * @type {Array<{
 *   module: string,
 *   policy: 'must-spread'|'no-mock'|'leave-alone',
 *   why: string,
 *   mustOverride?: string[],
 *   minMocks: number,
 *   resolvesTo?: string,
 *   carveOuts?: Array<{file: string, rule: string, reason: string}>,
 *   fix?: string,
 * }>}
 */
export const MOCK_POLICY = [
  {
    module: '@/lib/api',
    resolvesTo: 'apps/desktop/src/lib/api.ts',
    policy: 'must-spread',
    mustOverride: ['apiFetch', 'apiFetchRaw'],
    minMocks: 31,
    why:
      'P0-218. 71 files hand-listed its exports. P3-318 added `setRollingAliasHealth`, no '
      + 'double carried it, the call threw inside an unawaited promise, and vitest logged an '
      + 'UNHANDLED REJECTION under a green summary. Spreading the real module makes an export '
      + 'nobody thought about the REAL export. `apiFetch` and `apiFetchRaw` are then the cost '
      + 'of that rule: they are the only two functions in lib/api.ts that call fetch(), so '
      + 'inheriting them points a jsdom test at whatever backend is running.',
    fix:
      "vi.mock('@/lib/api', async (importOriginal) => {\n"
      + "  const actual = await importOriginal<typeof import('@/lib/api')>();\n"
      + '  return { ...actual, apiFetch: …, apiFetchRaw: … };\n'
      + '});',
    carveOuts: [],
  },
  {
    module: '@/lib/store-registry',
    resolvesTo: 'apps/desktop/src/lib/store-registry.ts',
    policy: 'must-spread',
    mustOverride: [],
    minMocks: 10,
    why:
      'P0-225 files this under store seeding; it is not a store. It is three free functions '
      + 'and two Maps, so it takes the @/lib/api conversion. Two of the three exports are '
      + 'Map.set and are safe real; `resetAllStores` is the one with teeth.',
    fix:
      "vi.mock('@/lib/store-registry', async (importOriginal) => {\n"
      + "  const actual = await importOriginal<typeof import('@/lib/store-registry')>();\n"
      + '  return { ...actual, resetAllStores: vi.fn() };\n'
      + '});',
    carveOuts: [
      {
        file: 'apps/desktop/src/features/sidebar/__tests__/models-tab-explains-an-empty-panel.test.tsx',
        rule: 'must-spread',
        reason:
          'drives settings-models-tab.tsx, which agent 45D owned during wave 45; two agents '
          + 'writing one file loses work. Inherited verbatim from the p0-225 gate as PENDING_45D.',
      },
    ],
  },
  {
    module: '@/stores/toolsStore',
    resolvesTo: 'apps/desktop/src/stores/toolsStore.ts',
    policy: 'no-mock',
    minMocks: 0,
    why:
      'P0-225. Eight files carried a two-member double for a store with nine state fields and '
      + 'twelve actions, and useSendMessage.ts calls three of the missing actions inside '
      + '`onToolEvent`, a fire-and-forget SSE handler. A zustand store is a singleton, so even '
      + 'a SPREADING mock is wrong here — the fix is to seed the real store.',
    fix:
      'seedStore(useToolsStore, { … }) in a beforeEach, from\n'
      + 'apps/desktop/src/stores/__tests__/support/seed-store.ts',
    carveOuts: [],
  },
  {
    module: 'electron-log',
    policy: 'leave-alone',
    minMocks: 0,
    why:
      'A main-process module that does not exist in jsdom. A hand-listed double of a module '
      + 'with no renderer-side real cannot drift out of step with one, and spreading it would '
      + 'import Electron into a renderer test. Counted and printed so the decision is visible.',
    carveOuts: [],
  },
  {
    module: 'electron-store',
    policy: 'leave-alone',
    minMocks: 0,
    why: 'Same as electron-log: main-process only, nothing in jsdom for a double to drift from.',
    carveOuts: [],
  },
];

/**
 * Every `vi.mock('<module>', …)` call in a source, with its factory block.
 *
 * GLOBAL, unlike p0-218's `exec`, which saw only the first call per file. The
 * braces are balanced by counting parentheses from the `vi.mock(` so the whole
 * factory is captured whatever its formatting — the thing p0-225's
 * `\(\s*\)\s*=>` arrow matcher could not do.
 *
 * @param {string} src
 * @param {string} moduleId
 * @returns {Array<{block: string, automock: boolean, index: number}>}
 */
export function findMockCalls(src, moduleId) {
  const escaped = moduleId.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const re = new RegExp(String.raw`vi\.mock\((['"])${escaped}\1\s*(,|\))`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    let depth = 0;
    let end = -1;
    for (let i = m.index; i < src.length; i++) {
      const c = src[i];
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) {
      // An unbalanced call is not a violation and not a pass — the caller turns
      // it into exit 2. Guessing at it would be the gate inventing a verdict.
      out.push({ block: src.slice(m.index), automock: false, index: m.index, unbalanced: true });
      continue;
    }
    out.push({ block: src.slice(m.index, end + 1), automock: m[2] === ')', index: m.index });
    re.lastIndex = end;
  }
  return out;
}

/** Does this factory spread the real module? */
export function spreadsOriginal(block) {
  return block.includes('importOriginal') && block.includes('...actual');
}

/**
 * Is `name` an explicitly provided key of this factory's returned object?
 *
 * A key sits after `{`, after `,` or at the start of a line. p0-218 learned this
 * the hard way: matching only the newline form reported four single-line mocks
 * as leaking when they were not, and a gate that is wrong about four files is a
 * gate people learn to ignore.
 */
export function overrides(block, name) {
  return new RegExp(String.raw`(^|[\n{,])\s*${name}\s*[,:]`).test(block);
}

/**
 * Audit one file's source against the whole table.
 *
 * @param {string} rel POSIX-relative path, as the report spells it
 * @param {string} src
 * @returns {{violations: Array<{module: string, rule: string, file: string, detail: string}>,
 *            seen: Map<string, number>,
 *            unparseable: string[]}}
 */
export function auditSource(rel, src) {
  const violations = [];
  const seen = new Map();
  const unparseable = [];

  for (const entry of MOCK_POLICY) {
    const calls = findMockCalls(src, entry.module);
    if (calls.length) seen.set(entry.module, (seen.get(entry.module) ?? 0) + calls.length);

    for (const call of calls) {
      if (call.unbalanced) {
        unparseable.push(`${rel} :: vi.mock('${entry.module}') — parentheses never balance`);
        continue;
      }
      if (entry.policy === 'leave-alone') continue;

      if (entry.policy === 'no-mock') {
        violations.push({
          module: entry.module,
          rule: 'no-mock',
          file: rel,
          detail: `mocks ${entry.module}, which may not be mocked at all`,
        });
        continue;
      }

      // must-spread
      if (call.automock) continue; // vitest auto-stubs every export: nothing hand-listed
      if (!spreadsOriginal(call.block)) {
        violations.push({
          module: entry.module,
          rule: 'must-spread',
          file: rel,
          detail: `hand-lists the exports of ${entry.module}`,
        });
        continue;
      }
      for (const name of entry.mustOverride ?? []) {
        if (!overrides(call.block, name)) {
          violations.push({
            module: entry.module,
            rule: 'must-name',
            file: rel,
            detail: `spreads ${entry.module} without overriding ${name}`,
          });
        }
      }
    }
  }

  return { violations, seen, unparseable };
}

/**
 * Walk the desktop tree once and audit every test file against the table.
 *
 * ONE walk, shared with every other script gate through `census()`, so the skip
 * list is the repository's and not this gate's. Every enumerated path is
 * accounted for exactly once or this returns exit 2 — file-census's rule,
 * inherited rather than re-derived.
 *
 * @typedef {{module: string, rule: string, file: string, detail: string}} MockViolation
 * @typedef {{module: string, rule: string, file: string, reason: string, why: string}} StaleCarveOut
 *
 * @param {{root: string, label?: string}} args
 * @returns {{exitCode: 0|1|2, lines: string[], violations: MockViolation[],
 *            allViolations: MockViolation[], blockers: string[],
 *            seen: Map<string, number>, staleCarveOuts: StaleCarveOut[], filesRead: number}}
 */
export function auditTree({ root, label = 'mock-policy' }) {
  const lines = [];
  const blockers = [];
  const violations = [];
  const seen = new Map();
  const unparseable = [];

  const toRel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const c = census(root, toRel);

  const over = oversizeError(label, c.oversized);
  if (over) blockers.push(over);

  const notATest = new Map();
  const tests = [];
  for (const rel of c.script) {
    if (TEST_FILE.test(rel)) tests.push(rel);
    else notATest.set('not-a-test-file', (notATest.get('not-a-test-file') ?? 0) + 1);
  }

  const acct = accountingError(label, c.total, c.script.length, c.skipped);
  if (acct) blockers.push(acct);

  // This module's own source quotes every module name it polices, in `why`
  // strings and in `fix` snippets, so a text scan finds itself. So does the
  // vitest file that drives it. Both are excluded BY PATH, named here rather
  // than by a `continue` nobody can see.
  const SELF = [
    'scripts/lib/mock-policy.mjs',
    'apps/desktop/src/lib/__tests__/p0-228-mock-policy.test.ts',
  ];

  let filesRead = 0;
  for (const rel of tests) {
    if (SELF.includes(rel)) continue;
    const abs = path.join(root, rel);
    const { text, bytes } = readTextBounded(abs);
    if (text === null) {
      blockers.push(`${rel} is ${bytes} bytes, over the read bound, so it was not audited.`);
      continue;
    }
    filesRead += 1;
    const r = auditSource(rel, text);
    violations.push(...r.violations);
    unparseable.push(...r.unparseable);
    for (const [k, v] of r.seen) seen.set(k, (seen.get(k) ?? 0) + v);
  }

  if (unparseable.length) {
    blockers.push(
      `${unparseable.length} vi.mock call(s) could not be parsed, so they were NOT audited:\n  `
      + unparseable.join('\n  '),
    );
  }

  lines.push(
    `[${label}] walked ${c.total} file(s); ${c.script.length} script, of which ${tests.length} are tests; `
    + `${filesRead} audited.`,
  );
  for (const entry of MOCK_POLICY) {
    const n = seen.get(entry.module) ?? 0;
    lines.push(
      `[${label}]   ${entry.policy.padEnd(12)} ${entry.module.padEnd(24)} ${n} mock(s)`
      + (entry.policy === 'leave-alone' ? ' — deliberately not ruled on' : ''),
    );
    if (n < entry.minMocks) {
      blockers.push(
        `${entry.module} has a floor of ${entry.minMocks} mock(s) and the walk found ${n}.\n`
        + '  A scanner that stopped finding its subject compares an empty set to an empty set\n'
        + '  and passes. Either the module moved, or the alias was renamed, or this floor is\n'
        + '  stale — none of which is a verdict about anyone\'s code.',
      );
    }
    // THE FLOOR CANNOT PROTECT A `no-mock` ROW, because zero IS its correct
    // answer. So the module's own source is checked instead: if
    // `@/stores/toolsStore` is renamed, every scan for it returns nothing and
    // the rule silently stops existing while its green tick keeps appearing.
    // This turns that into exit 2.
    if (entry.resolvesTo && !fs.existsSync(path.join(root, entry.resolvesTo))) {
      blockers.push(
        `${entry.module} is policed as ${entry.policy}, and the file it names —\n`
        + `  ${entry.resolvesTo} — is not on disk. Every scan for this module therefore\n`
        + '  returns nothing, and a rule that matches nothing is not a rule. Update\n'
        + '  MOCK_POLICY in scripts/lib/mock-policy.mjs, or remove the row on purpose.',
      );
    }
  }

  // A carve-out that outlives its reason is how an exception list becomes a
  // baseline. Checked in BOTH directions: the file still exists, and it still
  // violates the rule the carve-out excuses.
  const staleCarveOuts = [];
  for (const entry of MOCK_POLICY) {
    for (const co of entry.carveOuts ?? []) {
      const stillViolates = violations.some(
        (v) => v.file === co.file && v.module === entry.module && v.rule === co.rule,
      );
      if (!stillViolates) {
        staleCarveOuts.push({
          ...co,
          module: entry.module,
          why: fs.existsSync(path.join(root, co.file))
            ? 'the file no longer violates this rule'
            : 'the file no longer exists',
        });
      }
    }
  }

  const excused = new Set();
  for (const entry of MOCK_POLICY) {
    for (const co of entry.carveOuts ?? []) excused.add(`${co.file}::${entry.module}::${co.rule}`);
  }
  const live = violations.filter((v) => !excused.has(`${v.file}::${v.module}::${v.rule}`));

  const exitCode = blockers.length > 0 ? 2 : live.length > 0 || staleCarveOuts.length > 0 ? 1 : 0;
  return { exitCode, lines, violations: live, allViolations: violations, blockers, seen, staleCarveOuts, filesRead };
}

/** The fix text for a module, for a failure message. */
export function fixFor(moduleId) {
  const e = MOCK_POLICY.find((x) => x.module === moduleId);
  return e && e.fix ? e.fix : '';
}
