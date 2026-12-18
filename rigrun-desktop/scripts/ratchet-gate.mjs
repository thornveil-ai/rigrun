#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ratchet-gate -- A COUNTED CLASS EITHER HAS A CEILING OR IT IS A NEWSLETTER.
 *
 * FINISH.md P0-2840. Measured across four ledger rows: EVERY counted defect
 * class without a cap GREW between waves, and the one WITH a cap shrank.
 *
 *   seedStore remainder       14 -> 20, 11 -> 20, 11 -> 14, 8 -> 13 ...
 *   apiFetch<T> call sites    125 -> 132 (P0-294)
 *   never-passed props        21 -> 18, all twelve named components still there
 *   route-single-spelling     113 -> 92 -> 91, cap 150 untouched (P0-288)
 *
 * The last one is the only inventory in the set with a numeric ceiling, and it
 * is the only one that fell. So the remedy is not another migration helper and
 * not another census -- it is a committed number that MAY FALL AND MAY NOT
 * RISE. That is this file.
 *
 * ---------------------------------------------------------------------------
 * THE THREE EXIT CODES
 * ---------------------------------------------------------------------------
 *   0  every class is at or below its ceiling.
 *   1  a class ROSE above its ceiling. Your change added an instance.
 *   2  a scan could not run, or returned zero for a class whose ceiling is not
 *      zero. That is this gate failing, not your code.
 *
 * A count that FALLS is exit 0 with a loud notice naming the new number. It is
 * deliberately NOT a failure: WAVES.md records that `check-readme-counts` and
 * `i18n-gate` are red more often than green for exactly that reason, and a gate
 * that is usually red is one people learn to ignore. Lowering the committed
 * number is a one-line edit and the notice tells you the number to write.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS GATE CANNOT SEE, stated because a limit nobody states is a limit
 * that reads as coverage
 * ---------------------------------------------------------------------------
 * Every rule here is a TEXT SCAN, so each one proves a SPELLING, not a
 * behaviour. P0-2050 is the standing warning: the row's own grep for
 * `writeError(.*err.Error()` reported 30 and re-typing the parameter made the
 * COMPILER enumerate 34 -- four call sites split the concatenation across two
 * lines or used `fmt.Sprintf("%s: %v", role, err)` with no `.Error()` to grep
 * for. A ceiling over a grep holds the spellings somebody thought of.
 *
 * So a ceiling here is a floor under the problem, never a proof the class is
 * bounded. Where a TYPE can enumerate the class instead, the type wins and the
 * rule should be deleted from this file -- `writeError` is the worked example
 * and it is why P0-1654's count is 0 today.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(DESKTOP, '..');
const CEILINGS_FILE = path.join(DESKTOP, 'scripts', 'ratchet-ceilings.json');

const SKIP_DIRS = new Set([
  'node_modules', '.next', 'dist', 'out', 'coverage', '.git', 'release',
  'vendor', 'testdata', '.fvm', 'build',
]);

function walk(dir, exts, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, exts, out);
    else if (exts.some((e) => entry.endsWith(e))) out.push(full);
  }
  return out;
}

const isTestFile = (p) =>
  p.includes('__tests__') ||
  p.includes(`${path.sep}e2e${path.sep}`) ||
  /\.(test|spec)\.[jt]sx?$/.test(p) ||
  p.endsWith('_test.go');

/**
 * Count matches of `re` across `files`, skipping whole-line comments.
 *
 * P0-284: a paragraph explaining a defect must not count as an instance of it.
 * Every rule in this file therefore reads line by line and drops `//`, `*`,
 * `/*` and `#` lines before matching.
 */
function countMatches(files, re) {
  let total = 0;
  const perFile = new Map();
  for (const f of files) {
    let src;
    try {
      src = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    let n = 0;
    for (const line of src.split('\n')) {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('#')) continue;
      const m = line.match(re);
      if (m) n += m.length;
    }
    if (n > 0) {
      perFile.set(path.relative(REPO, f), n);
      total += n;
    }
  }
  return { total, perFile };
}

