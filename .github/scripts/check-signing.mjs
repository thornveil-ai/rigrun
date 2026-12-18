#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE WINDOWS SIGNING GATE, WITH THREE EXIT CODES (FINISH.md P0-243)
// ---------------------------------------------------------------------------
//
// WHY THIS EXISTS SEPARATELY FROM THE HOOK. `rigrun-desktop/scripts/
// after-all-artifact-build.js` runs inside the pack and is the only thing that
// knows which targets the run actually built — but a build hook has exactly two
// outcomes, throw or do not, and this doctrine needs three:
//
//   0  checked, clean: every artefact carries an embedded certificate.
//   1  checked, wrong: the artefacts contradict what the build said.
//   2  COULD NOT CHECK. No certificate existed, so the signed path was never
//      exercised; or no installer was produced; or a file could not be parsed;
//      or this gate never got a verdict at all.
//
// So the hook throws only on 1, records everything in `release/signing-verdict
// .json`, and this reads it. The split is what lets exit 2 be loud without
// stopping a `--dir` pack or the $0 release lane (P0-117 / P0-119).
//
// WHY A MISSING VERDICT FILE IS 2 AND NOT 1. A gate whose input is absent has
// not found a defect; it has failed to look. `spec-gate` spent Wave 37 exiting
// 1 while its own parse was mangled, telling every agent their tests were not
// running. The same mistake here would tell a release its artefacts were bad
// when in fact the hook had simply not run.
//
// WHY IT RE-READS THE ARTEFACTS INSTEAD OF TRUSTING THE FILE. The verdict is a
// claim by a previous process. Every artefact it names is re-read from disk and
// its PE security directory re-parsed here; a disagreement between the recorded
// state and the file on disk is itself exit 2, because one of the two is stale
// and this gate cannot tell which. That is the P0-243 lesson applied to its own
// output: a line saying it signed is not a signature, and a JSON file saying it
// checked is not a check.
//
// Usage:
//   node .github/scripts/check-signing.mjs
//   node .github/scripts/check-signing.mjs --release-dir <path>

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const require_ = createRequire(import.meta.url);

const SIGNING_STATE = join(repoRoot, 'rigrun-desktop', 'scripts', 'signing-state.js');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const releaseDir = resolve(arg('--release-dir', join(repoRoot, 'rigrun-desktop', 'release')));
const verdictPath = join(releaseDir, 'signing-verdict.json');

// ------------------------------------------------- when exit 2 is NOT expected
//
// FINISH.md P0-252. `release/signing-verdict.json` is gitignored, so this gate
// depends entirely on the pack hook having run IN THE SAME JOB. Split packing
// and verification across two jobs without carrying `release/` between them —
// an ordinary artefact-upload refactor nobody would review as a signing change —
// and this gate exits 2 forever over artefacts it never saw.
//
// Exit 2 is the NORMAL state of the $0 lane (no certificate), so it cannot
// simply be made fatal. The two cases have to be told apart, and they can be:
//
//   "no certificate was supplied"     a verdict EXISTS and says so.   soft.
//   "there is no verdict at all"      the plumbing did not deliver.   HARD,
//                                     when the caller says one was owed.
//
// `RIGRUN_REQUIRE_SIGNING_VERDICT=1` is that assertion, set by the release lane
// where a Windows pack has definitely just run in the same job. It turns the
// second class — and only the second class — into exit 1, because a release that
// produced no verdict has a broken gate, and a broken gate reported as "could
// not check" beside `continue-on-error` is a green tick over nothing.
const requireVerdict = /^(1|true|yes)$/i.test(String(process.env.RIGRUN_REQUIRE_SIGNING_VERDICT ?? ''));

// ---------------------------------------------------------------------------
// FINISH.md P0-258 — A GATE'S GREEN STATES WHICH QUESTION IT ANSWERED
// ---------------------------------------------------------------------------
//
// This gate would exit 0 CLEAN on a HashMismatch artefact, and that is not a
// defect in its PE reader. Measured on this repo's own machine: a copy of
// `node.exe` with ONE byte flipped at offset 1,048,576, certificate table
// intact, gives `{"state":"signed","certificateBytes":15872}` here and exit 0,
// while `Get-AuthenticodeSignature` says HashMismatch and `signtool verify /pa`
// exits 1. Both answers are correct. They are answers to DIFFERENT QUESTIONS.
//
// The hazard was never the reader; it was a reader of the LOG. "signing-gate
// CLEAN" beside a column of the word SIGNED reads as "the signature is good",
// and that sentence is one this gate is not entitled to say. So:
//
//   - the question, and the question NOT answered, print on EVERY run, before
//     any verdict, the way spec-gate prints its subject line (P0-207);
//   - every terminal line repeats the boundary, not just the happy path;
//   - the per-artefact column says PRESENT, not SIGNED.
//
// The rule generalises past signing, which is why it is worth the words: a gate
// that does not say what it did not check will eventually be read as having
// checked it.
const ANSWERS = 'is a certificate blob embedded in each artefact, and does it match what the pack recorded';
const DOES_NOT_ANSWER =
  'whether Windows ACCEPTS that signature (trust, revocation, expiry, tamper). ' +
  'A HashMismatch artefact passes this gate by design.';
