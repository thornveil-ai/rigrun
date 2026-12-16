#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// check-positive-controls.mjs -- FINISH.md P3-190.
//
// THE FAILURE THIS EXISTS FOR
// ---------------------------
// A refusal test proves a thing is refused. It does not prove the mechanism
// that would have allowed it was ever wired up. P0-88's AC-4 file asserted that
// a cloud call was blocked -- and passed just as happily against an enforcer
// that blocked everything, including the calls it was supposed to permit,
// because nothing in that file ever asked for a call that should succeed. The
// test was not weak; it was measuring a different thing than its name claimed.
//
// 34B probed whether that class could be gated generally and split it three
// ways. (A) vacuous tests -- what mutation testing detects, but repo-wide is
// O(mutants x suite time) and one package already runs ~30 min. (B) tests that
// ASSERT the defect -- not mechanizable at all: a test asserting the wrong
// behaviour is a STRONG test and kills mutants happily, so detecting it needs
// intent known independently of the test. (C) baselines absorbing signal --
// mechanizable, partly solved elsewhere.
//
// This is the cheap corner of (A), and 34B measured it before anyone built it:
// per-FUNCTION the rule flags half the refusal tests in the repo and is
// unusable, because the control usually lives a few tests down. Per-FILE it
// flags a tractable handful -- and it flags P0-88's AC-4 file, so it would have
// caught the case that motivated it.
//
// THE RULE
// --------
// A test file whose every named test is a refusal, and which contains no test
// that asserts a success, has no positive control. Nothing in it can tell the
// difference between "the refusal works" and "the subject is broken in a way
// that refuses everything".
//
// The control must also ASSERT something: a non-refusal test with no assertion
// in its body does not count, or the gate would be satisfiable with
// `it('works', () => {})`.
//
// THE GRANDFATHER LIST IS THE RISK
// --------------------------------
// A gate with an exemption list is failure mode (C) wearing a different hat --
// a baseline that absorbs the signal it was built to raise. So every entry is
// checked, and there are two kinds.
//
//   FALSE POSITIVE. The rule is a NAME rule, and it has one systematic blind
//   spot that 37D's triage found in five of the twelve flagged files: in Go the
//   positive control routinely lives INSIDE a refusal-named test, or as a table
//   row, where no name scanner can see it. share_unmarked_test.go has three
//   `wantBlocked: false` rows; executor_permission_test.go asserts
//   `if !approved.Success` two lines under the refusal it is named for. Those
//   entries carry a `control` string, and the gate FAILS if that string
//   disappears from the file -- so the exemption dies with the control it
//   points at, instead of outliving it.
//
//   REAL GAP. No control exists yet. These carry an `owner` and a `needs`
//   describing the control that is owed, and nothing else keeps them alive.
//
// Both kinds are held to the same three rules:
//
//   * the gate FAILS if a listed file is no longer flagged, so the list cannot
//     silently keep growing stale entries -- it has to shrink as files are
//     fixed;
//   * the gate FAILS if a listed file no longer exists;
//   * the gate FAILS if an entry's `control` string is no longer in the file.
//
// USAGE
//   node .github/scripts/check-positive-controls.mjs            # gate
//   node .github/scripts/check-positive-controls.mjs --report   # measure, exit 0
//   node .github/scripts/check-positive-controls.mjs --json

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const GRANDFATHER = join(HERE, '..', 'positive-control-grandfather.json');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'dist-electron', 'out', 'build',
  'vendor', 'coverage', 'playwright-report', 'test-results', '.turbo',
]);

/**
 * Refusal vocabulary, matched against a test's name.
 *
 * Deliberately narrow. Words that describe a TRANSFORMATION rather than a
 * refusal -- strip, redact, scrub, sanitize -- are out: those tests do have an
 * observable positive outcome to assert, so a file full of them is not blind.
 */
const REFUSAL_STABLE =
  /(\brefus\w*|\breject\w*|\bden(?:y|ies|ied|ial)\b|\bforbid\w*|\bdisallow\w*|\bunauthori[sz]ed\b|\bnot allowed\b|\bmust not\b|\bdoes not\b|\bdoesn'?t\b|\bdo not\b|\bdon'?t\b|\bnever\b|\bcannot\b|\bcan'?t\b|\bwon'?t\b|\bwill not\b|\bfails? closed\b|\bis not\b|\bare not\b|\bno longer\b)/i;

