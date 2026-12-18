#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// check-readme-counts.mjs -- FINISH.md P0-123.
//
// WHY THIS EXISTS. check-nist-counts.mjs already proved the shape of the
// problem for one family of figures: a number published in prose has no owner,
// so it stops being true silently and stays published for months. The README
// carried a second family with the same defect and no gate at all. Measured on
// 2026-08-26, before this script:
//
//   published             actual   drift
//   --------------------  -------  ------------------------------------------
//   3,409 Go test funcs   3,932    stale by 523
//   270 Go test files     500      stale by 230
//   538 Vitest cases      1,201    stale by 663
//   40 Vitest suites      117      stale by 77
//   148 Playwright tests  207      stale by 59
//   13 Playwright specs   24       stale by 11
//   6,840 total tests     5,340    WRONG DIRECTION -- it counted 2,745 Flutter
//                                  tests from a DIFFERENT repository
//   Electron 33           40.6.0   seven majors behind, in a badge AND in the
//                                  tech-stack table
//   15 Zustand stores     21
//   11 internal packages  6
//
// Every one of those sat in the first screen and a half a stranger reads. The
// 6,840 is the worst, and not because it is the largest error: it is the only
// one that was too BIG, and it was too big because it summed a suite that lives
// in another repository. A number nobody can re-derive drifts in whichever
// direction flatters the author.
//
// WHAT IS GATED, AND WHAT IS NOT.
//
// Everything below is derived from `git ls-files` plus a grep -- tracked files
// only, because an untracked file is not part of the published product and must
// not inflate a published figure. Same rule as check-nist-counts.mjs, same
// reason.
//
// ONE PUBLISHED FIGURE IS NOT DERIVABLE HERE, and is named rather than dropped:
// the Vitest CASE count (1,201) is a RUNTIME number. `it.each` and loops mint
// cases no static scan can see -- statically the same 117 files yield 1,131
// `it(`/`test(` calls. Running the suite from a gate would turn a 2-second check
// into a 30-second one on every push. So this script gates
//
//   * the Vitest FILE count, which is static, and
//   * the static 1,131, which the README publishes beside it as the static
//     figure precisely so the runtime one is not the only number on the row,
//
// and it gates the TOTAL by re-adding the three published row values, so an
// arithmetic slip is caught anyway. The uncovered surface is exactly one number
// moving without its file count moving -- which the suite reports on every run.
// Stated plainly, because an unstated gap is indistinguishable from an
// oversight.
//
//   node .github/scripts/check-readme-counts.mjs
//   node .github/scripts/check-readme-counts.mjs --list   # show every derivation
//   node .github/scripts/check-readme-counts.mjs --fix    # rewrite the README to the derived values

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIST = process.argv.includes('--list');
const FIX = process.argv.includes('--fix');

let failures = 0;
const fail = (msg) => { failures += 1; console.error(`FAIL  ${msg}`); };