const tsFiles = () =>
  [
    ...walk(path.join(DESKTOP, 'apps', 'desktop', 'src'), ['.ts', '.tsx']),
    ...walk(path.join(DESKTOP, 'src'), ['.ts', '.tsx']),
    ...walk(path.join(DESKTOP, 'packages'), ['.ts', '.tsx']),
  ].filter((f) => !isTestFile(f) && !f.includes(`${path.sep}generated${path.sep}`));

const tsxFiles = () => tsFiles().filter((f) => f.endsWith('.tsx'));

const goFiles = () =>
  walk(path.join(REPO, 'go-server', 'internal'), ['.go']).filter((f) => !isTestFile(f));

/**
 * The TEST corpus -- the only rule below whose subject is test code.
 *
 * FINISH.md P0-225. Every other rule here reads product source and skips
 * tests; a store DOUBLE only ever lives in a test, so a rule that inherits the
 * usual corpus would count zero and hold at zero forever, which is the vacuous
 * pass this repository keeps finding. Stated here rather than left implicit.
 */
const testTsFiles = () =>
  [
    ...walk(path.join(DESKTOP, 'apps', 'desktop', 'src'), ['.ts', '.tsx']),
    ...walk(path.join(DESKTOP, 'src'), ['.ts', '.tsx']),
  ].filter((f) => isTestFile(f));

/**
 * THE RULES. Each one is a ledger row with a number attached.
 *
 * `row`    the ledger id, so a reader can look up why the class matters.
 * `why`    one sentence, in the language of the defect rather than the regex.
 * `files`  the corpus, computed so it cannot drift from a hand-written list.
 * `re`     GLOBAL regex; every match on a non-comment line is an instance.
 */