const OTHER_GATE =
  '.github/scripts/check-signature-chain.mjs (release.yml GATE 2c) answers that one.';

console.log(`[signing-gate] answers:     ${ANSWERS}`);
console.log(`[signing-gate] not answered: ${DOES_NOT_ANSWER}`);
console.log(`[signing-gate]              ${OTHER_GATE}`);

/**
 * exit 2 — could not check. Never collapses into 0.
 *
 * @param {string[]} lines
 * @param {{noVerdict?: boolean}} [opts]  noVerdict: this gate has no usable
 *   verdict for THIS build — absent, unparseable, unrecognised, empty, or
 *   describing artefacts that are not the ones on disk. Under
 *   RIGRUN_REQUIRE_SIGNING_VERDICT that is exit 1, not exit 2.
 */
function cannotCheck(lines, opts = {}) {
  if (opts.noVerdict && requireVerdict) {
    console.log('[signing-gate] FAILED — exit 1.');
    console.log('  RIGRUN_REQUIRE_SIGNING_VERDICT is set, so this lane asserted that a Windows');
    console.log('  pack ran in this job and left a verdict behind. It did not:');
    for (const l of lines) console.log(`  ${l}`);
    console.log('');
    console.log('  This is not "no certificate" — that case still exits 2. This is the gate');
    console.log('  having nothing to read, which under `continue-on-error` renders as a green');
    console.log('  step over artefacts nothing checked. FINISH.md P0-252.');
    process.exit(1);
  }
  console.log('[signing-gate] COULD NOT CHECK — exit 2.');
  for (const l of lines) console.log(`  ${l}`);
  if (opts.noVerdict) {
    console.log('');
    console.log(
      '  Set RIGRUN_REQUIRE_SIGNING_VERDICT=1 where a pack definitely ran in the same job,',
    );
    console.log('  and this becomes exit 1 instead of a tolerated unknown. FINISH.md P0-252.');
  }
  console.log('');
  console.log(
    '  Exit 2 is not a pass and not an accusation. It means this gate has no verdict to give.',
  );
  console.log('  FINISH.md P0-243.');
  console.log(`  Unanswered either way: ${DOES_NOT_ANSWER}`);
  process.exit(2);
}

/** exit 1 — checked, and the build is wrong. */
function wrong(lines) {
  console.log('[signing-gate] FAILED — exit 1.');
  for (const l of lines) console.log(`  ${l}`);
  console.log('');
  // P0-258. Exit 1 here is about PRESENCE, so a reader must not take it as a
  // statement that a signature was rejected — nor, on a later green, as a
  // statement that one was accepted.
  console.log(`  Still unanswered: ${DOES_NOT_ANSWER}`);
  console.log(`  ${OTHER_GATE}`);
  process.exit(1);
}

// ---------------------------------------------------------------- the reader
// Loaded from the desktop tree rather than reimplemented. A second copy of the
// PE parser is exactly the drift P0-228 is about.
if (!existsSync(SIGNING_STATE)) {
  cannotCheck([
    `the PE reader was not found at ${SIGNING_STATE}.`,
    'This gate does not carry its own copy on purpose — a second parser is a second answer.',
  ]);
}
const { peSignatureState } = require_(SIGNING_STATE);

// --------------------------------------------------------------- the verdict
if (!existsSync(verdictPath)) {
  cannotCheck([
    `no signing verdict at ${verdictPath}.`,
    'Either no Windows pack has run in this tree, or scripts/after-all-artifact-build.js did',
    'not execute — electron-builder.yml must name it under `afterAllArtifactBuild`, and',
    '.github/scripts/check-packaging.mjs RULE 5 holds that wiring.',
    'Run: cd rigrun-desktop && npx electron-builder --win --publish never',
  ], { noVerdict: true });
}

let verdict;
try {
  verdict = JSON.parse(readFileSync(verdictPath, 'utf8'));
} catch (e) {
  cannotCheck([`${verdictPath} could not be parsed: ${e.message}`], { noVerdict: true });
}

if (!verdict || verdict.schema !== 'rigrun.signing-verdict/1') {
  cannotCheck([
    `${verdictPath} does not declare schema rigrun.signing-verdict/1 (saw ${JSON.stringify(verdict && verdict.schema)}).`,
    'A verdict this gate does not understand is a verdict it has not read.',
  ], { noVerdict: true });
}

const recorded = Array.isArray(verdict.artefacts) ? verdict.artefacts : [];
if (recorded.length === 0) {
  cannotCheck([
    `${verdictPath} names no artefacts, so the pack it describes inspected nothing.`,
  ], { noVerdict: true });
}