/**
 * "block" is the one word in the vocabulary that is as often a noun as a verb,
 * and both readings are load-bearing here: AC-4's file
 * (`TestAC4CloudBlockOverHTTPReachesTheTamperEvidentAuditLog`) is precisely the
 * case P3-190 says must be caught, while every case in `code_blocks_test.go` is
 * about a CODE block and none of them is a refusal.
 *
 * The disambiguator is the file's own name: if a subject is named in the file
 * name, the word is that file's domain noun, not a refusal verb. Applied only
 * to this word on purpose -- generalising it would silence exactly the files
 * named for what they refuse (`subcommand_refusal_test.go`), which are the ones
 * that matter most.
 */
const REFUSAL_BLOCK = /\bblock(s|ed|ing)?\b/i;

/**
 * A NEGATED refusal is an ALLOWANCE, and a name that opens with a success verb
 * is one too. Checked BEFORE the refusal vocabulary, because the refusal words
 * are a subset of these names.
 *
 * 65D found this by reading the ten files the gate was failing on. Two of them
 * carried a positive control as a SEPARATELY NAMED TEST -- the case the
 * grandfather file's "false positive" category explicitly does NOT cover, since
 * that category is for a control a name scanner cannot see -- and the gate
 * called both of them refusals:
 *
 *   `TestAnAvailableManagerIsNotRefused`  (p0-353_missing_docker_test.go)
 *       matched \bis not\b. It is the file's own written control: "the 503 is a
 *       gate, not a wall". Mutating refuseIfUnavailable to refuse
 *       unconditionally killed THIS test and no other in the file.
 *
 *   `accepts a value at the ceiling (calibration -- the cap is not
 *    "refuse everything")`  (p0-1746)
 *       matched \brefus\w* and \bis not\b, in the parenthetical that says what
 *       it is a control FOR. Mutating validatePrefValue to throw
 *       unconditionally killed THIS test and left the other three green.
 *
 * MEASURED BLAST RADIUS over the whole corpus before landing: refusal-named
 * 1462 -> 1449, flagged files 19 -> 17. All 13 reclassified names were read
 * individually and every one is an allow-path test ("UNCLASSIFIED is not
 * refused", "Low Severity Attack Does Not Block", "allows egress on a fresh
 * install ...", "the generic server:unavailable problem is retried, not
 * refused"). No grandfathered file changed status, and the rule can only ever
 * un-flag a file, never flag a new one.
 *
 * Deliberately narrow, and the narrowness is the point. `^allows?` and friends
 * are anchored so that "Blocks And Allows" -- a both-polarity test whose
 * control is genuinely invisible to a name scanner -- stays flagged and is
 * answered in the grandfather file, where a human writes down where the control
 * is and the gate verifies it is still there.
 */
const ALLOWANCE =
  /(\bnot\s+(?:be\s+|been\s+|get\s+)?(?:refus\w*|reject\w*|den(?:y|ies|ied)|block\w*|forbid\w*|disallow\w*)|^(?:accepts?|allows?|permits?|succeeds?)\b)/i;

export function isRefusal(name, basename = '') {
  if (ALLOWANCE.test(name)) return false;
  if (REFUSAL_STABLE.test(name)) return true;
  if (/block/i.test(basename)) return false;
  return REFUSAL_BLOCK.test(name);
}