const RULES = [
  {
    key: 'apiFetchUnchecked',
    row: 'P0-294',
    why: 'apiFetch<T> is a CAST, not a check: a response missing a field kills the render, and the count went 125 -> 132 between waves',
    files: tsFiles,
    re: /apiFetch</g,
  },
  {
    key: 'problemDetailRawError',
    row: 'P0-2052',
    why: 'a raw transport error written into the RFC 7807 Detail field, which api.ts:923 reads and joinProblem puts on the screen',
    files: goFiles,
    re: /Detail:\s+[A-Za-z_][A-Za-z0-9_]*\.Error\(\)/g,
  },
  {
    key: 'httpErrorPastBothEnvelopes',
    row: 'P0-2052',
    why: 'http.Error writes plain text past BOTH error envelopes, so the client has no problem document to parse',
    files: goFiles,
    re: /http\.Error\(w/g,
  },
  {
    // FINISH.md P0-225, and the row's OWN correction about the order of work:
    // "land the ceiling BEFORE the conversions, not after, or it will convert
    // into a tree that is adding doubles faster than it removes them."
    //
    // `seedStore` and its gate have existed since wave 47 and every one of
    // these counts has GROWN in every wave since: conversationStore 14 -> 20
    // -> 21 -> 23, SendMessageContext 11 -> 20 -> 22, researchStore 11 -> 16.
    // A facility with no ceiling is a facility new tests are written around.
    //
    // toolsStore and @/lib/store-registry are NOT here: mock-policy-gate
    // already rules on those two (no-mock and must-spread). This rule covers
    // the nine that nothing ruled on, plus the SendMessageContext double,
    // which is the same defect wearing a context instead of a store.
    key: 'storeDoubleMocks',
    row: 'P0-225',
    why: 'a hand-written double for a first-party store or context, which can invent a shape the product then calls -- seed the real store with seedStore() instead',
    files: testTsFiles,
    re: /vi\.mock\(\s*['"](?:@\/stores\/(?:conversationStore|researchStore|contentPanelStore|artifactStore|projectStore|imagegenStore|skillsStore|codegenStore)|[^'"]*SendMessageContext)['"]/g,
  },
  {
    key: 'inlineHoverStyleAssignment',
    row: 'P0-2741',
    why: 'a hover painted by assigning event.currentTarget.style instead of a class, which no stylesheet, theme or token can reach',
    files: tsxFiles,
    re: /currentTarget\.style/g,
  },
];

function loadCeilings() {
  try {
    return JSON.parse(readFileSync(CEILINGS_FILE, 'utf8'));
  } catch (e) {
    console.error(`EXIT 2  cannot read ${path.relative(REPO, CEILINGS_FILE)}: ${e.message}`);
    console.error('        Without committed ceilings this gate measures nothing.');
    process.exit(2);
  }
}

function main() {
  const write = process.argv.includes('--write');
  const ceilings = loadCeilings();
  const results = [];
  let worst = 0;

  for (const rule of RULES) {
    const declared = ceilings.ceilings?.[rule.key];
    if (typeof declared !== 'number') {
      console.error(`EXIT 2  no ceiling committed for rule "${rule.key}". Add one to ratchet-ceilings.json.`);
      process.exit(2);
    }
    const files = rule.files();
    if (files.length === 0) {
      console.error(`EXIT 2  rule "${rule.key}" scanned ZERO files. The corpus moved; this is the gate failing.`);
      process.exit(2);
    }
    const { total, perFile } = countMatches(files, rule.re);
    if (total === 0 && declared > 0) {
      console.error(
        `EXIT 2  rule "${rule.key}" found 0 instances against a committed ceiling of ${declared}. ` +
          'A class does not empty itself; the scan is broken.',
      );
      process.exit(2);
    }
    results.push({ rule, declared, total, perFile, files: files.length });
    if (total > declared) worst = 1;
  }

  console.log('ratchet-gate -- a counted class either has a ceiling or it is a newsletter (P0-2840)\n');

  const fell = [];
  for (const r of results) {
    const verb = r.total > r.declared ? 'ROSE' : r.total < r.declared ? 'fell' : 'held';
    const mark = r.total > r.declared ? 'FAIL' : 'ok  ';
    console.log(
      `${mark}  ${r.rule.key.padEnd(30)} ${String(r.total).padStart(4)} / ${String(r.declared).padEnd(4)} ` +
        `${verb}   [${r.rule.row}] over ${r.files} files`,
    );
    if (r.total > r.declared) {
      console.log(`        ${r.rule.why}`);
      const top = [...r.perFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
      for (const [f, n] of top) console.log(`        ${String(n).padStart(4)}  ${f}`);
      console.log(
        '        The ceiling is not raised to make this pass. Either the new instance goes, ' +
          'or the ceiling is raised DELIBERATELY with the reason written into ratchet-ceilings.json.',
      );
    }
    if (r.total < r.declared) fell.push(r);
  }

  if (fell.length > 0) {
    console.log('\nPROGRESS -- these classes are below their committed ceiling. Lower it, in this file:');
    for (const r of fell) {
      console.log(`  "${r.rule.key}": ${r.total},   // was ${r.declared}`);
    }
    console.log('  (Falling is not a failure. A gate that goes red on progress is one people learn to ignore.)');
    if (write) {
      const next = { ...ceilings, ceilings: { ...ceilings.ceilings } };
      for (const r of fell) next.ceilings[r.rule.key] = r.total;
      writeFileSync(CEILINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      console.log(`\n  --write: lowered ${fell.length} ceiling(s) in ${path.relative(REPO, CEILINGS_FILE)}.`);
    }
  }

  console.log(
    '\nNOT CHECKED: every rule above is a text scan, so it counts the SPELLINGS somebody thought of. ' +
      "P0-2050's grep said 30 where the compiler said 34. Where a type can enumerate a class, " +
      'use the type and delete the rule -- that is why P0-1654 has no rule here.',
  );

  process.exit(worst);
}

main();