console.log(`[signing-gate] verdict: ${verdictPath}`);
console.log(`[signing-gate] written: ${verdict.writtenAt}`);
console.log(
  `[signing-gate] targets: ${
    (verdict.targetNames || []).join(', ') ||
    (verdict.windowsPacked ? '(none — dir-only pack)' : '(no Windows platform reported)')
  }`,
);
console.log(
  `[signing-gate] intent:  ${verdict.intent && verdict.intent.signing ? 'CLAIMS SIGNED' : 'UNSIGNED'} — ${verdict.intent && verdict.intent.reason}`,
);

// ------------------------------------------ re-read every artefact from disk
// The verdict is a claim. This is the check.
const drift = [];
const unsigned = [];
const unreadable = [];
let reRead = 0;

for (const a of recorded) {
  if (!a || typeof a.path !== 'string') {
    drift.push('a verdict entry has no path, so it names nothing that can be re-read.');
    continue;
  }
  if (!existsSync(a.path)) {
    drift.push(`${a.label || a.path} is named in the verdict and is not on disk: ${a.path}`);
    continue;
  }
  const now = peSignatureState(a.path);
  reRead += 1;
  // P0-258. `now.state` is 'signed' | 'unsigned' | 'unreadable', and printing
  // the word SIGNED down a column is what makes this gate's log readable as a
  // statement about signature VALIDITY. The state itself is untouched — only
  // what a human sees, which is the thing that was being misread.
  const shown = { signed: 'CERT-PRESENT', unsigned: 'NO-CERT', unreadable: 'UNREADABLE' }[now.state]
    ?? now.state.toUpperCase();
  console.log(`[signing-gate]   ${shown.padEnd(12)} ${a.label || a.path} — ${now.why}`);
  if (now.state === 'unreadable') unreadable.push(`${a.label || a.path}: ${now.why}`);
  else if (now.state === 'unsigned') unsigned.push(a.label || a.path);
}

// A verdict older than the artefacts it describes is a verdict about a
// different build. Named rather than silently trusted.
try {
  const verdictMtime = statSync(verdictPath).mtimeMs;
  for (const a of recorded) {
    if (!a || typeof a.path !== 'string' || !existsSync(a.path)) continue;
    if (statSync(a.path).mtimeMs > verdictMtime + 1000) {
      drift.push(
        `${a.label || a.path} was modified AFTER the verdict was written, so the verdict describes a file that no longer exists in that form.`,
      );
    }
  }
} catch (e) {
  drift.push(`artefact timestamps could not be compared: ${e.message}`);
}

if (reRead !== recorded.length) {
  drift.push(
    `the verdict names ${recorded.length} artefact(s) and only ${reRead} could be re-read.`,
  );
}

// ------------------------------------------------------------------ verdicts
// 1 first: a contradiction outranks an unknown.
const recordedFailures = Array.isArray(verdict.failures) ? verdict.failures : [];
if (recordedFailures.length > 0) {
  wrong([
    `the pack recorded ${recordedFailures.length} finding(s) that contradict what it said:`,
    ...recordedFailures.map((f) => `  - ${f}`),
  ]);
}

if (verdict.intent && verdict.intent.signing && unsigned.length > 0) {
  wrong([
    `this build supplied a certificate and ${unsigned.length} artefact(s) carry no signature:`,
    ...unsigned.map((u) => `  - ${u}`),
    'electron-builder prints "signing with signtool.exe" BEFORE it looks for a certificate.',
    'A log line saying it signed is not a signature. FINISH.md P0-243.',
  ]);
}

// Drift is the SAME class as a missing verdict under P0-252: the recorded state
// and the files on disk are not the same build, which is exactly what an
// artefact-upload refactor produces when `release/` crosses a job boundary.
if (drift.length > 0) cannotCheck(drift, { noVerdict: true });
if (unreadable.length > 0) cannotCheck(unreadable);

const recordedBlockers = Array.isArray(verdict.blockers) ? verdict.blockers : [];
if (recordedBlockers.length > 0) {
  cannotCheck([
    `the pack recorded ${recordedBlockers.length} thing(s) it could not check:`,
    ...recordedBlockers.map((b) => `  - ${b}`),
  ]);
}

if (unsigned.length > 0) {
  cannotCheck([
    `${unsigned.length} artefact(s) are unsigned and the verdict recorded no blocker for it.`,
    'Reaching this line means the pack believed unsigned artefacts were a clean result.',
    'They are not: Get-AuthenticodeSignature returns NotSigned for every one of them.',
  ]);
}

console.log('');
console.log(
  `[signing-gate] CLEAN — exit 0. ${reRead} artefact(s) re-read from disk, every one carries an embedded certificate.`,
);
// P0-258. This green means PRESENCE. Spelled out rather than implied, because
// the one thing it must never be read as is "the signature is good".
console.log(`  ANSWERED: ${ANSWERS} — yes, for all ${reRead}.`);
console.log(`  NOT ANSWERED: ${DOES_NOT_ANSWER}`);
console.log(`  ${OTHER_GATE}`);
process.exit(0);