/** Assertion tokens, so a "control" with an empty body does not count. */
const ASSERTION =
  /(\bexpect\s*\(|\bassert\b|\brequire\.[A-Z]|\bt\.Error|\bt\.Fatal|\.toBe|\.toEqual|\.toHave|\.toThrow|\.toContain|\.toMatch)/;

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.test\.tsx?$/.test(e.name) || /_test\.go$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Split a Go identifier into words so "DoesNotPoint" reads as "Does Not Point". */
function unCamel(s) {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
}

/**
 * Extract { name, body } for every test in a file.
 *
 * The body is taken as the text from the test's opening position to the start
 * of the next test (or end of file). That is an approximation and it is the
 * right one here: it is only used to ask "is there an assertion anywhere in
 * this test", and over-reading can only ever make the gate MORE lenient, never
 * make it flag something it should not.
 */
export function extractTests(src, isGo) {
  const marks = [];
  if (isGo) {
    for (const m of src.matchAll(/^func (Test\w+)\s*\(/gm)) {
      marks.push({ name: unCamel(m[1].replace(/^Test/, '')), at: m.index });
    }
    for (const m of src.matchAll(/\bt\.Run\(\s*(`|")((?:\\.|(?!\1).)*?)\1/g)) {
      marks.push({ name: unCamel(m[2]), at: m.index });
    }
  } else {
    const re =
      /\b(?:it|test)(?:\.(?:only|skip|todo|fails|concurrent|sequential))?\s*(?:\.each\(\s*[\s\S]*?\)\s*)?\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
    for (const m of src.matchAll(re)) marks.push({ name: m[2], at: m.index });
  }
  marks.sort((a, b) => a.at - b.at);
  return marks.map((m, i) => ({
    name: m.name,
    body: src.slice(m.at, i + 1 < marks.length ? marks[i + 1].at : src.length),
  }));
}

/** The judgement, pure, so it can be tested without a filesystem. */
export function judgeFile(src, isGo, basename = '') {
  const tests = extractTests(src, isGo);
  if (tests.length === 0) return { tests: 0, refusals: 0, controls: 0, flagged: false };
  const refusals = tests.filter((t) => isRefusal(t.name, basename));
  const controls = tests.filter((t) => !isRefusal(t.name, basename) && ASSERTION.test(t.body));
  return {
    tests: tests.length,
    refusals: refusals.length,
    controls: controls.length,
    flagged: refusals.length > 0 && controls.length === 0,
  };
}

function main() {
  const args = process.argv.slice(2);
  const report = args.includes('--report');
  const asJson = args.includes('--json');

  const files = walk(ROOT);
  const flagged = [];
  let namedTests = 0;
  let refusalTests = 0;
  let filesWithTests = 0;

  for (const abs of files) {
    const src = readFileSync(abs, 'utf8');
    const v = judgeFile(src, /_test\.go$/.test(abs), abs.split(/[\\/]/).pop());
    if (v.tests === 0) continue;
    filesWithTests++;
    namedTests += v.tests;
    refusalTests += v.refusals;
    if (v.flagged) flagged.push({ file: relative(ROOT, abs).split('\\').join('/'), refusals: v.refusals });
  }

  const exempt = existsSync(GRANDFATHER)
    ? JSON.parse(readFileSync(GRANDFATHER, 'utf8')).entries
    : [];
  const exemptPaths = new Set(exempt.map((e) => e.file));
  const flaggedPaths = new Set(flagged.map((f) => f.file));

  const unexempt = flagged.filter((f) => !exemptPaths.has(f.file));
  const stale = exempt.filter((e) => !flaggedPaths.has(e.file));
  const missing = exempt.filter((e) => !existsSync(join(ROOT, e.file)));

  // An entry claiming the control is already in the file has to keep proving
  // it. Without this, "false positive -- the control is at line 155" is just a
  // sentence, and deleting line 155 is silent.
  const unproven = exempt.filter(
    (e) =>
      e.control &&
      existsSync(join(ROOT, e.file)) &&
      !readFileSync(join(ROOT, e.file), 'utf8').includes(e.control),
  );

  // A real gap has to name someone. A false positive has to point at something.
  const unattributed = exempt.filter((e) => !e.control && !e.owner);

  if (asJson) {
    console.log(JSON.stringify({ filesWithTests, namedTests, refusalTests, flagged, unexempt, stale, missing, unproven, unattributed }, null, 2));
    const clean = unexempt.length === 0 && stale.length === 0 && missing.length === 0 && unproven.length === 0 && unattributed.length === 0;
    process.exit(report || clean ? 0 : 1);
  }

  console.log('POSITIVE-CONTROL GATE (FINISH.md P3-190)');
  console.log(`  test files with named tests : ${filesWithTests}`);
  console.log(`  named tests                 : ${namedTests}`);
  console.log(`  refusal-named tests         : ${refusalTests}`);
  console.log(`  files with NO control       : ${flagged.length} (${((flagged.length / filesWithTests) * 100).toFixed(1)}%)`);
  console.log(`  grandfathered               : ${exempt.length}`);

  // -------------------------------------------------------------------------
  // FINISH.md P0-2386 -- A LANE ID IS NOT AN OWNER ONCE THE LANE IS GONE.
  //
  // All four `owner+needs` gaps in the grandfather file name `37D`. A lane is
  // an agent that ran for one session in wave 37; naming it is naming nobody,
  // and twenty-eight waves passed without any of the four being claimed. That
  // is the "allowlist nobody re-reads" failure arriving by a route staleness
  // checks cannot see: every claim in the file is still TRUE, and the file is
  // still abandoned.
  //
  // This block does two things and deliberately not a third.
  //
  //   * It PRINTS the count on every run, with the age in waves where that is
  //     computable, so an unclaimed gap is visible rather than merely
  //     unobserved. A notice, never a failure -- turning four standing gaps
  //     red would put a permanent failure in front of every run, which is
  //     [[P3-215]] and is how a gate stops being read.
  //   * It REFUSES A NEW lane-id owner. The four below are frozen by name;
  //     a fifth entry owned by a lane is exit 1 on the day it is added. That
  //     stops the class without re-litigating the instances.
  //
  // What it does NOT do is assign the four to somebody. That is the owner's
  // call and it is the whole of what the row asks for.
  // -------------------------------------------------------------------------
  const LANE_ID = /^(\d{1,3})[A-Za-z][A-Za-z-]*$/;
  // Frozen by FILE **and OWNER**, not by file alone. The first draft keyed on
  // the file, and its own falsification probe walked straight through: a
  // second entry for an already-frozen file, owned by a different lane, was
  // silently accepted. Same shape as check-ledger-citations' QUOTED_AS_ABSENT,
  // which is keyed file+id for the same reason -- an exemption keyed loosely
  // covers the next thing that lands under it.
  const LANE_OWNED_FROZEN = new Set([
    'go-server/internal/server/noauth_not_admin_test.go::37D',
    'go-server/internal/tools/shared_executor_race_test.go::37D',
    'go-server/internal/cli/audit_integrity_unconfigured_test.go::37D',
    'go-server/internal/cloud/airgap_test.go::37D',
  ]);
  const laneOwned = exempt.filter((e) => e.owner && LANE_ID.test(String(e.owner)));
  // The current wave is read from the dispatch manifests when they are here.
  // A clone has none, and the age is then NOT COMPUTABLE rather than zero.
  let currentWave = null;
  const wavesDir = join(ROOT, '_private_docs', 'ledger', 'waves');
  if (existsSync(wavesDir)) {
    const ns = readdirSync(wavesDir)
      .map((f) => Number(f.replace('.json', '')))
      .filter((n) => Number.isInteger(n));
    if (ns.length) currentWave = Math.max(...ns);
  }
  if (laneOwned.length) {
    console.log(
      `  gaps owned by a LANE ID     : ${laneOwned.length} (FINISH.md P0-2386 -- a lane id is not a person)`,
    );
    for (const e of laneOwned) {
      const m = LANE_ID.exec(String(e.owner));
      const age =
        currentWave === null
          ? 'age not computable here (no dispatch manifests in this tree)'
          : `${currentWave - Number(m[1])} wave(s) unclaimed`;
      console.log(`      ${String(e.owner).padEnd(6)} ${e.file}  — ${age}`);
    }
    console.log(
      '      NOTICE, not a failure. Each `needs` above is still true and still nobody\'s.\n' +
        '      Replace the lane id with a person to make one of these actionable.',
    );
  }
  const newLaneOwned = laneOwned.filter(
    (e) => !LANE_OWNED_FROZEN.has(`${e.file}::${e.owner}`),
  );
  // An exemption that has stopped covering anything is a line to delete, not a
  // silence. Same discipline the `stale` check applies to the file's other
  // entries: the frozen set only ever shrinks.
  const frozenNowUnused = [...LANE_OWNED_FROZEN].filter(
    (k) => !laneOwned.some((e) => `${e.file}::${e.owner}` === k),
  );
  if (frozenNowUnused.length) {
    console.log(
      `  frozen lane-owner entr(ies) that no longer exist: ${frozenNowUnused.length} — ` +
        'delete them from LANE_OWNED_FROZEN in this file:',
    );
    for (const k of frozenNowUnused) console.log(`      ${k}`);
  }

  if (report) {
    console.log('\nEvery flagged file:');
    for (const f of flagged.sort((a, b) => b.refusals - a.refusals)) {
      const e = exempt.find((x) => x.file === f.file);
      // A `control` entry has no owner ON PURPOSE -- it points at a control
      // that is already in the file, and the gate re-verifies the string every
      // run. Printing `-> undefined` for those made two thirds of this list
      // look unattributed, which is the opposite of what the entry says.
      const tag = e ? (e.owner ? `owner ${e.owner}, gap still open` : `control: ${JSON.stringify(e.control)}`) : '';
      console.log(`  ${String(f.refusals).padStart(3)} refusal test(s)  ${f.file}${tag ? `   [grandfathered -- ${tag}]` : ''}`);
    }
    process.exit(0);
  }

  let bad = false;

  // FINISH.md P0-2386. The four standing gaps are frozen above; a FIFTH entry
  // owned by a lane id fails on the day it is written, so the class cannot
  // grow while the instances wait for a person.
  if (newLaneOwned.length > 0) {
    bad = true;
    console.error('\nFAIL: a grandfather entry names a LANE ID as its owner (FINISH.md P0-2386).');
    console.error('A lane is an agent that ran for one session. It cannot be asked for anything');
    console.error('afterwards, so an `owner` of that shape is an unowned gap wearing a name --');
    console.error('the four already in the file have gone unclaimed for twenty-eight waves.');
    console.error('Name a person.');
    for (const e of newLaneOwned) console.error(`  ${e.file}  (owner ${e.owner})`);
  }

  if (unexempt.length > 0) {
    bad = true;
    console.error('\nFAIL: these test files refuse things and never prove the mechanism can succeed.');
    console.error('Add a test that exercises the ALLOWED path and asserts it succeeds, or add an');
    console.error('entry to .github/positive-control-grandfather.json with an owner and a reason.');
    for (const f of unexempt) console.error(`  ${f.file}  (${f.refusals} refusal test(s), 0 controls)`);
  }

  if (stale.length > 0) {
    bad = true;
    console.error('\nFAIL: these grandfather entries are stale -- the file now has a positive control,');
    console.error('so the exemption is absorbing nothing and must be deleted. The list only shrinks.');
    for (const e of stale) console.error(`  ${e.file}  (owner ${e.owner})`);
  }

  if (missing.length > 0) {
    bad = true;
    console.error('\nFAIL: these grandfather entries name files that no longer exist.');
    for (const e of missing) console.error(`  ${e.file}`);
  }

  if (unproven.length > 0) {
    bad = true;
    console.error('\nFAIL: these grandfather entries cite a positive control that is no longer in the file.');
    console.error('The exemption outlived the thing it pointed at, which is the baseline-absorbs-signal');
    console.error('failure the list is supposed to avoid.');
    for (const e of unproven) console.error(`  ${e.file}  cites: ${JSON.stringify(e.control)}`);
  }

  if (unattributed.length > 0) {
    bad = true;
    console.error('\nFAIL: these grandfather entries name neither an owner nor a control.');
    for (const e of unattributed) console.error(`  ${e.file}`);
  }

  if (bad) process.exit(1);
  console.log('\nOK: every refusal test file carries a positive control, or a named owner.');
}

// ===========================================================================
// --selftest -- FINISH.md P3-2387, blind spot (5).
// ===========================================================================
// `judgeFile`, `isRefusal` and `extractTests` were exported with a comment
// saying it was "so the judgement can be tested", and NOTHING IN THE TREE
// IMPORTED THEM. A vacuous-pass gate with no positive control of its own is
// the joke writing itself, and the reason it stayed that way is real:
// `.github/scripts/` sits in no vitest project, so the obvious home for the
// test does not exist and wiring one is a change with its own blast radius.
//
// So the control lives HERE, behind a flag, and runs in the same process as
// the thing it measures -- no runner, no config, no project to join.
//
// EVERY ARM IS A PAIR. A detector is proved by a mutation that it catches AND
// by an input it must stay silent on: the failure of this gate is silent in
// both directions (a rule that flags nothing passes the tree, a rule that
// flags everything is answered with exemptions until it passes the tree).
//
// Arms 7-9 assert the LIMITS blind spots (1) and (3) name, rather than leaving
// them as prose. That is deliberate: a stated limit nobody re-measures becomes
// a stated limit that quietly stopped being true. If `it.each` ever starts
// counting as its table rows, arm 7 goes red and the row can be closed.
//
// Exit codes: 0 every arm held, 1 an arm failed, 2 the fixtures could not be
// judged at all (which is a defect in this block, not in the rule).
const SELFTEST_ARMS = [
  // --- the rule itself, both directions -----------------------------------
  ['a file of refusals with no control is FLAGGED',
   `it('rejects an unsigned token', () => { expect(x).toBe(false); });
    it('denies a cross-tenant read', () => { expect(y).toBe(false); });`,
   false, '', (v) => v.flagged && v.refusals === 2 && v.controls === 0],
  ['one asserting control clears the file',
   `it('rejects an unsigned token', () => { expect(x).toBe(false); });
    it('accepts a signed token', () => { expect(y).toBe(true); });`,
   false, '', (v) => !v.flagged && v.refusals === 1 && v.controls === 1],
  ['a control with an EMPTY body does not count',
   `it('rejects an unsigned token', () => { expect(x).toBe(false); });
    it('works', () => {});`,
   false, '', (v) => v.flagged && v.controls === 0],
  ['a file with no refusal at all is never flagged',
   `it('renders the header', () => { expect(h).toBeTruthy(); });`,
   false, '', (v) => !v.flagged && v.refusals === 0],
  // --- Go, and the basename carve-out -------------------------------------
  ['Go: a refusal-only _test.go is FLAGGED',
   `func TestRejectsAnExpiredLease(t *testing.T) { t.Fatal("no") }`,
   true, 'lease_test.go', (v) => v.flagged && v.refusals === 1],
  // NOTE the fixture is \n-joined rather than an indented template literal:
  // the Go extractor anchors on `^func`, and leading indentation silently made
  // an earlier two-function fixture parse as ONE test -- an arm that passed
  // for the wrong reason. Calibrate the fixture on the unmodified subject.
  ['a `block`-named FILE turns off the weak refusal words',
   ['func TestBlockedHostIsRejected(t *testing.T) { t.Error("x") }',
    'func TestABlockOfTextRoundTrips(t *testing.T) { t.Error("x") }'].join('\n'),
   true, 'blocklist_test.go', (v) => v.tests === 2 && v.refusals === 1],
  // --- the stated limits, asserted rather than described -------------------
  ['LIMIT (1): an it.each table is ONE named test',
   `it.each([[1],[2],[3]])('refuses channel %i', (n) => { expect(n).toBe(0); });`,
   false, '', (v) => v.tests === 1],
  ['LIMIT (3): a skipped test still counts as a named test',
   `it.skip('refuses an unsigned token', () => { expect(x).toBe(false); });`,
   false, '', (v) => v.tests === 1 && v.refusals === 1],
  // The fixture's BODY asserts a 403 and its name carries no refusal word, so
  // the gate reads a file of pure refusals as a file of pure controls. This is
  // the unbounded blind spot, and it is the one arm whose passing is bad news.
  ['LIMIT (4): a refusal whose NAME does not say so is invisible',
   `it('returns 403 for a stranger', () => { expect(r.status).toBe(403); });`,
   false, '', (v) => v.refusals === 0 && !v.flagged && v.controls === 1],
];

function selftest() {
  let bad = 0;
  let ran = 0;
  console.log('POSITIVE-CONTROL GATE -- SELFTEST (FINISH.md P3-2387)');
  console.log('-'.repeat(70));
  for (const [label, src, isGo, basename, want] of SELFTEST_ARMS) {
    let v;
    try {
      v = judgeFile(src, isGo, basename);
    } catch (e) {
      console.error(`  COULD NOT CHECK  ${label}: ${e.message}`);
      process.exit(2);
    }
    // A fixture that produces no tests at all is measuring nothing, and would
    // satisfy several arms by accident. That is exit 2, not a pass.
    if (v.tests === 0) {
      console.error(`  COULD NOT CHECK  ${label}: the fixture parsed 0 tests, so this arm`);
      console.error('                   asserted nothing. The extractor, not the rule, is wrong.');
      process.exit(2);
    }
    ran++;
    if (want(v)) {
      console.log(`  pass  ${label.padEnd(52)} tests=${v.tests} ref=${v.refusals} ctl=${v.controls} flagged=${v.flagged}`);
    } else {
      bad++;
      console.error(`  FAIL  ${label.padEnd(52)} tests=${v.tests} ref=${v.refusals} ctl=${v.controls} flagged=${v.flagged}`);
    }
  }
  console.log('-'.repeat(70));
  if (bad) {
    console.error(`SELFTEST: FAILED -- ${bad} of ${ran} arm(s)`);
    process.exit(1);
  }
  console.log(`SELFTEST: PASS -- ${ran} arms, ${SELFTEST_ARMS.filter((a) => a[0].startsWith('LIMIT')).length} of them asserting a STATED LIMIT.`);
  console.log('NOT COVERED by this selftest: the grandfather-file rules, the walker, and');
  console.log('blind spot (2) -- build-tagged Go files are walked here and built by no CI job.');
}

// Only run when invoked directly, so the judgement can be imported by a test.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.slice(2).includes('--selftest')) selftest();
  else main();
}
