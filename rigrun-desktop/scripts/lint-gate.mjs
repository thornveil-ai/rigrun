// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P4-4 — make a lint error block a merge.
 *
 * THE PROBLEM THIS SOLVES IS NOT "LINT IS NOT RUN"
 * ------------------------------------------------
 * `react-hooks/rules-of-hooks` was installed the entire time. It reported four
 * real violations in CitationLink.tsx — a component every cited assistant
 * message mounts — while `tsc` and 635 tests passed and a hooks-order crash
 * took the running app down. The rule that would have caught it was sitting in
 * eslint.config.mjs the whole time, correct and unread.
 *
 * The reason nobody read it is arithmetic. `npm run lint` exits 1 on a
 * pre-existing 89-error baseline, `npm run check` is `lint && typecheck &&
 * test`, so the whole command dies on error #1 and typecheck and test never
 * run at all. A gate that is red on a clean checkout is not a gate. It is
 * strictly worse than no gate, because it teaches everyone that the command is
 * broken and the correct response to it is to skip it — and it hides the two
 * checks behind it that WERE green.
 *
 * So there are exactly three options and only one of them is honest:
 *
 *   (a) FIX ALL 89. 35 of them are `react-hooks/set-state-in-effect` and 22 are
 *       `react-hooks/refs` — the React Compiler rules, each a behavioural
 *       refactor of a live component. Doing that as a side effect of installing
 *       a CI gate is how you ship a regression nobody is looking for, and the
 *       brief for this work says explicitly not to.
 *
 *   (b) TURN THE RULES OFF, or drop them to `warn`. This is what the dead CI
 *       file did with `continue-on-error: true`. It deletes the finding rather
 *       than the defect, and it would have deleted the CitationLink finding
 *       too.
 *
 *   (c) BASELINE AND BLOCK NEW. Record the 85 that survive, to the file and
 *       rule, and fail on anything that is not in that record. Existing debt
 *       stays visible and stays counted; new debt cannot be added. This is (c).
 *
 * WHAT MAKES THIS DIFFERENT FROM A SUPPRESSION FILE
 * -------------------------------------------------
 * Two things, both borrowed from EXPECTED_UNREACHABLE in reachability.spec.ts,
 * which is the only exception list in this repo that has not rotted.
 *
 *   1. THE BASELINE CAN ONLY SHRINK. Fixing an error and leaving the baseline
 *      alone FAILS the run, with the count it expected and the count it found.
 *      A baseline that silently absorbs improvements is a baseline that can
 *      also silently absorb a fix being reverted.
 *
 *   2. SOME RULES ARE NEVER BASELINEABLE. `react-hooks/rules-of-hooks` is at
 *      zero as of P4-4 and may never go above it, baseline or no baseline. It
 *      is the rule in the story. A violation of it is a crash, not a smell.
 *
 * Usage:
 *   node scripts/lint-gate.mjs             # gate: fail on new or never-baseline errors
 *   node scripts/lint-gate.mjs --update    # rewrite the baseline from current state
 *   node scripts/lint-gate.mjs --summary   # print the per-rule breakdown and exit 0
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { census, oversizeError } from './lib/file-census.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASELINE = path.join(ROOT, 'eslint-baseline.json');

/**
 * FINISH.md P3-362 — PREFLIGHT, because eslint's read is not ours to bound.
 *
 * `eslint.lintFiles(['.'])` opens every file it selects, inside a library. When
 * a peer's in-flight write left `electron/main/ollama-manager.ts` at 1.37 GB,
 * this gate died with
 *
 *     RangeError: Invalid string length
 *
 * from inside eslint, naming no file and no rule. Everyone who saw it read it
 * as the gate being broken, and had to go and find the real cause by hand.
 *
 * There is no option to hand eslint a size bound, so the check happens BEFORE
 * it runs: one census walk, and if anything under ROOT is over the bound the
 * gate names it and exits 2. That is a few hundred stat() calls against a lint
 * run measured in tens of seconds, and it converts an unattributable crash into
 * one line that says which file and how big.
 */