function tracked(cwd, ...patterns) {
  try {
    return execFileSync('git', ['ls-files', '--', ...patterns], {
      cwd: join(ROOT, cwd),
      encoding: 'utf8',
    }).split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function grepCount(cwd, files, re) {
  let n = 0;
  for (const f of files) {
    const abs = join(ROOT, cwd, f);
    if (!existsSync(abs)) continue;
    const m = readFileSync(abs, 'utf8').match(re);
    if (m) n += m.length;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Derivations.
// ---------------------------------------------------------------------------

const goTestFiles = tracked('go-server', '*_test.go');
const goTestFuncs = grepCount('go-server', goTestFiles, /^func Test[A-Za-z0-9_]*/gm);
const goTestPkgs = new Set(goTestFiles.map((f) => f.replace(/\/[^/]*$/, ''))).size;

const vitestFiles = tracked('rigrun-desktop', '*.test.ts', '*.test.tsx');
const vitestStatic = grepCount('rigrun-desktop', vitestFiles, /^[ \t]*(?:it|test)(?:\.\w+)?\(/gm);

const e2eFiles = tracked('rigrun-desktop', 'apps/desktop/e2e/*.spec.ts');
const e2eTests = grepCount('rigrun-desktop', e2eFiles, /^[ \t]*test(?:\.\w+)?\(/gm);

const stores = tracked('rigrun-desktop', 'apps/desktop/src/stores/*.ts')
  .filter((f) => !f.includes('__tests__') && !f.endsWith('/index.ts')).length;
const internalPkgs = tracked('rigrun-desktop', 'packages/*/package.json').length;

// FINISH.md P0-661. The README publishes how many gates `npm run check` runs,
// and CONTRIBUTING.md prints a transcript of it. Both said FIVE while check.mjs
// ran sixteen -- stale by eleven, and ungated, because every claim in this file
// so far has been a count of TESTS. A published number is a published number.
const checkSource = readFileSync(join(ROOT, 'rigrun-desktop', 'scripts', 'check.mjs'), 'utf8');
const gatesBlock = checkSource.match(/const GATES\s*=\s*\[([\s\S]*?)\n\];/);
const checkGates = gatesBlock ? (gatesBlock[1].match(/^\s{4}name: '/gm) ?? []).length : NaN;

// The recorded eslint baseline. README called it "85-error" against a file that
// records 68; CONTRIBUTING quoted the same 85 in a transcript.
let eslintBaselineErrors = NaN;
try {
  eslintBaselineErrors = JSON.parse(
    readFileSync(join(ROOT, 'rigrun-desktop', 'eslint-baseline.json'), 'utf8'),
  ).totalErrors;
} catch {
  eslintBaselineErrors = NaN;
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'rigrun-desktop', 'package.json'), 'utf8'));
const electronRange = pkg.devDependencies?.electron ?? pkg.dependencies?.electron ?? '';
const electronMajor = Number((electronRange.match(/(\d+)/) ?? [])[1]);

const TARGET_REL = 'docs/README-REFERENCE.md';
const README = readFileSync(join(ROOT, TARGET_REL), 'utf8');

// The Test Suite rows, summed. The badge and the What's New paragraph publish
// this same figure and neither was gated; the badge read 5,341 against a table
// that sums to 6,293. NaN when the three rows cannot be found, which makes the
// claims that use it unresolvable rather than silently zero.
const publishedRowSum = (() => {
  const rows = [...README.matchAll(/^\| (?:Go test functions|Desktop unit cases|Desktop E2E) \| ([\d,]+) \|/gm)];
  if (rows.length !== 3) return NaN;
  return rows.reduce((a, m) => a + Number(m[1].replaceAll(',', '')), 0);
})();

// ---------------------------------------------------------------------------
// THE CLAIMS. Each is a literal that must appear in README.md, built from the
// derivation. A PHRASE rather than a bare number on purpose: "3,932" on its own
// could match anything anywhere in the file, and the property being enforced is
// that the number is right WHERE IT IS PUBLISHED, not merely present somewhere.
// ---------------------------------------------------------------------------

const group = (n) => n.toLocaleString('en-US');

const CLAIMS = [
  {
    name: 'go_test_functions',
    value: goTestFuncs,
    must: `**${group(goTestFuncs)} test functions**`,
    where: 'tracked go-server/**/*_test.go, lines matching /^func Test/',
  },
  {
    name: 'go_test_functions_table',
    value: goTestFuncs,
    must: `| Go test functions | ${group(goTestFuncs)} |`,
    where: 'same derivation, Test Suite table',
  },
  {
    name: 'go_test_files',
    value: goTestFiles.length,
    must: `in ${goTestFiles.length} files across ${goTestPkgs} packages`,
    where: 'count of tracked go-server/**/*_test.go and their distinct directories',
  },
  {
    name: 'go_test_files_table',
    value: goTestFiles.length,
    must: `| ${goTestFiles.length} files, ${goTestPkgs} packages |`,
    where: 'same derivation, Test Suite table',
  },
  {
    name: 'vitest_files',
    value: vitestFiles.length,
    must: `across ${vitestFiles.length} files`,
    where: 'tracked rigrun-desktop/**/*.test.ts(x)',
  },
  {
    name: 'vitest_files_table',
    value: vitestFiles.length,
    must: `| ${vitestFiles.length} files |`,
    where: 'same derivation, Test Suite table',
  },
  {
    name: 'vitest_static_cases',
    value: vitestStatic,
    must: `gives ${group(vitestStatic)}`,
    where: 'static it(/test( calls in those files -- the figure the README names as static',
  },
  {
    name: 'e2e_tests',
    value: e2eTests,
    must: `**${e2eTests} Playwright E2E tests** across ${e2eFiles.length} spec files`,
    where: 'tracked apps/desktop/e2e/*.spec.ts, lines matching /^\\s*test(/',
  },
  {
    name: 'e2e_tests_table',
    value: e2eTests,
    must: `| Desktop E2E | ${e2eTests} |`,
    where: 'same derivation, Test Suite table',
  },
  {
    name: 'e2e_specs_table',
    value: e2eFiles.length,
    must: `| ${e2eFiles.length} spec files |`,
    where: 'same derivation, Test Suite table',
  },
  {
    name: 'zustand_stores',
    value: stores,
    must: `# ${stores} Zustand stores`,
    where: 'tracked apps/desktop/src/stores/*.ts, excluding tests and the barrel',
  },
  {
    name: 'zustand_stores_stack',
    value: stores,
    must: `Lightweight state management (${stores} stores)`,
    where: 'same derivation, Tech Stack table',
  },
  {
    name: 'internal_packages',
    value: internalPkgs,
    must: `# ${internalPkgs} internal packages`,
    where: 'tracked rigrun-desktop/packages/*/package.json',
  },
  {
    name: 'check_gate_count',
    value: checkGates,
    must: `# ${checkGates} gates:`,
    where: 'the GATES array in rigrun-desktop/scripts/check.mjs',
  },
  {
    name: 'eslint_baseline_errors',
    value: eslintBaselineErrors,
    must: `recorded ${eslintBaselineErrors}-error baseline`,
    where: 'rigrun-desktop/eslint-baseline.json, totalErrors',
  },
  {
    name: 'test_total_badge',
    // The badge and the Test Suite total are the same figure published twice,
    // and only one of them was gated: the badge said 5,341 while the table it
    // links to summed to 6,293. A badge is the first number a reader sees.
    // Derived from the published ROWS, which is what the Total row is checked
    // against below -- the three rows are each derived from the tree by the
    // claims above, so this cannot launder a wrong row into a right badge.
    value: publishedRowSum,
    must: `badge/tests-${group(publishedRowSum).replace(',', '%2C')}%20in%20this%20repo`,
    where: 'the three Test Suite rows, summed',
  },
  {
    name: 'test_total_prose',
    value: publishedRowSum,
    must: `Plus: **${group(publishedRowSum)} tests in this repository**`,
    where: "same derivation, the What's New paragraph",
  },
  {
    name: 'go_test_functions_floor',
    value: goTestFuncs,
    must: `so ${group(goTestFuncs)}\nis a floor, not a ceiling`,
    where: 'same derivation, the sentence under the Test Suite table',
  },
  {
    name: 'electron_major_badge',
    value: electronMajor,
    must: `badge/Electron-${electronMajor}-`,
    where: `rigrun-desktop/package.json declares electron ${electronRange}`,
  },
  {
    name: 'electron_major_stack',
    value: electronMajor,
    must: `| **Electron ${electronMajor}** |`,
    where: 'same derivation, Tech Stack table',
  },
];

// Read by the check below and by --fix, so it is declared before both.
const rowRe = /^\| (?:Go test functions|Desktop unit cases|Desktop E2E) \| ([\d,]+) \|/gm;

// ---------------------------------------------------------------------------
// --fix -- FINISH.md P3-215.
//
// THE PROBLEM WITH THIS GATE, WHICH IS REAL
// -----------------------------------------
// Every claim above is a COUNT OF TESTS. Adding a test therefore breaks the
// build, and this gate drifted red three times during one agent's session and
// was red again at the start of Wave 37 for no reason other than that the wave
// had added tests. A gate that is usually red is one people learn to ignore --
// P0-128's failure mode arriving through the opposite door, and worse here than
// there, because this gate is the only thing standing between the README and
// the 6,840 it used to publish.
//
// WHAT WAS NOT DONE, AND WHY
// --------------------------
// A TOLERANCE BAND was considered and rejected. "Within 5%" means a README that
// is quietly wrong by 4% is green, and the drift this gate was built for --
// 3,409 published against 3,932 actual -- started small. The published number is
// either the number or it is not.
//
// DERIVING AT RENDER TIME was considered and rejected: GitHub serves README.md
// as a static file, so there is no render step to hook.
//
// WHAT WAS DONE
// -------------
// The counts stay exact and the REMEDY becomes one command. --fix locates each
// published claim by its own shape -- the literal above, with its numbers
// turned into wildcards -- rewrites it to the derived value, and re-adds the
// Test Suite total from the rows it just corrected. It refuses to guess: a
// claim whose pattern matches zero times or more than once is reported and left
// alone, because the failure mode of a careless rewrite is a README that says
// something nobody wrote.
//
// So the gate is still exact, still fails on real drift, and no longer costs
// anyone a manual hunt through fifteen substrings.
//
//   node .github/scripts/check-readme-counts.mjs --fix
//
// It prints every change and exits non-zero if anything is left over, so it is
// safe as a wave-end step and cannot be mistaken for a pass.
// ---------------------------------------------------------------------------

/**
 * The claim's own literal, with every number turned into a wildcard.
 *
 * Derived from `must` rather than hand-written per claim, because a table of
 * regexes maintained beside the literals is one fact written twice -- which is
 * the defect half the gates in this directory exist to catch.
 */
function claimPattern(must) {
  const escaped = must.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The wildcard must END IN A DIGIT. Written as [\\d,]+ it also swallowed the
  // COMMA after "gives 1,319," and rewrote the sentence to "gives 1,282 because".
  // A --fix that edits prose it was not asked to edit is worse than no --fix.
  return new RegExp(escaped.replace(/[\d,]*\d/g, '[\\d,]*\\d'), 'g');
}

function applyFix() {
  let text = README;
  const changed = [];
  const unresolved = [];

  for (const c of CLAIMS) {
    if (!Number.isFinite(c.value)) {
      unresolved.push(`${c.name}: derivation produced no number; nothing to write`);
      continue;
    }
    if (text.includes(c.must)) continue;

    const hits = [...text.matchAll(claimPattern(c.must))];
    if (hits.length !== 1) {
      unresolved.push(
        `${c.name}: its published shape matches ${hits.length} place(s) in README.md, `
          + `so --fix will not guess. Expected: ${JSON.stringify(c.must)}`,
      );
      continue;
    }
    changed.push(`${c.name}: ${JSON.stringify(hits[0][0])} -> ${JSON.stringify(c.must)}`);
    text = text.slice(0, hits[0].index) + c.must + text.slice(hits[0].index + hits[0][0].length);
  }

  // The total is re-added from the ROWS AS THEY NOW READ, not from the
  // derivations -- the same reason the check below does it that way.
  const nowRows = [...text.matchAll(rowRe)].map((m) => Number(m[1].replaceAll(',', '')));
  const totalNow = text.match(/^\| \*\*Total\*\* \| \*\*([\d,]+)\*\* \|/m);
  if (nowRows.length === 3 && totalNow) {
    const summed = nowRows.reduce((a, b) => a + b, 0);
    if (Number(totalNow[1].replaceAll(',', '')) !== summed) {
      changed.push(`test_suite_total: ${totalNow[1]} -> ${group(summed)}`);
      text = text.replace(totalNow[0], `| **Total** | **${group(summed)}** |`);
    }
  } else {
    unresolved.push('the Test Suite table no longer has three labelled rows and a Total row; '
      + '--fix will not restructure it');
  }

  if (changed.length === 0 && unresolved.length === 0) {
    console.log('--fix: nothing to change; every published count already reproduces.');
    return 0;
  }
  if (changed.length > 0) {
    writeFileSync(join(ROOT, TARGET_REL), text);
    console.log(`--fix rewrote ${changed.length} published claim(s) in ${TARGET_REL}:`);
    for (const line of changed) console.log(`  ${line}`);
  }
  if (unresolved.length > 0) {
    console.error(`\n--fix could not resolve ${unresolved.length} claim(s):`);
    for (const line of unresolved) console.error(`  ${line}`);
    return 1;
  }
  return 0;
}

if (FIX) process.exit(applyFix());

for (const c of CLAIMS) {
  if (!Number.isFinite(c.value)) {
    fail(`${c.name}: derivation produced no number (source shape changed)`);
    continue;
  }
  if (!README.includes(c.must)) {
    fail(`README.md does not contain the derived claim for ${c.name}.\n`
      + `        expected substring: ${JSON.stringify(c.must)}\n`
      + `        derived from:       ${c.where}\n`
      + '        Run `node .github/scripts/check-readme-counts.mjs --fix` (or\n'
      + '        `npm run readme:counts:fix` from rigrun-desktop/) to rewrite it.\n'
      + '        If the code changed, update the README. If the README is right,\n'
      + '        this derivation is wrong -- fix it here, do not delete the claim.');
  }
}

// ---------------------------------------------------------------------------
// TOTAL. Re-added from the three PUBLISHED row values rather than from the
// derivations, because the failure this catches is arithmetic: a row corrected
// without the total being corrected with it. (The old 6,840 was the opposite
// failure -- a total summing rows from another repository -- and the per-row
// checks above are what catch that one.)
// ---------------------------------------------------------------------------

const rows = [...README.matchAll(rowRe)].map((m) => Number(m[1].replaceAll(',', '')));
const totalM = README.match(/^\| \*\*Total\*\* \| \*\*([\d,]+)\*\* \|/m);

if (rows.length !== 3) {
  fail(`expected 3 test-suite rows in README.md, found ${rows.length}. `
    + 'The Test Suite table shape changed; this gate reads it by row label.');
} else if (!totalM) {
  fail('no **Total** row found in the README Test Suite table.');
} else {
  const published = Number(totalM[1].replaceAll(',', ''));
  const summed = rows.reduce((a, b) => a + b, 0);
  if (published !== summed) {
    fail(`Test Suite total is ${group(published)} but its own rows sum to ${group(summed)} `
      + `(${rows.map(group).join(' + ')}).`);
  }
}

if (LIST) {
  console.log('Derived:');
  for (const c of CLAIMS) {
    console.log(`  ${c.name.padEnd(26)} ${String(c.value).padStart(6)}  ${c.where}`);
  }
  console.log(`  ${'vitest_runtime_cases'.padEnd(26)}      ?  NOT DERIVED HERE -- runtime only, see header`);
}

console.log(`Checked ${CLAIMS.length} derived README claim(s) plus the Test Suite total.`);
if (failures) {
  console.error(`\n${failures} README count problem(s).`);
  process.exit(1);
}
console.log('Every gated README count reproduces from the tree.');