function refuseOversizedTree() {
  const toRel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
  const err = oversizeError('lint-gate', census(ROOT, toRel).oversized);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

/**
 * Rules that may never appear, at any count, in any file.
 *
 * The bar for this list is: a violation is a runtime crash or a security hole,
 * AND the repo is currently at zero so adding it does not make the gate red on
 * a clean checkout. Anything that fails the second half belongs in the baseline
 * until someone pays it down and promotes it here — that promotion is the
 * intended way this list grows.
 *
 * `react-hooks/rules-of-hooks`: four violations lived in
 * packages/markdown-renderer/src/components/CitationLink.tsx behind a comment
 * that said "All hooks must be called before any early returns". Fixed in P4-4.
 * A conditional hook is a "Rendered more hooks than during the previous render"
 * crash the first time the condition changes on a mounted component; it is
 * never a style question.
 */
const NEVER_BASELINE = ['react-hooks/rules-of-hooks'];

const norm = (p) => path.relative(ROOT, p).split(path.sep).join('/');

/**
 * Run ESLint over the same subject as `npm run lint` (`eslint .`).
 *
 * Through the Node API rather than by parsing `--format json` off a child
 * process, because the exit code of `eslint .` is the thing being replaced and
 * shelling out to the command being replaced invites the two to disagree. The
 * config, and therefore `globalIgnores`, is identical — that matters more here
 * than usual: the QA crawls write generated route stubs into
 * `.next-reachability*`, and one run that reached the artifacts route pushed
 * this baseline from 89 to 188 in files nobody wrote. eslint.config.mjs ignores
 * those directories; this inherits the ignore rather than reimplementing it.
 */
async function lint() {
  const eslint = new ESLint({ cwd: ROOT });
  return eslint.lintFiles(['.']);
}

/** { "path/to/file.tsx": { "rule-id": count } } — errors only, warnings are not gated. */
function toCounts(results) {
  const out = {};
  for (const r of results) {
    const file = norm(r.filePath);
    for (const m of r.messages) {
      if (m.severity !== 2) continue;
      const rule = m.ruleId ?? '(no-rule)';
      out[file] ??= {};
      out[file][rule] = (out[file][rule] ?? 0) + 1;
    }
  }
  return out;
}

function total(counts) {
  let n = 0;
  for (const rules of Object.values(counts)) for (const c of Object.values(rules)) n += c;
  return n;
}

function byRule(counts) {
  const out = {};
  for (const rules of Object.entries(counts)) {
    for (const [rule, c] of Object.entries(rules[1])) out[rule] = (out[rule] ?? 0) + c;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

refuseOversizedTree();

const results = await lint();
const current = toCounts(results);
const warnings = results.reduce((n, r) => n + r.warningCount, 0);

if (process.argv.includes('--summary')) {
  console.log(`errors ${total(current)}, warnings ${warnings}`);
  for (const [rule, n] of Object.entries(byRule(current))) {
    console.log(`  ${String(n).padStart(4)}  ${rule}`);
  }
  process.exit(0);
}

if (process.argv.includes('--update')) {
  const payload = {
    _comment:
      'Generated by scripts/lint-gate.mjs --update. Pre-existing eslint ERRORS, by file and ' +
      'rule. New errors fail CI; fixing one and not regenerating this file also fails CI, so ' +
      'this number can only go down. Do not hand-edit: regenerate.',
    _neverBaseline: NEVER_BASELINE,
    totalErrors: total(current),
    files: Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b))),
  };
  fs.writeFileSync(BASELINE, JSON.stringify(payload, null, 2) + '\n');
  console.log(`lint-gate: baseline written — ${payload.totalErrors} errors across ${
    Object.keys(current).length
  } files.`);
  process.exit(0);
}

if (!fs.existsSync(BASELINE)) {
  console.error(`lint-gate: ${norm(BASELINE)} is missing. Run: npm run lint:baseline`);
  process.exit(2);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
const recorded = baseline.files ?? {};

/** Errors above what the baseline allows, plus everything in NEVER_BASELINE. */
const newErrors = [];
/** Errors below what the baseline records: good news the baseline has not absorbed. */
const fixed = [];
/** Errors of a rule that is never allowed, wherever they are. */
const forbidden = [];

for (const [file, rules] of Object.entries(current)) {
  for (const [rule, count] of Object.entries(rules)) {
    if (NEVER_BASELINE.includes(rule)) {
      forbidden.push({ file, rule, count });
      continue;
    }
    const was = recorded[file]?.[rule] ?? 0;
    if (count > was) newErrors.push({ file, rule, was, now: count });
  }
}

for (const [file, rules] of Object.entries(recorded)) {
  for (const [rule, was] of Object.entries(rules)) {
    const now = current[file]?.[rule] ?? 0;
    if (now < was) fixed.push({ file, rule, was, now });
  }
}

const currentTotal = total(current);
console.log(
  `lint-gate: ${currentTotal} errors now, ${baseline.totalErrors} in the baseline, ` +
    `${warnings} warnings (not gated).`,
);

let failed = false;

if (forbidden.length) {
  failed = true;
  console.error('');
  console.error('lint-gate: rules that are NEVER baselineable were violated.');
  console.error('These are crash-class, not style. Fix the code; there is no suppression path.');
  for (const f of forbidden) {
    console.error(`  ${f.file}: ${f.count}x ${f.rule}`);
  }
}

if (newErrors.length) {
  failed = true;
  console.error('');
  console.error('lint-gate: NEW lint errors — these are not in the baseline.');
  console.error('The baseline records pre-existing debt so that new debt is visible. Fix these.');
  for (const e of newErrors) {
    console.error(`  ${e.file}: ${e.rule} — baseline allows ${e.was}, found ${e.now}`);
  }
}

if (fixed.length) {
  failed = true;
  console.error('');
  console.error('lint-gate: errors were FIXED and the baseline still records them.');
  console.error('That is good news the gate cannot accept silently: a baseline that absorbs');
  console.error('improvements on its own will absorb a revert on its own too. Lock it in with:');
  console.error('    npm run lint:baseline');
  for (const e of fixed) {
    console.error(`  ${e.file}: ${e.rule} — baseline records ${e.was}, found ${e.now}`);
  }
}

if (!failed) {
  console.log('lint-gate: clean — no new errors, and no crash-class rule violated.');
  printCoverageNote('lint-gate', [
    'EVERY ERROR ALREADY IN THE BASELINE. This gate blocks NEW errors; the recorded ones are still\n'
      + 'there and still wrong. \'Clean\' means \'no worse\', not \'no errors\'.',
    'EVERY WARNING, AT ANY COUNT. Warnings are printed and gated by nothing.',
    'ANY RULE ESLINT IS NOT CONFIGURED TO RUN. The subject is exactly `eslint .` -- a defect class\n'
      + 'with no rule enabled for it is not a finding here.',
  ]);
}

process.exit(failed ? 1 : 0);
