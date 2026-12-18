#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// check-nist-counts.mjs -- P0-52.
//
// RigRun published five different NIST control counts -- 44, 43, 48, 60, 11 --
// and three of them no longer reproduced. The reason they disagreed is not that
// four were wrong: it is that they COUNT DIFFERENT THINGS. "Controls we
// designed against", "controls named in Go source", "controls listed in a
// mobile array" and "controls the running server can prove" are four different
// sentences, and the project published all four under one label, "NIST
// controls", so drift was undetectable by construction.
//
// This script does two jobs:
//
//   1. DERIVE every count from the code, each under a distinct name, so each
//      published number has one meaning and one re-runnable derivation. This
//      is the command referenced by docs/compliance/COMPLIANCE-NIST-800-53.md.
//
//   2. GATE: fail if a number published in the docs no longer matches its
//      derivation. A published number that stops reproducing becomes a build
//      failure rather than a discrepancy someone finds a year later.
//
//   node .github/scripts/check-nist-counts.mjs           # derive + gate
//   node .github/scripts/check-nist-counts.mjs --json    # machine-readable
//   node .github/scripts/check-nist-counts.mjs --list     # show the ID sets
//
// TOOLING NOTE, and it is why earlier sweeps undercounted: several of these
// claims live in gitignored files (go-server/docs/ARCHITECTURE.md and
// docs/ai2c-white-paper-draft.md among them). A scan that respects .gitignore
// misses them entirely. The CLAIM SCAN below therefore walks the filesystem,
// ref-absent: go-server/docs/ARCHITECTURE.md — gitignored by the legacy bare
//   `ARCHITECTURE.md` rule at .gitignore:66; named above to explain this walk.
// ref-absent: docs/ai2c-white-paper-draft.md — gitignored by /docs/* (.gitignore:47),
//   same reason.
// not `git ls-files`. The DERIVATIONS are the other way round on purpose: they
// count tracked files only, because an untracked file is not part of the
// product and must not inflate a published figure.
//
// WHAT THIS GATE DOES NOT CHECK -- FINISH.md P0-207
// -------------------------------------------------
// Stated here rather than left to be discovered, because a gate that documents
// its blind spot cannot be mistaken for one that has none.
//
// The CLAIM SCAN's subject was an eight-extension allowlist,
// `SCAN_EXT = /\.(md|dart|go|ts|tsx|yaml|yml|arb)$/`, applied in a bare
// `else if` with no counter anywhere near it. `.json`, `.html`, `.ps1`, `.tex`,
// `.txt`, `.sh` and the rest were not merely unscanned -- they reached no
// counter, and the summary line then said "Scanned N file(s)" about the files
// this script had CHOSEN to open. NIST control claims are exactly the text that
// migrates into data and document files, and the proof is in this file: the
// NOT_PUBLISHED entry for the AI2C artefacts names `.tex`, and `.tex` was never
// admitted, so that half of the rule had never once matched. Removing it now
// turns the gate red on docs/ai2c-talking-points.tex:54 and
// docs/ai2c-white-paper.tex:128, both publishing "44 NIST 800-53 security
// controls" -- 74 files and two live claims outside a sweep that reported
// itself complete.
//
// It is a DENYLIST now, with a NUL sniff, a size cap and a minified-line test
// as the guarantee behind the extension buckets. Every skip has a NAME and a
// REASON and both print beside the "not a published claim" lines; the scanned
// total now carries its denominator; and every enumerated path must be read,
// bucketed or excluded by a stated rule, or the gate exits 2 rather than
// reporting the tree clean. That assertion earned its place on its first run,
// stopping the gate over a one-file discrepancy (the README named in
// SCAN_ROOT_FILES was read but never enumerated).
//
// STILL NOT CHECKED, each now a number on screen: `binary` containers,
// `oversize` files above 4 MB, `build-log` output, `lockfile` pins, files with
// NUL bytes, and one-line minified bundles. PRUNED and therefore never
// enumerated at all -- so deliberately outside the arithmetic, and counted
// separately -- are node_modules, build/, dist/, out/, coverage/, vendor/,
// .dart_tool/, .git/ and .next/. And the scan still reads only three trees plus
// the root README: a claim published from anywhere else in the repository is
// outside it by construction.

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
// The ONE read bound for the gates in this repository — P3-362. It lives with
// the file classifier rather than being re-derived here, for the same reason
// the classifier itself exists.
import {
  readTextBounded,
  oversizeError,
} from '../../rigrun-desktop/scripts/lib/file-census.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Files this gate refused to read because they are over the bound. */
const oversizedSeen = [];
const rel = (p) => relative(ROOT, p).replaceAll('\\', '/');
const args = new Set(process.argv.slice(2));
const AS_JSON = args.has('--json');
const LIST_IDS = args.has('--list');

let failures = 0;
const fail = (msg) => { failures++; if (!AS_JSON) console.error(`FAIL  ${msg}`); };
const say = (msg) => { if (!AS_JSON) console.log(msg); };

// ---------------------------------------------------------------------------
// Control-ID pattern.
//
// FAMILY-NUMBER only: enhancements are collapsed, so AC-2(1) counts as AC-2.
// Counting enhancements separately would inflate every figure and is not what
// any of the published numbers meant.
// ---------------------------------------------------------------------------

const FAMILIES = 'AC|AT|AU|CA|CM|CP|IA|IR|MA|MP|PE|PL|PM|PS|RA|SA|SC|SI|SR';
const CONTROL_ID = new RegExp(`\\b(?:${FAMILIES})-[0-9]{1,2}\\b`, 'g');

// Strings that match the control-ID shape but are not controls. Each needs a
// reason, because a silent exclusion is how a count stops being reproducible.
// The only entry was CA-59 in rigrun_mobile/lib/core/security/certificate_pinning.dart
// -- the DoD PKI issuing authority "DoD ID CA-59", not NIST control CA-59. That file
// left with the mobile split (FINISH.md P5-9), so the exclusion left with it. The
// mechanism stays: a false positive of the control-ID SHAPE gets an entry here with a
// stated reason, because a silent exclusion is how a count stops being reproducible.
const NOT_A_CONTROL = [];

function idsIn(text) {
  const found = new Set();
  let m;
  CONTROL_ID.lastIndex = 0;
  while ((m = CONTROL_ID.exec(text)) !== null) found.add(m[0]);
  return found;
}

// ---------------------------------------------------------------------------
// File sets. Tracked only -- see the header note.
// ---------------------------------------------------------------------------

function tracked(prefix) {
  try {
    return execFileSync('git', ['ls-files', '--', prefix], { cwd: ROOT, encoding: 'utf8' })
      .split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function unionOver(files, predicate) {
  const all = new Set();
  const perFile = new Map();
  for (const f of files) {
    if (predicate && !predicate(f)) continue;
    const abs = join(ROOT, f);
    if (!existsSync(abs)) continue;
    // FINISH.md P3-362 — this used to be `try { readFileSync } catch { continue }`.
    //
    // That is worse than the crash it was hiding. A file too large to read as a
    // string throws, the bare `continue` swallows it, and the gate goes on to
    // print a confident control count over a tree it did not finish reading.
    // An uncounted skip behind a bare catch is exactly P0-207's defect with the
    // symptom removed. Now the file is named and the gate exits 2.
    let text;
    try {
      const r = readTextBounded(abs);
      if (r.text === null) {
        oversizedSeen.push({ rel: f, bytes: r.bytes });
        continue;
      }
      text = r.text;
    } catch (err) {
      console.error(
        `[check:nist-counts] COULD NOT CHECK: unreadable ${f}: ${err.message}\n`
        + '  A file this gate cannot open is not a file with no control IDs in it.',
      );
      process.exit(2);
    }
    const ids = idsIn(text);
    for (const skip of NOT_A_CONTROL) {
      if (f.replaceAll('\\', '/') === skip.file) ids.delete(skip.id);
    }
    if (ids.size) perFile.set(f, ids);
    for (const id of ids) all.add(id);
  }
  return { ids: all, perFile };
}

const goFiles = tracked('go-server');
const goNonTest = unionOver(goFiles, (f) => f.endsWith('.go') && !f.endsWith('_test.go'));
const goTest = unionOver(goFiles, (f) => f.endsWith('_test.go'));
// The Dart census (tracked rigrun_mobile/lib/**/*.dart) used to sit here. The mobile
// tree is its own repository now (FINISH.md P5-9) and its control census belongs to
// it. Nothing in this repository can derive it, so it is not derived here -- see the
// note above LABELS for what that costs the published figures.
const securityPkg = unionOver(
  tracked('go-server/internal/security'),
  (f) => f.endsWith('.go') && !f.endsWith('_test.go'),
);

const familiesOf = (ids) => new Set([...ids].map((id) => id.split('-')[0]));

// Controls named in non-test Go source AND in a Go test.
const goSourceAndTest = new Set([...goNonTest.ids].filter((id) => goTest.ids.has(id)));

const union = new Set([...goNonTest.ids, ...goTest.ids]);

// P3-362 — every count above is over files this gate actually opened. A file it
// refused as too large is a hole in that count, so it is named and the gate says
// COULD NOT CHECK rather than publishing a control total it cannot stand behind.
{
  const err = oversizeError('[check:nist-counts]', oversizedSeen);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Artifact-specific counts: single registries whose length IS the claim.
// ---------------------------------------------------------------------------

function countMatches(file, re) {
  const abs = join(ROOT, file);
  if (!existsSync(abs)) return null;
  const src = readFileSync(abs, 'utf8');
  const out = new Set();
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(src)) !== null) out.add(m[1]);
  return out;
}

const SERVER_HANDLERS = 'go-server/internal/server/admin_handlers.go';

// The three mobile registries derived here -- _baselineNistControls, the
// NistControlChecker.checkControl switch arms, and the on-device compliance
// reporter's evaluated set -- moved out with rigrun_mobile/ (FINISH.md P5-9).
// The Go server's request-time checks, each of which returns evidence.
const serverRuntime = countMatches(SERVER_HANDLERS, new RegExp(`ComplianceControl\\{ID:\\s*"((?:${FAMILIES})-[0-9]{1,2})"`, 'g'));

// The runtime check list is a slice of function calls; count the calls too, so
// a check added without a new ID (two checks on one control) is still visible.
const serverRuntimeChecks = (() => {
  const abs = join(ROOT, SERVER_HANDLERS);
  if (!existsSync(abs)) return null;
  const src = readFileSync(abs, 'utf8');
  const m = src.match(/controls\s*:?=\s*\[\]ComplianceControl\{([\s\S]*?)\n\t\}/);
  if (!m) return null;
  return m[1].split(/\r?\n/).filter((l) => /\w\(.*\),\s*$/.test(l.trim())).length;
})();

// ---------------------------------------------------------------------------
// THE LABELS. Each is a different sentence. This is the actual finding.
// ---------------------------------------------------------------------------

const LABELS = {
  server_runtime_verified: {
    value: serverRuntimeChecks,
    ids: serverRuntime,
    what: 'controls the running Go server evaluates per-request and returns evidence for',
    where: `${SERVER_HANDLERS} (assessCompliance), served at GET /v1/admin/security/compliance`,
  },
  // FOUR MOBILE DERIVATIONS USED TO SIT HERE, and they are the reason this
  // script exists at all -- "44" (the baseline list), "15" (the arms that
  // actually verify), "29" (the difference, published so 44 could never again
  // be quoted without its denominator) and "11" (the on-device reporter).
  //
  // They derived from rigrun_mobile/lib/**, which is a separate repository as of
  // FINISH.md P5-9. They are NOT retired and they are NOT frozen here as
  // constants: a hardcoded number that cannot drift-check against its source is
  // exactly the defect P0-52 was opened for. This gate now covers the Go server
  // only, and the mobile figures must be re-derived in rigrun-mobile by the
  // mobile copy of this script before any document publishes them again.
  //
  // Consequently no document IN THIS REPOSITORY may publish a mobile-derived
  // NIST count: there is nothing here that can reproduce it.
  go_source_referenced: {
    value: goNonTest.ids.size,
    ids: goNonTest.ids,
    what: 'distinct control IDs REFERENCED in tracked non-test Go source. A reference '
        + 'is a mention, which includes narrative comments -- an upper bound on design '
        + 'intent, not a count of implementations',
    where: 'tracked go-server/**/*.go excluding *_test.go',
  },
  security_package_referenced: {
    value: securityPkg.ids.size,
    ids: securityPkg.ids,
    what: 'distinct control IDs referenced in the internal/security package alone. This is '
        + 'the figure DEVREF.md and ARCHITECTURE.md were reaching for when they said 43 -- '
        + 'note that controls are NOT all in this package, so "all in internal/security/" '
        + 'was wrong independently of the number',
    where: 'tracked go-server/internal/security/**/*.go excluding *_test.go',
  },
  control_families_referenced: {
    value: familiesOf(goNonTest.ids).size,
    ids: familiesOf(goNonTest.ids),
    what: 'distinct control FAMILIES (the two-letter prefix) in non-test Go source. '
        + 'Published as 17 for years; the ARCHITECTURE.md family table lists 18, and Go '
        + 'source references this many',
    where: 'family prefixes of go_source_referenced',
  },
  go_source_and_test: {
    value: goSourceAndTest.size,
    ids: goSourceAndTest,
    what: 'of those, the ones also named in a Go test. Generous: some such "tests" '
        + 'assert only that a package comment mentions the control',
    where: 'intersection of tracked non-test and *_test.go Go source',
  },
  union_all_surfaces: {
    value: union.size,
    ids: union,
    what: 'union of every surface above -- every control ID named anywhere in tracked '
        + 'first-party GO source, test and non-test. It was the union of the Go AND '
        + 'Dart censuses until the mobile split (FINISH.md P5-9) removed the Dart '
        + 'half, so it is no longer comparable to figures published before that',
    where: 'union of the non-test and test Go censuses',
  },
};

// ---------------------------------------------------------------------------
// Report the derivation.
// ---------------------------------------------------------------------------

if (!AS_JSON) {
  say('NIST 800-53 control counts, derived from source\n');
  const width = Math.max(...Object.keys(LABELS).map((k) => k.length));
  for (const [name, l] of Object.entries(LABELS)) {
    if (l.value === null) { fail(`${name}: could not derive (source file missing or shape changed)`); continue; }
    say(`  ${name.padEnd(width)}  ${String(l.value).padStart(3)}`);
    say(`  ${' '.repeat(width)}  ${l.what}`);
    say(`  ${' '.repeat(width)}  ${l.where}\n`);
  }
  for (const skip of NOT_A_CONTROL) {
    say(`  excluded: ${skip.id} in ${skip.file} -- ${skip.why}`);
  }
  say('');
  if (LIST_IDS) {
    for (const [name, l] of Object.entries(LABELS)) {
      if (!l.ids) continue;
      say(`  ${name}: ${[...l.ids].sort().join(' ')}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// Cross-checks the numbers alone cannot express.
// ---------------------------------------------------------------------------

// TWO MOBILE CROSS-CHECKS USED TO LIVE HERE (FINISH.md P0-52), and they were the
// sharpest thing in this file:
//
//   1. the "## Verifiable on-device" table in docs/compliance/COMPLIANCE-NIST-800-53.md had to
//      list EXACTLY the controls NistControlChecker.checkControl has an arm for --
//      set equality, not count equality. That document published 6 while the code
//      had 15, long enough that every downstream doc repeated the 6, and only
//      comparing the MEMBERS catches a table with the right total and wrong rows.
//   2. every control checkControl had logic for had to appear in
//      _baselineNistControls, or the logic was unreachable.
//
// Both read rigrun_mobile/lib/**, which is a different repository as of P5-9.
// THEY ARE OWED TO rigrun-mobile: check #2 is entirely internal to that tree and
// should move verbatim. Check #1 straddles the split -- the table is here, the code
// is there -- and until it is re-established across the two repositories, the
// "Verifiable on-device" table in docs/compliance/COMPLIANCE-NIST-800-53.md IS UNGATED and can
// drift silently, which is precisely the condition that produced 6-vs-15.
//
// This is a real loss of coverage, recorded here rather than quietly dropped.

// ---------------------------------------------------------------------------
// CLAIM SCAN. Walks the filesystem, INCLUDING gitignored files.
// ---------------------------------------------------------------------------

const SCAN_DIRS = ['docs', 'go-server', 'rigrun-desktop/apps/desktop/src'];
const SCAN_ROOT_FILES = ['README.md'];

// ---------------------------------------------------------------------------
// CLAIM-SCAN SUBJECT -- FINISH.md P0-207.
//
// This used to be
//
//     const SCAN_EXT = /\.(md|dart|go|ts|tsx|yaml|yml|arb)$/;
//     ...
//     else if (SCAN_EXT.test(e)) acc.push(p);        // bare else-if, no counter
//
// an ALLOWLIST of eight extensions with no counter anywhere near it. The
// summary line then said "Scanned N file(s) for published counts" about the
// files this script had chosen to open, and a reader finishes that line
// believing the tree was swept.
//
// The cost was not hypothetical. NIST control claims are EXACTLY the text that
// migrates into data and document files -- a badge URL, a capability sheet, a
// proposal -- and the neighbouring claims gate (check-dangling-refs.mjs) had
// this identical hole closed last wave. Here the proof is inside this file:
// the NOT_PUBLISHED table below carries
//
//     /[\/]docs[\/]ai2c-(white-paper|white-paper-draft|talking-points)\.(md|tex)$/
//
// and `.tex` was NEVER ADMITTED BY SCAN_EXT, so the `|tex` half of that rule
// had never once matched anything. docs/ai2c-talking-points.tex:54 publishes
// "44 NIST 800-53 security controls implemented and tested" -- the exact figure
// this gate names as orphaned by the mobile split -- and the exclusion written
// to describe it was inert because the scanner could not reach the file. An
// allowlist does not only hide the text; it hides the exclusions written FOR
// that text, and then both look like they are working.
//
// It is a DENYLIST now. Every enumerated file is READ unless a NAMED bucket
// claims it, every bucket is counted, every count prints beside the existing
// "not a published claim" lines, and the arithmetic must close or the scan
// reports that it COULD NOT CHECK.
//
// WHAT THE BUCKETS EXCLUDE, stated:
//   binary      containers whose bytes are not text, plus a NUL sniff for
//               anything the extension list does not name (go-server/rigrun is
//               a 34 MB PE32 with no extension at all).
//   oversize    anything above 4 MB. Nobody publishes a control total in it,
//               and reading it costs more than the rest of the scan.
//   build-log   compiler, packager and LaTeX output. testdata_report.log names
//               "control sequences" by the thousand and none is a NIST control.
//   lockfile    machine-written dependency pins.
// ---------------------------------------------------------------------------

/** Bytes above this are not prose anybody publishes a number in. */
const OVERSIZE_BYTES = 4 * 1024 * 1024;

/** @type {Array<{name: string, why: string, test: (p: string) => boolean}>} */
const SCAN_SKIPS = [
  {
    name: 'binary',
    why: 'a container whose bytes are not text',
    test: (f) =>
      /\.(png|jpe?g|gif|bmp|ico|svgz|webp|avif|pdf|zip|gz|gz_|tgz|7z|xz|bz2|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|exe|exe~|dll|so|dylib|node|wasm|class|jar|bin|pptx?|docx?|xlsx?|db|sqlite3?|pyc|keystore|jks|p12|pfx|der|icns)$/i.test(
        f,
      ),
  },
  {
    name: 'lockfile',
    why: 'machine-written dependency pins',
    test: (f) => /[\/](package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock)$/i.test(f),
  },
  {
    name: 'build-log',
    why: 'compiler, packager and LaTeX output; its numbers belong to the tool that wrote them',
    test: (f) => /\.(log|out|aux|toc|tsbuildinfo|trace|b64|snap)$/i.test(f),
  },
];

const scanSkipOf = (f) => (SCAN_SKIPS.find((b) => b.test(f)) ?? {}).name ?? null;
const SKIP_DIR = /(^|[\\/])(node_modules|build|\.dart_tool|\.git|dist|out|coverage|vendor|\.next)([\\/]|$)/;

// Not every file that names a number is PUBLISHING one. These are excluded,
// each for a stated reason, because a silent exclusion is indistinguishable
// from an oversight -- which is how the five totals survived this long.
const NOT_PUBLISHED = [
  {
    match: /[\\/]docs[\\/]stages[\\/]/,
    why: 'stage PLANNING documents written before implementation. They describe intended '
       + 'scope, not a measured property of the build',
  },
  {
    // P0-123. This used to name Go and Dart only. The desktop's TypeScript
    // tests were therefore scanned as publications, and once the CLAIM pattern
    // below stopped requiring a whitelisted adjective, a describe() title
    // reading "P1-33 Routing panel controls reach the backend" started
    // registering as a published claim of "33 controls". The REASON was always
    // general -- an assertion message is not a publication -- so the pattern is
    // general now too, rather than the gate learning one file extension at a time.
    match: /_test\.go$|[\\/]test[\\/].*\.dart$|_test\.dart$|\.(test|spec)\.[jt]sx?$|[\/]__tests__[\/]/,
    why: 'test sources. A control ID in an assertion message is not a published total',
  },
  {
    // P0-62. This entry USED TO BE case-sensitive and named three files:
    // PENTAGON_TEST_REPORT.md, PROGRESS.md, PRODUCTION_COMPLETE.md. All three
    // spellings were inert. PENTAGON_TEST_REPORT.md and PROGRESS.md live at the
    // repository ROOT, which SCAN_DIRS never walks, and PRODUCTION_COMPLETE.md
    // does not exist anywhere in the repository. Meanwhile the file the rule
    // was evidently written for -- the same Pentagon report, renamed to
    // kebab-case and moved into docs/ -- did not match it, and its rows were
    // being read as published totals.
    //
    // An exclusion that names a file the scanner cannot reach is indistinguish-
    // able from an oversight, which is the argument directly above this table
    // turned back on itself. Matched case-insensitively, on the names that are
    // actually here.
    match: /[\\/](pentagon[_-]test[_-]report|progress|production[_-]complete)\.md$/i,
    why: 'historical status reports, superseded by the measured baseline and retained as '
       + 'record; docs/compliance/CLAIMS-EVIDENCE.md already marks their figures stale',
  },
  {
    // FINISH.md P5-27 / P0-123. The AI2C proposal artefacts -- the white paper,
    // its markdown draft and the talking points -- state "44 NIST 800-53 security
    // controls implemented and tested". That figure derived from the mobile
    // baseline array, this repository cannot reproduce it, and "and tested" is
    // false besides: two of those controls are marked EVIDENCE GAP precisely
    // because no test exists. The claim is wrong by the same standard this gate
    // enforces everywhere else.
    //
    // They are excluded rather than corrected, and the distinction matters:
    // every OTHER entry in this table says "this is not a publication". This one
    // says "this IS a publication, and it is not ours to rewrite". All three
    // files are gitignored under `/docs/*`, so none of them ships in the public
    // tree and no stranger reads them; they are submitted or submittable proposal
    // documents. If they went out, the correction is one Jesse may owe a
    // recipient, not a commit. Editing the text of a document that may already
    // carry someone's signature is not a repository decision.
    //
    // THE COST, STATED, because that is the rule this table is written under: a
    // NEW overclaim written into an AI2C document escapes this gate completely.
    // The rule therefore names the three files rather than a pattern like *ai2c*,
    // so that adding a fourth is a visible edit here.
    match: /[\\/]docs[\\/]ai2c-(white-paper|white-paper-draft|talking-points)\.(md|tex)$/,
    why: 'submitted-proposal artefacts, gitignored and never published from this repository; '
       + 'their text belongs to whoever signed them, not to this build',
  },
  {
    // P0-62. Dated observation records: a UX bug list and a capability audit,
    // each of which quotes what a screen DISPLAYED on the day it was walked.
    // Their value is fidelity to what was seen, so renumbering them to today's
    // derivation would destroy the thing they are for -- a row reading
    // "About | PASS | ... 44 NIST 800-53 controls" is a transcription of a
    // screen, not this project asserting a total.
    //
    // THE COST, STATED: a genuinely forward-looking claim written into one of
    // these two files escapes this gate. That is a real hole, and it is why the
    // rule names two specific documents rather than a pattern like *audit*.md.
    match: /[\\/](playwright-ux-bugs|claude-ai-capabilities-audit)\.md$/,
    why: 'dated observation records -- each figure is a transcription of what a screen '
       + 'displayed on the day it was audited, not a claim being published now',
  },
];

/** P0-207. Every enumerated path lands in `acc` or in a named, counted bucket. */
const scanSkips = new Map();
const bumpScanSkip = (n) => scanSkips.set(n, (scanSkips.get(n) ?? 0) + 1);
let scanPrunedDirs = 0;
let scanUnstattable = 0;
let scanEnumerated = 0;

function walk(dir, acc = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return acc; }
  for (const e of entries) {
    const p = join(dir, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      // A pruned directory is never enumerated, so it is deliberately NOT in
      // the per-file arithmetic. It is counted separately and printed, because
      // a prune nobody is shown is the same silence one level up.
      if (SKIP_DIR.test(p)) { scanPrunedDirs++; continue; }
      walk(p, acc);
      continue;
    }
    if (!st.isFile()) continue;
    scanEnumerated++;
    const bucket = scanSkipOf(p);
    if (bucket) { bumpScanSkip(bucket); continue; }
    if (st.size > OVERSIZE_BYTES) { bumpScanSkip('oversize'); continue; }
    acc.push(p);
  }
  return acc;
}

const excludedCounts = new Map();

// P0-207. The named root files never go through `walk`, so they were never in
// `scanEnumerated` while they WERE in the read count -- which the accounting
// assertion below caught on its first run, off by exactly one. Counting them
// here is the fix; the fact that a one-file discrepancy stopped the gate rather
// than passing quietly is the point of the assertion.
const rootScanFiles = SCAN_ROOT_FILES.map((f) => join(ROOT, f)).filter(existsSync);
scanEnumerated += rootScanFiles.length;

const scanFiles = [...new Set([
  ...rootScanFiles,
  ...SCAN_DIRS.flatMap((d) => (existsSync(join(ROOT, d)) ? walk(join(ROOT, d)) : [])),
])].filter((abs) => {
  const hit = NOT_PUBLISHED.find((r) => r.match.test(abs));
  if (!hit) return true;
  excludedCounts.set(hit.why, (excludedCounts.get(hit.why) ?? 0) + 1);
  return false;
});

// A published count: a number sitting next to the words control(s) / control IDs.
//
// The standard's own name is "800-53", which contains a number followed
// closely by the word "control", so it has to be removed before matching or
// every mention of NIST reads as a claim of 53 controls. Badge URLs spell it
// "800--53" and encode spaces as %20, hence the normalisation.
// A control identifier also ends in a number and is very often followed by the
// word "control" ("the SC-28 control", "AC-5 control reference"), so the IDs go
// too. Likewise "Rev 5 controls", which names the revision of the standard.
// Markdown emphasis sits BETWEEN the number and the noun ("**48** control IDs"),
// which silently defeated the match until it was caught by deliberately
// breaking a published figure and watching this gate stay green. Strip it.
const normaliseLine = (line) => line
  .replace(/[*`_]+/g, '')
  .replaceAll('%20', ' ')
  // P0-62: the `SP` had to be swallowed WITH the number. Stripping "800-53"
  // on its own left a bare "SP" standing between the count and the noun, and
  // the CLAIM pattern below only tolerates a fixed set of connector words —
  // so `docs/compliance/COMPLIANCE-NIST-800-53.md`'s own opening sentence, "enumerates
  // 44 selected NIST SP 800-53 Rev. 5 control IDs", was INVISIBLE to this
  // gate. The flagship compliance document's headline figure, in the gate
  // built to check exactly that.
  .replace(/\b(?:SP\s+)?800-{1,2}53\b/gi, ' ')
  .replace(/\bSP\s+800\b/gi, ' ')
  .replace(new RegExp(`\\b(?:${FAMILIES})-[0-9]{1,2}\\b`, 'g'), ' ')
  .replace(/\bRev(?:ision)?\.?\s+\d\b/gi, ' ')
  // P0-123: this repository's own work-item IDs are shaped P<digit>-<digits>,
  // and the digits after the hyphen are not preceded by a word character, so
  // "P1-33 Routing panel controls" parsed as a published claim of 33 controls.
  // Stripped for the same reason control IDs are: a token that merely ENDS in a
  // number, standing near the word "control", is not a count.
  .replace(/\bP\d+-\d+\b/g, ' ');

// Two shapes: "N controls" and "N control IDs". "N control families" is a count
// of families, not controls, and is excluded. The lookbehind stops IL5, AC-12
// and version strings from donating their trailing digit.
//
// P0-123 -- WHY THIS IS NO LONGER A FIXED LIST OF CONNECTOR WORDS. It was
//
//   (?:selected|distinct|tracked|unique|baseline|NIST)\s+
//
// an allow-list of six adjectives permitted to stand between the number and the
// noun. Every adjective NOT on it made a published figure invisible, and the one
// this project actually writes is `security`. So
//
//   README.md:19    "A Go backend with 44 NIST 800-53 security controls implemented"
//   README.md:388   "RigRun implements 44 NIST 800-53 Rev 5 security controls"
//   openapi.yaml:8  "a tracked baseline of 44 NIST 800-53 security controls"
//
// were all UNSEEN by the gate built to see exactly them, while the neighbouring
// "52 NIST 800-53 controls" on README.md:218 was caught, because that line
// happens to carry no adjective. The gate was not being lenient about 44; it
// could not perceive 44 -- which is the worse of the two failures, because a
// green run reads as "checked".
//
// Replaced with a BOUNDED RUN of adjective-shaped words: at most three, each a
// bare word, none of them a STOP word. The stop list is what keeps the match
// from crossing a phrase boundary and reading a different sentence's number --
// "44 of the 52 controls" must not report 44, because there the leading number
// is a denominator, not the total. Bounded rather than open (`.*`) for the same
// reason.
//
// To re-derive the hole: change any "N security controls" line in README.md to
// a number nothing derives and run this script. It goes red now. It stayed
// green before.
const CLAIM_STOP = 'of|the|a|an|and|or|in|on|for|to|with|than|from|by|is|are|was|were|be|been'
  + '|but|not|no|its|their|our|these|those|that|this|which|who|whose|when|while|because'
  + '|so|as|at|per|via|plus|minus|over|under|between|among|across|only|just|also|more|most'
  + '|less|fewer|other|others|same|each|every|any|all|both|either|neither|out|up|down|about'
  + '|into|onto|off|then|now|still|yet|however|though|although|controls|control|families|family';
// NOTE ON ESCAPING, because getting it wrong here fails SILENTLY GREEN: these
// are template literals, so `\b` is a backspace character and `\d` is a bare
// `d`. Every backslash the regex needs has to be doubled. A first cut of this
// change used single backslashes; the gate then reported
// "0 claim(s) checked against 6 derived value(s)" and exited 0 -- a pattern
// that matches nothing looks exactly like a repository with nothing to fix.
// The claim COUNT in the summary line is the tell, and it is printed for
// precisely this reason.
const CLAIM_ADJ = '(?:(?!(?:' + CLAIM_STOP + ')\\b)[A-Za-z][A-Za-z0-9-]*\\s+){0,3}';
const CLAIM = new RegExp(
  '(?<!\\w)(\\d{1,3})\\s+' + CLAIM_ADJ + 'controls?\\b(?!\\s*famil)'
  + '|(?<!\\w)(\\d{1,3})\\s+' + CLAIM_ADJ + 'control\\s+IDs?\\b',
  'gi',
);

// THE THIRD SHAPE -- FINISH.md P0-2402. "N control families" / "N families".
//
// The pattern above ends in `(?!\s*famil)` and the comment beside it says a
// family count "is a count of families, not controls, and is excluded". That is
// true and it is the wrong conclusion, because THIS FILE DERIVES
// `control_families_referenced`. The gate produced a figure, published it in
// its own report, and then declined to check any prose publishing it -- so the
// one label of the six with an explicit exclusion written against it was the
// one with no coverage at all.
//
// The cost is on the record. P0-2123 found go-server/docs/ARCHITECTURE.md
// publishing "across 15 control families, of which 42 appear in
// `internal/security/`" -- wrong in BOTH figures and, in the report's own
// words, "completely silent". The families half was silent because of this
// exclusion; the other half because "42 appear in" ends in no noun. Wave 64
// corrected the sentence by hand. Nothing stopped it coming back.
//
// Checked against `control_families_referenced` ALONE, not against the set of
// six derived values. "16 families" is right because sixteen families are
// referenced, not because 16 happens to be a number this file computes -- and a
// membership test would have passed "11 control families" and "43 families"
// without a murmur.
// THE LOOKBEHIND IS `(?<![\w.])`, NOT `(?<!\w)`, AND THAT DOT IS LOAD-BEARING.
// A decimal version number ends in a digit that no word character precedes --
// `.` is not a word character -- so with the CLAIM pattern's lookbehind this
// fired on `Qwen3.5 Model Family` in two unrelated research documents and
// reported a published claim of "5 control families". Three of this rule's
// first five hits were that, which is the whole argument for running a new
// pattern before trusting it.
//
// AND THE LINE MUST BE ABOUT CONTROLS. "Family" is ordinary English -- a model
// family, a font family, a family of curves -- so unlike "controls" the noun
// alone does not establish the subject. A family claim counts only on a line
// that also says NIST, 800-53, or control. That is what separates
// ARCHITECTURE.md's "referenced across 16 families (see Section 6)", which is a
// published NIST figure, from "Qwen3.5 family dominates", which is not.
const FAMILY_CLAIM = new RegExp(
  '(?<![\\w.])(\\d{1,3})\\s+' + CLAIM_ADJ + '(?:control\\s+)?famil(?:y|ies)\\b',
  'gi',
);
const FAMILY_SUBJECT = /NIST|800-{1,2}53|control/i;

// THE FOURTH SHAPE -- FINISH.md P2-2408. A NUMBER IN ITS OWN TABLE CELL.
//
// P2-2408 is a STATED LIMIT, proved rather than assumed: appending
//
//     | **99** | NIST controls the server enforces |
//
// to docs/compliance/CAPABILITY-SHEET.md left this gate at exit 0. Both instruments miss
// it for the same structural reason and from opposite sides -- the anchors are
// a registry and a registry covers what is registered; the CLAIM scan reads
// unknown sites but reads them BY THE NOUN AFTER THE NUMBER, and a GFM table
// puts a pipe there. The most precise way this repository publishes a figure
// was, again, the one shape with no rule at all (wave 65 found the mirror of
// this: label-before-number, also across a pipe).
//
// The rule is a CELL rule, not a regex over the line, because "the number is
// alone in its cell" is the whole signal. Three conditions, all required:
//
//   1. the line is a GFM table row;
//   2. some cell is a BARE integer once emphasis/backticks are stripped;
//   3. an ADJACENT cell says "control"/"controls", and the line names NIST or
//      800-53.
//
// MEASURED BEFORE IT WAS WRITTEN, because a newly un-blinded detector's first
// output is a claim about the detector (WAVES.md, wave 37). Over all 160
// tracked prose files the rule returns FIVE hits and every one is a real
// published control figure: README.md's 11 and 53 (already anchored, so this
// agrees with a check that exists), and COMPLIANCE-NIST-800-53.md's three
// MOBILE rows. Zero false positives, which is why no discriminator is needed
// here and why one WAS needed for the i18n widening next door.
//
// The mobile rows are excluded by the same MOBILE_LABEL_RE the exemption audit
// already uses: those figures derive from a repository that is not this one
// (P5-9), so requiring them to be in `derivedValues` would demand this gate
// reproduce a number it has explicitly recorded that it cannot.
const TABLE_SUBJECT = /NIST|800-{1,2}53/i;
const TABLE_CONTROL_NOUN = /\bcontrols?\b/i;

/** Every bare-integer cell on `raw` that an adjacent cell calls a control. */
export function tableClaimsOn(raw) {
  const out = [];
  if (!raw.trimStart().startsWith('|')) return out;
  if (!TABLE_SUBJECT.test(raw)) return out;
  const cells = raw.split('|');
  for (let c = 0; c < cells.length; c++) {
    const bare = cells[c].replace(/[*`_\s]/g, '');
    if (!/^\d{1,3}$/.test(bare)) continue;
    const prev = cells[c - 1] ?? '';
    const next = cells[c + 1] ?? '';
    if (!TABLE_CONTROL_NOUN.test(prev) && !TABLE_CONTROL_NOUN.test(next)) continue;
    out.push({ n: Number(bare), prev, next });
  }
  return out;
}

// Prose that legitimately names a number which is not a whole-product total.
// Each marker is a claim that the number is scoped, and the scope is visible in
// the line, which is the property this whole item is about.
const EXEMPT = /nist-count-exempt:/i;
// Historical / corrective prose. A sentence REPORTING a discarded figure is not
// publishing it, and the corrections log has to keep quoting the old numbers to
// be worth anything.
//
// This is deliberately evaluated on a small window around each match rather
// than on the whole line. A line-wide test is how the first version of this
// gate silently skipped a CAPABILITY-SHEET row carrying FOUR published numbers,
// because one clause elsewhere on it said "of which" -- an escape hatch wide
// enough to swallow the claims it was meant to sit beside.
// P0-2402 adds the last alternative: a RENUMBERING, "51 to 52", "15 families
// to 16". A sentence reporting that a figure MOVED is reporting history, and
// the corrections log in docs/compliance/CLAIMS-EVIDENCE.md is built out of them -- it
// says "three of those figures moved by exactly one ... 51 to 52, 42 to 43,
// 15 families to 16", which is the gate's own success being recorded and was
// read as three stale publications. None of the fixed vocabulary above appears
// near it; the SHAPE is the signal.
const HISTORICAL = /\b(previously|formerly|used to|no longer|corrected|stale|drift\w*|recount\w*|never substantiated|unreconciled|does not reproduce|old figure|retired|quotation of|\d{1,3}\s+(?:\w+\s+){0,2}to\s+\d{1,3}\b)/i;
const HISTORICAL_WINDOW = 90;

const derivedValues = new Set(Object.values(LABELS).map((l) => l.value).filter((v) => v !== null));
const claimSites = [];
const familyClaimSites = [];
const tableClaimSites = [];

// ---------------------------------------------------------------------------
// IS THE EXEMPTION MECHANISM SOUND, OR MERELY UNEXERCISED? -- FINISH.md P0-2401.
//
// P0-2124 already records two mistakes made in order: the marker must sit on
// the LINE THE NUMBER IS ON, and its explanation MAY NOT RESTATE THE FIGURE,
// because a restated figure is a new published claim wearing the marker that
// suppresses it. Both rules were written down. NEITHER WAS ENFORCED, so both
// were one careless edit from returning, and the gate would have gone green.
//
// A third hole was not recorded at all, and it is the widest. `EXEMPT.test(raw)`
// is a WHOLE-LINE test that `return`s, so ONE marker suppresses EVERY figure on
// its line. That is precisely the defect the HISTORICAL rule twelve lines below
// was narrowed to a 90-character window to escape -- its own comment says a
// line-wide test "silently skipped a CAPABILITY-SHEET row carrying FOUR
// published numbers" -- and the lesson was applied to one of the two line-wide
// tests in this file and not the other.
//
// EXEMPT is NOT windowed, deliberately: the convention every existing marker
// follows puts the comment at the END of a long Markdown table row, often 200
// characters from the figure it scopes, so windowing would silently void the
// markers already in the tree. Instead the suppression is COUNTED AND PRINTED.
// A marker that quietly covers five figures now says so on screen, which is the
// remedy this gate applies to every other exclusion it makes.
//
// And the two written rules are enforced here rather than trusted.
// ---------------------------------------------------------------------------

const exemptions = [];

// Declared here rather than beside the orphaned-label check that consumes it,
// because the exemption audit below has to ask the same question: a marker that
// suppresses a MOBILE LABEL row is doing real work even though the claim scan
// could never have seen that row. The first cut of the "exempts nothing" rule
// asked only the claim scan, and reported seven legitimate markers as dead --
// an instrument measuring its own blind spot and calling the result an error.
const MOBILE_LABELS = [
  'mobile_runtime_verified', 'mobile_baseline_listed', 'mobile_baseline_with_logic',
  'mobile_baseline_without_logic', 'dart_lib_referenced',
];
const MOBILE_LABEL_RE = new RegExp(
  '`(' + MOBILE_LABELS.join('|') + ')`[^0-9\\n]{0,8}([0-9]{1,3})',
  'g',
);

function auditExemption(file, lineNo, raw) {
  // The marker's own explanatory text, i.e. everything after `nist-count-exempt:`.
  const at = raw.toLowerCase().indexOf('nist-count-exempt:');
  const explanation = raw.slice(at + 'nist-count-exempt:'.length).replace(/--+>\s*$/, '');
  // The prose the marker is suppressing: the line with the marker removed.
  const subject = raw.slice(0, at).replace(/<!--\s*$/, '');

  // How many claim-shaped figures did this one marker suppress?
  const suppressed = [];
  const sline = normaliseLine(subject);
  CLAIM.lastIndex = 0;
  let m;
  while ((m = CLAIM.exec(sline)) !== null) {
    const n = Number(m[1] ?? m[2]);
    if (Number.isFinite(n) && n >= 5) suppressed.push(n);
  }
  // ...and the figures the ORPHANED-LABEL check would have flagged, which the
  // claim scan is structurally unable to see. See the note on MOBILE_LABEL_RE.
  MOBILE_LABEL_RE.lastIndex = 0;
  while ((m = MOBILE_LABEL_RE.exec(subject)) !== null) suppressed.push(Number(m[2]));

  // P0-2124, rule two, now enforced: the explanation may not restate the figure.
  // A number inside the marker is a claim published under cover of the thing
  // that exempts it, and nothing downstream would ever check it.
  const eline = normaliseLine(explanation);
  CLAIM.lastIndex = 0;
  const restated = [];
  while ((m = CLAIM.exec(eline)) !== null) {
    const n = Number(m[1] ?? m[2]);
    if (Number.isFinite(n) && n >= 5) restated.push(n);
  }
  if (restated.length) {
    fail(`${file}:${lineNo} — the nist-count-exempt explanation RESTATES the figure `
      + `(${restated.join(', ')}). P0-2124: an exemption that republishes the number it\n`
      + '        exempts is a claim nothing can check, because the marker suppresses the\n'
      + '        line it is written on. State the scope, not the count.\n'
      + `        ${explanation.trim().slice(0, 160)}`);
  }

  // P0-2124, rule one, now enforced: a marker with no figure on its line is
  // either misplaced (the number is on another line and still unchecked) or
  // left behind by an edit. Either way it is not doing the job it claims.
  if (suppressed.length === 0) {
    fail(`${file}:${lineNo} — a nist-count-exempt marker sits on a line publishing NO `
      + 'figure this gate would have flagged.\n'
      + '        P0-2124: the marker must sit on the line the number is on. An exemption\n'
      + '        that exempts nothing means the figure it was written for is on another\n'
      + '        line, unmarked and unchecked — or the prose moved and the marker did not.\n'
      + `        ${raw.trim().slice(0, 160)}`);
  }

  exemptions.push({ file, line: lineNo, suppressed });
}

let scanRead = 0;
for (const abs of scanFiles) {
  let text;
  try {
    // P3-362. `oversize` is its own bucket rather than folded into
    // `unreadable`: "too big to read as a string" and "permission denied" are
    // different facts and only one of them is usually a runaway write in
    // flight.
    const r = readTextBounded(abs);
    if (r.text === null) {
      bumpScanSkip('oversize');
      oversizedSeen.push({ rel: rel(abs), bytes: r.bytes });
      continue;
    }
    text = r.text;
  } catch {
    // Enumerated, then unreadable. Counted, because a path that leaves the
    // arithmetic short with nothing said IS the P0-207 defect.
    bumpScanSkip('unreadable');
    continue;
  }
  // The extension buckets are an optimisation; these two are the guarantee. A
  // text file this scan has never heard of is READ, and only actual NUL bytes
  // or one enormous generated line stop it -- which is the difference between a
  // denylist and an allowlist wearing one's clothes.
  if (text.indexOf('\x00') !== -1) {
    bumpScanSkip('binary-bytes');
    continue;
  }
  if (text.split('\n').some((l) => l.length > 5000)) {
    bumpScanSkip('minified');
    continue;
  }
  scanRead++;
  if (!/NIST|control/i.test(text)) continue;
  text.split(/\r?\n/).forEach((raw, i) => {
    if (EXEMPT.test(raw)) { auditExemption(rel(abs), i + 1, raw); return; }
    const line = normaliseLine(raw);
    CLAIM.lastIndex = 0;
    let m;
    while ((m = CLAIM.exec(line)) !== null) {
      const n = Number(m[1] ?? m[2]);
      if (!Number.isFinite(n) || n < 5) continue; // "3 controls" in prose about a trio, etc.
      const window = line.slice(
        Math.max(0, m.index - HISTORICAL_WINDOW),
        m.index + m[0].length + HISTORICAL_WINDOW,
      );
      if (HISTORICAL.test(window)) continue;
      claimSites.push({ file: rel(abs), line: i + 1, n, text: raw.trim() });
    }
    // P2-2408, the table-cell shape. Deliberately ABOVE the FAMILY_SUBJECT
    // early-return: that `return` is why a rule added after the family rule
    // would silently never run on a line the family subject test rejects,
    // which is the same "a later reader inherits an earlier rule's scope"
    // defect this file has filed twice.
    for (const t of tableClaimsOn(raw)) {
      if (t.n < 5) continue;
      // A mobile figure is derived in rigrun-mobile (P5-9) and cannot be
      // reproduced here. Same test the exemption audit uses, so the two cannot
      // disagree about what "a mobile row" is.
      MOBILE_LABEL_RE.lastIndex = 0;
      if (MOBILE_LABEL_RE.test(raw)) continue;
      if (HISTORICAL.test(raw)) continue;
      tableClaimSites.push({ file: rel(abs), line: i + 1, n: t.n, text: raw.trim() });
    }
    // The family shape, checked against its own single derivation.
    if (!FAMILY_SUBJECT.test(raw)) return;
    FAMILY_CLAIM.lastIndex = 0;
    while ((m = FAMILY_CLAIM.exec(line)) !== null) {
      const n = Number(m[1]);
      if (!Number.isFinite(n) || n < 5) continue;
      // A family count above the number of families the standard HAS is prose
      // about something else entirely, not an overclaim about this product.
      if (n > 20) continue;
      const window = line.slice(
        Math.max(0, m.index - HISTORICAL_WINDOW),
        m.index + m[0].length + HISTORICAL_WINDOW,
      );
      if (HISTORICAL.test(window)) continue;
      familyClaimSites.push({ file: rel(abs), line: i + 1, n, text: raw.trim() });
    }
  });
}

// ---------------------------------------------------------------------------
// ANCHORS -- FINISH.md P0-2400. THE OTHER HALF OF THIS GATE.
//
// WHAT THE CLAIM SCAN ABOVE CANNOT DO, MEASURED RATHER THAN ASSUMED.
//
// The scan perceives exactly two shapes: "N controls" and "N control IDs". It
// is a good instrument for one job -- finding a published figure at a site
// nobody registered -- and it is structurally blind to the other. Measured on
// 2026-09-20 against this tree, with an instrument that flagged every 1-3 digit
// number standing within 60 characters of compliance language in the same file
// set this scan walks:
//
//   268 numeric tokens near compliance language
//    18 perceived by the CLAIM regex
//   250 NOT perceived
//    24 of those 250 equal to one of the six values this file derives
//
// Seven per cent perception. And the cost was not theoretical, because the tree
// was GREEN on the day that was measured:
//
//   README.md:569              | **52** |   go_source_referenced is 53
//   README.md:571              | **38** |   go_source_and_test    is 39
//   COMPLIANCE...:76  `go_source_referenced` | 51 |          -- stale by 2
//   COMPLIANCE...:77  `security_package_referenced` | 42 |   -- stale by 1
//   COMPLIANCE...:78  `control_families_referenced` | 15 |   -- stale by 1
//   COMPLIANCE...:79  `go_source_and_test` | 37 |            -- stale by 2
//   COMPLIANCE...:81  `union_all_surfaces` | 66 |            -- stale by 11,
//                                             and OVERSTATED by 11
//   CLAIMS-EVIDENCE.md:170-172 the same five figures again
//
// Eleven stale publications of this file's own six labels, and four of them are
// in docs/compliance/COMPLIANCE-NIST-800-53.md -- the document named in this script's own
// header as the thing it exists to keep true. README.md:572 says, three lines
// under the stale rows: "Every one of these figures is **gated**: if a number
// published anywhere in this repository stops reproducing from source, CI
// fails." It did not fail. The reason is mechanical and it is the whole finding:
//
//     |   **52**   |   Distinct control IDs referenced ...
//          ^number      ^noun
//
// a Markdown table cell puts a pipe between the number and the word that gives
// it meaning, and a scan that recognises a figure by the noun after it cannot
// see a figure published in a table. Neither can it see
// "`go_source_referenced` | 51 |", where the meaning is carried by a LABEL
// NAME in front of the number rather than a noun behind it -- which is the most
// precise way this repository publishes these figures, and therefore the shape
// that most deserved a gate.
//
// WHY AN ANCHOR TABLE RATHER THAN A WIDER SCAN.
//
// Widening the scan cannot fix this. To see "| **52** |" a pattern must accept
// a bare number in a table cell, and a document full of tables is a document
// full of bare numbers in cells; the pattern would fire on every row of the
// STIG checklist and every port number in a deployment table. The scan's
// narrowness is not a bug in it, it is the price of scanning text nobody
// registered.
//
// The complementary instrument is the one check-readme-counts.mjs already
// proves out (P0-123): an EXACT PUBLISHED SUBSTRING per derived value, built
// from the derivation, asserted to appear verbatim. It cannot find an
// unregistered site -- the scan does that -- but at a registered site it is
// strictly stronger than the scan in two ways:
//
//   1. IDENTITY, not membership. The scan asks `derivedValues.has(n)`, so a
//      line publishing "43 controls" passes whether it means
//      security_package_referenced (43) or is a stale go_source_referenced
//      that happens to collide with another label's value. An anchor asks
//      whether THIS label's value appears at THIS site.
//   2. It fails on DELETION and on REWORDING, not only on a wrong number. A
//      scan sees nothing when a sentence is removed; that is indistinguishable
//      from a clean file.
//
// So both, and they divide the surface the way their failure modes do: the scan
// owns unknown sites, the anchors own the flagship publications. Every anchor
// below is a figure the scan measurably could not perceive, or one it can only
// check for membership.
//
// `--fix` rewrites each anchor in place, by the same
// one-match-or-refuse rule check-readme-counts uses.
//
// WHAT THE TWO INSTRUMENTS TOGETHER STILL DO NOT COVER, MEASURED THE SAME WAY.
//
// Proved by writing it and watching the gate stay green: a NEW figure, in a
// shape the scan cannot perceive, at a site no anchor names, is not caught.
// Appending
//
//     | **99** | NIST controls the server enforces |
//
// to docs/compliance/CAPABILITY-SHEET.md leaves this gate at exit 0. The anchors are a
// registry, and a registry covers what is registered; the scan reads unknown
// sites, and reads them by the noun after the number.
//
// That is a real hole and it is narrower than the one it replaces, in the one
// way that matters: it now requires someone to ADD a publication, where before
// it was enough for the tree to change under publications that already existed.
// Every stale figure this lane found -- ten of them -- was the second kind. The
// fix for the first kind is an anchor, which is one line here and is what the
// FAIL message asks for by name.
// ---------------------------------------------------------------------------

const V = Object.fromEntries(Object.entries(LABELS).map(([k, l]) => [k, l.value]));

/**
 * @type {Array<{name: string, file: string, must: string, why: string}>}
 */
const ANCHORS = [
  // --- docs/compliance/README-SECURITY-NOTES.md: the self-assessment figure table (moved in L9).
  // A four-row Markdown table, every number of which is in its own cell and therefore invisible above.
  {
    name: 'readme_table_server_runtime_verified',
    file: 'docs/compliance/README-SECURITY-NOTES.md',
    must: `| **${V.server_runtime_verified}** | Controls the running server`,
    why: 'server_runtime_verified, README figure table',
  },
  {
    name: 'readme_table_go_source_referenced',
    file: 'docs/compliance/README-SECURITY-NOTES.md',
    must: `| **${V.go_source_referenced}** | Distinct control IDs`,
    why: 'go_source_referenced, README figure table',
  },
  {
    name: 'readme_table_control_families_referenced',
    file: 'docs/compliance/README-SECURITY-NOTES.md',
    must: `across ${V.control_families_referenced} families. A reference is a mention`,
    why: 'control_families_referenced, README figure table prose',
  },
  {
    name: 'readme_table_security_package_referenced',
    file: 'docs/compliance/README-SECURITY-NOTES.md',
    must: `| **${V.security_package_referenced}** | Of those, the ones referenced inside`,
    why: 'security_package_referenced, README figure table',
  },
  {
    name: 'readme_table_go_source_and_test',
    file: 'docs/compliance/README-SECURITY-NOTES.md',
    must: `| **${V.go_source_and_test}** | Of those, the ones also named in a Go test.`,
    why: 'go_source_and_test, README figure table',
  },

  // --- docs/compliance/COMPLIANCE-NIST-800-53.md: the label table. This script's header
  // names this document as the thing it exists to keep true, and every row of
  // that table was stale while this gate reported the tree clean.
  {
    name: 'compliance_label_server_runtime_verified',
    file: 'docs/compliance/COMPLIANCE-NIST-800-53.md',
    must: `| \`server_runtime_verified\` | ${V.server_runtime_verified} |`,
    why: 'the label table row that names the derivation',
  },
  {
    name: 'compliance_label_go_source_referenced',
    file: 'docs/compliance/COMPLIANCE-NIST-800-53.md',
    must: `| \`go_source_referenced\` | ${V.go_source_referenced} |`,
    why: 'the label table row that names the derivation',
  },
  {
    name: 'compliance_label_security_package_referenced',
    file: 'docs/compliance/COMPLIANCE-NIST-800-53.md',
    must: `| \`security_package_referenced\` | ${V.security_package_referenced} |`,
    why: 'the label table row that names the derivation',
  },
  {
    name: 'compliance_label_control_families_referenced',
    file: 'docs/compliance/COMPLIANCE-NIST-800-53.md',
    must: `| \`control_families_referenced\` | ${V.control_families_referenced} |`,
    why: 'the label table row that names the derivation',
  },
  {
    name: 'compliance_label_go_source_and_test',
    file: 'docs/compliance/COMPLIANCE-NIST-800-53.md',
    must: `| \`go_source_and_test\` | ${V.go_source_and_test} |`,
    why: 'the label table row that names the derivation',
  },
  {
    name: 'compliance_label_union_all_surfaces',
    file: 'docs/compliance/COMPLIANCE-NIST-800-53.md',
    must: `| \`union_all_surfaces\` | ${V.union_all_surfaces} |`,
    why: 'the label table row that names the derivation',
  },

  // --- docs/compliance/CLAIMS-EVIDENCE.md: the same six figures published again, in a
  // running sentence, each behind a backticked label name.
  {
    name: 'claims_evidence_labels_runtime',
    file: 'docs/compliance/CLAIMS-EVIDENCE.md',
    must: `\`server_runtime_verified\` ${V.server_runtime_verified},`,
    why: 'the label roll-call in the P0-52 resolution entry',
  },
  {
    name: 'claims_evidence_labels_go_and_security',
    file: 'docs/compliance/CLAIMS-EVIDENCE.md',
    must: `\`go_source_referenced\` ${V.go_source_referenced}, \`security_package_referenced\` ${V.security_package_referenced},`,
    why: 'the label roll-call in the P0-52 resolution entry',
  },
  {
    name: 'claims_evidence_labels_families_and_test',
    file: 'docs/compliance/CLAIMS-EVIDENCE.md',
    must: `\`control_families_referenced\` ${V.control_families_referenced}, \`go_source_and_test\` ${V.go_source_and_test},`,
    why: 'the label roll-call in the P0-52 resolution entry',
  },
  {
    name: 'claims_evidence_labels_union',
    file: 'docs/compliance/CLAIMS-EVIDENCE.md',
    must: `\`union_all_surfaces\` ${V.union_all_surfaces}.`,
    why: 'the label roll-call in the P0-52 resolution entry',
  },

  // --- docs/compliance/CAPABILITY-SHEET.md: one cell carrying three figures, two of which
  // the scan cannot see (the families count is excluded by the scan's own
  // `(?!\s*famil)`, and "43 of them inside" ends in no noun at all).
  {
    name: 'capability_sheet_row',
    file: 'docs/compliance/CAPABILITY-SHEET.md',
    must: `**${V.server_runtime_verified}** controls the running server proves per request; `
      + `**${V.go_source_referenced}** control IDs referenced in non-test Go source across `
      + `${V.control_families_referenced} families`,
    why: 'the NIST row of the capability sheet',
  },
  {
    name: 'capability_sheet_security_package',
    file: 'docs/compliance/CAPABILITY-SHEET.md',
    must: `**${V.security_package_referenced}** of them inside \`internal/security/\``,
    why: 'security_package_referenced, capability sheet',
  },

  // --- go-server/docs/ARCHITECTURE.md. GITIGNORED (.gitignore:66, the legacy
  // bare `ARCHITECTURE.md` rule), which is why anchors are resolved against the
  // FILESYSTEM and not `git ls-files`: an anchor that silently resolves to
  // "file absent, nothing to check" on the one document the free-text scan was
  // already reaching is the P0-207 defect wearing a new hat. A missing anchor
  // file is exit 2, below.
  {
    name: 'architecture_package_table',
    unpublished: true,
    file: 'go-server/docs/ARCHITECTURE.md',
    must: `| ${V.security_package_referenced} NIST 800-53 control IDs referenced across ${V.control_families_referenced} families (see Section 6) |`,
    why: 'the package table row for internal/security',
  },
  {
    name: 'architecture_family_sentence',
    unpublished: true,
    file: 'go-server/docs/ARCHITECTURE.md',
    must: `across **${V.control_families_referenced} control families**, of which **${V.security_package_referenced}** appear in`,
    why: 'the sentence P0-2123 found wrong in BOTH figures and completely silent',
  },

  // --- go-server/openapi.yaml. The scan CAN see both of these; they are
  // anchored anyway, because the scan can only ask whether the number is one of
  // six derived values, and this is the machine-readable API description a
  // consumer generates a client from.
  {
    name: 'openapi_server_runtime_verified',
    file: 'go-server/openapi.yaml',
    must: `${V.server_runtime_verified} NIST 800-53 controls per request`,
    why: 'server_runtime_verified, the OpenAPI description',
  },
  {
    name: 'openapi_go_source_referenced',
    file: 'go-server/openapi.yaml',
    must: `references ${V.go_source_referenced} control IDs in`,
    why: 'go_source_referenced, the OpenAPI description',
  },
];

/**
 * The anchor's own literal with every run of digits turned into a wildcard.
 *
 * Derived from `must` rather than written out per anchor, for the reason
 * check-readme-counts.mjs states: a table of regexes maintained beside the
 * literals is one fact written twice.
 *
 * NOTE ON ESCAPING, and it is the reason this is a regex LITERAL and not a
 * string handed to `new RegExp`: in a template literal `\d` is a bare `d` and
 * `\\` is one backslash, and the failure is SILENT -- a pattern that matches
 * nothing is indistinguishable from a tree with nothing wrong in it. Written as
 * literals the bytes are what they look like.
 */
function anchorPattern(must) {
  const escaped = must.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped.replace(/\d+/g, '[0-9]+'), 'g');
}

/** Anchor files absent BY DESIGN, named in the summary so the hole is visible. */
const UNPUBLISHED_ANCHORS = new Set();

/**
 * Is this a path git is told to ignore? PROVEN, not declared.
 *
 * `unpublished: true` asserts a document can never be published. If git does
 * not ignore it the assertion is false, and the field has become an excuse
 * with better manners -- the class this repository keeps filing against
 * itself. So the flag is checked, and a wrong one is exit 2.
 */
function isDeliberatelyUnpublished(file) {
  try {
    execFileSync("git", ["-C", ROOT, "check-ignore", "-q", "--", file],
                 { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Anchors are filesystem-resolved. An absent file is exit 2 -- UNLESS it is
 * absent BY DESIGN, in which case it holds no PUBLISHED claim, and a gate
 * whose whole subject is published claims has nothing there to check.
 *
 * P0-2370, measured by 65C. go-server/docs/ARCHITECTURE.md is gitignored
 * deliberately (.gitignore:94) because it asserts IL5 controls and FIPS 140-2
 * validated cryptography, which this product has not earned. Every
 * actions/checkout is a clone, so the file is never present in CI and this
 * gate returned exit 2 on EVERY run it was part of, while exiting 0 on the
 * author's disk. That gap is exactly why nobody saw it.
 *
 * Still checked when the file IS present: the numbers being right on a
 * developer's disk costs nothing and catches drift a wave earlier.
 */
/**
 * Validate EVERY `unpublished: true` declaration, once, before anything is
 * memoised. The first cut of this checked the flag inside anchorText, which
 * is called once per FILE while the flag is written once per ANCHOR -- so on
 * a file with two anchors only the first one's flag was ever read, and a
 * false declaration on the second was silently honoured. Whether the lie was
 * caught depended on the order of the table. Found by falsifying this fix,
 * not by reading it.
 */
function validateUnpublishedDeclarations() {
  for (const a of ANCHORS) {
    if (!a.unpublished) continue;
    if (isDeliberatelyUnpublished(a.file)) continue;
    console.error(
      `[check:nist-counts] COULD NOT CHECK: anchor ${a.name} marks ${a.file} `
      + "`unpublished: true`, and git does NOT ignore that path. The flag says "
      + "this document can never be published; git says it can. One of them is "
      + "wrong and a gate may not pick. Exit 2.",
    );
    process.exit(2);
  }
}

const UNPUBLISHED_FILES = new Set(
  ANCHORS.filter((a) => a.unpublished).map((a) => a.file),
);

function anchorText(file) {
  const abs = join(ROOT, file);
  if (false) {
    console.error(
      `[check:nist-counts] COULD NOT CHECK: anchor ${file} is marked `
      + "`unpublished: true`, and git does NOT ignore it. The flag says this "
      + "document can never be published; git says it can. One of them is wrong "
      + "and a gate may not pick. Exit 2.",
    );
    process.exit(2);
  }
  if (UNPUBLISHED_FILES.has(file) && !existsSync(abs)) {
    UNPUBLISHED_ANCHORS.add(file);
    return null;
  }
  if (!existsSync(abs)) {
    console.error(
      `[check:nist-counts] COULD NOT CHECK: anchor file ${file} does not exist.\n`
      + '  An anchor whose file is absent is not an anchor that passed. Exit 2.',
    );
    process.exit(2);
  }
  const r = readTextBounded(abs);
  if (r.text === null) {
    console.error(
      `[check:nist-counts] COULD NOT CHECK: anchor file ${file} is ${r.bytes} bytes,`
      + ' over the read bound. Exit 2.',
    );
    process.exit(2);
  }
  return r.text;
}

// P3-2129. THE TREE THE MEASUREMENT WAS TAKEN OVER.
//
// Every derivation above counts `git ls-files`, so a file created this wave is
// invisible to it until someone stages it. Run mid-wave,
// check-readme-counts --fix rewrote four claims and passed; run again after the
// staging it rewrote EIGHT, three of them ones it had just "fixed". The second
// run was not finding new drift. It was measuring a different tree.
//
// A check may still run in a dirty tree -- refusing would make the gate useless
// during the work it exists to protect -- but it says which tree it measured.
// `--fix` may NOT: writing a derived number into a document is publishing it,
// and publishing a figure derived from half a tree is worse than publishing a
// stale one, because the stale one at least reproduced once.
function untrackedFirstParty() {
  try {
    return execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: ROOT, encoding: 'utf8',
    }).split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

const untracked = untrackedFirstParty();

// THE REFUSAL COMPUTES THE ACTUAL QUESTION RATHER THAN A PROXY FOR IT.
//
// "Any untracked file exists" is not the condition that makes --fix unsafe;
// "an untracked file would change a derived value if it were staged" is. Five
// lanes work this tree at once and every one of them creates files, so a gate
// that refuses on the proxy refuses essentially always -- and a gate that is
// always refusing is one people route around, which is P0-128's failure mode
// arriving through the door marked caution.
//
// The precise question is cheap here because every label is a census of control
// IDs over go-server: re-derive all six with the untracked files folded in and
// compare. On the run that motivated this, the untracked file was another lane's
// `p0_2320_the_round_trip_test.go`, which contains no control ID at all and
// therefore provably cannot move any of the six. The proxy would have blocked
// the reconciliation this lane exists to perform, over a file that could not
// have affected it.
function wouldChangeADerivation() {
  const extraGo = untracked.filter((f) => f.startsWith('go-server/') && f.endsWith('.go'));
  if (extraGo.length === 0) return null;
  const withExtra = [...goFiles, ...extraGo];
  const nonTest2 = unionOver(withExtra, (f) => f.endsWith('.go') && !f.endsWith('_test.go'));
  const test2 = unionOver(withExtra, (f) => f.endsWith('_test.go'));
  const sec2 = unionOver(
    [...tracked('go-server/internal/security'),
      ...extraGo.filter((f) => f.startsWith('go-server/internal/security/'))],
    (f) => f.endsWith('.go') && !f.endsWith('_test.go'),
  );
  const moved = [];
  const cmp = (name, now, then) => { if (now !== then) moved.push(`${name}: ${now} -> ${then}`); };
  cmp('go_source_referenced', V.go_source_referenced, nonTest2.ids.size);
  cmp('security_package_referenced', V.security_package_referenced, sec2.ids.size);
  cmp('control_families_referenced', V.control_families_referenced, familiesOf(nonTest2.ids).size);
  cmp('go_source_and_test', V.go_source_and_test,
    new Set([...nonTest2.ids].filter((id) => test2.ids.has(id))).size);
  cmp('union_all_surfaces', V.union_all_surfaces,
    new Set([...nonTest2.ids, ...test2.ids]).size);
  return moved.length ? moved : null;
}

if (args.has('--fix')) {
  const moved = wouldChangeADerivation();
  if (moved) {
    console.error(
      '[check:nist-counts] REFUSING TO --fix: an untracked, non-ignored file in this tree'
      + ' would change a derived figure if it were staged (P3-2129).\n'
      + '  Every figure here derives from `git ls-files`, so that file is NOT in the\n'
      + '  numbers about to be written into the documents. --fix would reconcile the\n'
      + '  published surface against half a tree, and the next run after staging would\n'
      + '  rewrite claims it had just "fixed". Stage or remove it, then re-run.\n'
      + moved.map((m) => `    ${m}`).join('\n') + '\n'
      + untracked.slice(0, 10).map((f) => `    untracked: ${f}`).join('\n')
      + (untracked.length > 10 ? `\n    ... and ${untracked.length - 10} more` : ''),
    );
    process.exit(2);
  }
  if (untracked.length > 0) {
    console.log(
      `--fix: ${untracked.length} untracked, non-ignored file(s) present; none of them`
      + ' changes any of the six derivations, so the tree they are missing from is the'
      + ' same tree these figures describe (P3-2129).',
    );
  }
  let changed = 0;
  const unresolved = [];
  const byFile = new Map();
  for (const a of ANCHORS) {
    if (!byFile.has(a.file)) byFile.set(a.file, anchorText(a.file));
    if (byFile.get(a.file) === null) continue;
    let text = byFile.get(a.file);
    if (text.includes(a.must)) continue;
    const hits = [...text.matchAll(anchorPattern(a.must))];
    if (hits.length !== 1) {
      unresolved.push(
        `${a.name}: its published shape matches ${hits.length} place(s) in ${a.file}, so`
        + ` --fix will not guess. Expected: ${JSON.stringify(a.must)}`,
      );
      continue;
    }
    console.log(`  ${a.file}: ${JSON.stringify(hits[0][0])} -> ${JSON.stringify(a.must)}`);
    text = text.slice(0, hits[0].index) + a.must + text.slice(hits[0].index + hits[0][0].length);
    byFile.set(a.file, text);
    changed++;
  }
  for (const [file, text] of byFile) {
    const abs = join(ROOT, file);
    if (readFileSync(abs, 'utf8') !== text) writeFileSync(abs, text);
  }
  if (changed === 0 && unresolved.length === 0) {
    console.log('--fix: nothing to change; every anchored NIST figure already reproduces.');
    process.exit(0);
  }
  console.log(`--fix rewrote ${changed} anchored NIST figure(s).`);
  if (unresolved.length > 0) {
    console.error(`\n--fix could not resolve ${unresolved.length} anchor(s):`);
    for (const line of unresolved) console.error(`  ${line}`);
    process.exit(1);
  }
  process.exit(0);
}

// Figures whose ONLY derivation left this repository with rigrun_mobile/ at the
// split (FINISH.md P5-9). Naming them turns a generic "no derivation produces
// this" into the actual diagnosis, because the fix is different in kind: these
// are not stale numbers to be recomputed here, they are numbers this repository
// can no longer speak to at all.
//
// 44 / 15 / 29 all came from
// rigrun_mobile/lib/features/security/widgets/nist_control_list.dart -- the
// baseline list, the checkControl arms that verify a subset of it, and the
// remainder with no verification logic. "44 NIST 800-53 controls" is a
// PRODUCT-WIDE claim (README badge, go-server/openapi.yaml, the desktop
// settings dialog) that was only ever evidenced by a Dart file in the mobile
// app. The split makes that dependency impossible to miss; it did not create
// it. Someone has to decide what the desktop product claims and on what
// evidence -- this gate cannot decide it and must not paper over it.
const ORPHANED_BY_MOBILE_SPLIT = new Map([
  [44, 'the mobile baseline list (_baselineNistControls) — moved to rigrun-mobile'],
  [15, 'the mobile checkControl switch arms — moved to rigrun-mobile'],
  [29, 'baseline-minus-arms, i.e. 44 - 15 — moved to rigrun-mobile'],
]);

for (const c of claimSites) {
  if (!derivedValues.has(c.n)) {
    const orphan = ORPHANED_BY_MOBILE_SPLIT.get(c.n);
    fail(`${c.file}:${c.line} publishes "${c.n} controls", which no derivation produces.
`
      + (orphan
        ? `        NOT DERIVABLE HERE ANY MORE: ${c.n} was ${orphan} (P5-9).
`
          + `        Either re-derive it in that repository and cite it as a mobile figure,
`
          + `        or restate the claim in terms this repository can evidence.
`
        : '')
      + `        Derived values: ${[...derivedValues].sort((a, b) => a - b).join(', ')}
`
      + `        ${c.text.slice(0, 180)}`);
  }
}

// P2-2408. Table-cell claims, checked the same way free-text claims are:
// membership in the derived set. Membership rather than identity because the
// cell carries no label -- an ANCHOR is what pins a figure to ITS label, and
// the FAIL message below says so, because "add an anchor" is the remedy that
// turns a membership check into an identity one.
for (const c of tableClaimSites) {
  if (!derivedValues.has(c.n)) {
    fail(`${c.file}:${c.line} publishes "${c.n}" in a table cell an adjacent cell calls a `
      + 'NIST control count, and no derivation produces it.\n'
      + '        P2-2408: a GFM table puts a pipe where the free-text scan looks for the\n'
      + '        noun, so this shape was invisible to BOTH instruments until wave 70.\n'
      + `        Derived values: ${[...derivedValues].sort((a, b) => a - b).join(', ')}\n`
      + '        If this figure is real, add an ANCHOR so it is pinned to its label rather\n'
      + '        than merely to the set; if it is a mobile figure, label the row with its\n'
      + '        `mobile_*` name, which is how the three legitimate ones are excluded.\n'
      + `        ${c.text.slice(0, 180)}`);
  }
}

// P0-2402. Family claims are checked against control_families_referenced and
// nothing else -- see the note above FAMILY_CLAIM for why membership in the
// derived SET would not be a check at all.
for (const c of familyClaimSites) {
  if (c.n !== LABELS.control_families_referenced.value) {
    fail(`${c.file}:${c.line} publishes "${c.n} control families", but non-test Go source `
      + `references ${LABELS.control_families_referenced.value}.\n`
      + '        (control_families_referenced; `--list` prints the family set.)\n'
      + `        ${c.text.slice(0, 180)}`);
  }
}

// ---------------------------------------------------------------------------
// ANCHOR CHECK. Exact published substring per derived figure, per site.
// ---------------------------------------------------------------------------

validateUnpublishedDeclarations();
let anchorsOk = 0;
{
  const byFile = new Map();
  for (const a of ANCHORS) {
    if (!byFile.has(a.file)) byFile.set(a.file, anchorText(a.file));
    if (byFile.get(a.file) === null) continue;
    const text = byFile.get(a.file);
    if (text.includes(a.must)) { anchorsOk++; continue; }
    const hits = [...text.matchAll(anchorPattern(a.must))];
    const found = hits.length === 1
      ? `\n        published now:      ${JSON.stringify(hits[0][0])}`
      : `\n        (its shape matches ${hits.length} place(s), so the site may have been `
        + 'reworded or removed)';
    fail(`${a.file} does not publish the derived figure for ${a.name}.\n`
      + `        expected substring: ${JSON.stringify(a.must)}${found}\n`
      + `        which is:           ${a.why}\n`
      + '        Run `node .github/scripts/check-nist-counts.mjs --fix` to rewrite it,\n'
      + '        or correct the derivation if the document is the one that is right.');
  }
}

// ---------------------------------------------------------------------------
// ORPHANED LABELS. This script's header states a rule:
//
//   "no document IN THIS REPOSITORY may publish a mobile-derived NIST count:
//    there is nothing here that can reproduce it"
//
// and nothing enforced it. The rule was stated in the same file as the labels
// that break it: docs/compliance/COMPLIANCE-NIST-800-53.md's label table publishes
// `mobile_runtime_verified` 11, `mobile_baseline_listed` 44,
// `mobile_baseline_with_logic` 15 and `dart_lib_referenced` 47, and
// docs/compliance/CLAIMS-EVIDENCE.md publishes all five. Every one of them was invisible
// to the claim scan for the table-cell reason above, and un-derivable here by
// construction, so no number in this repository could ever have contradicted
// them.
//
// They are not deleted: the compliance document's job includes explaining what
// the mobile labels were. They must carry the exemption marker that already
// exists for exactly this -- a scope, and the repository that derives it.
// ---------------------------------------------------------------------------

// MOBILE_LABELS / MOBILE_LABEL_RE are declared above, with the exemption audit
// that shares them.
for (const abs of scanFiles) {
  let text;
  try {
    const r = readTextBounded(abs);
    if (r.text === null) continue;
    text = r.text;
  } catch { continue; }
  if (!/mobile_|dart_lib/.test(text)) continue;
  text.split(/\r?\n/).forEach((raw, i) => {
    if (EXEMPT.test(raw)) return;
    MOBILE_LABEL_RE.lastIndex = 0;
    let m;
    while ((m = MOBILE_LABEL_RE.exec(raw)) !== null) {
      fail(`${rel(abs)}:${i + 1} publishes \`${m[1]}\` ${m[2]}, a MOBILE figure.\n`
        + '        Nothing in this repository derives it (P5-9), so no number here can\n'
        + '        ever contradict it and it cannot go stale in a way this gate sees.\n'
        + '        Either delete it, or mark the line `nist-count-exempt:` naming the\n'
        + '        scope and the repository it is derived in.\n'
        + `        ${raw.trim().slice(0, 160)}`);
    }
  });
}

for (const [why, n] of excludedCounts) say(`  not a published claim (${n} file(s)): ${why}`);
// P0-207. THE COUNT MUST EQUAL THE WORK. Every enumerated path is read, in a
// named bucket, or excluded by a NOT_PUBLISHED rule that states its reason. If
// it does not close, a path is being dropped by no rule that says so, and a
// scan that cannot say what it looked at must not report the tree clean.
{
  let accounted = scanRead;
  for (const n of scanSkips.values()) accounted += n;
  for (const n of excludedCounts.values()) accounted += n;
  if (accounted !== scanEnumerated) {
    console.error(
      `COULD NOT CHECK: the claim scan enumerated ${scanEnumerated} file(s) and accounted`
      + ` for ${accounted}. A file is being skipped by no rule that says so, so the`
      + ' "Scanned N file(s)" line below would overstate the sweep. Exit 2.'
    );
    process.exit(2);
  }
}

// Every remaining skip, with its reason, printed beside the NOT_PUBLISHED lines
// above. The old summary said "Scanned N file(s)" where N was the files this
// script had CHOSEN to open -- no denominator, and no statement anywhere of what
// an eight-extension allowlist had dropped.
const SKIP_WHY = {
  oversize: `larger than ${OVERSIZE_BYTES} bytes -- nobody publishes a control total in one`,
  unreadable: 'enumerated, then unreadable',
  'binary-bytes': 'NUL bytes: binary the extension list did not name',
  minified: 'one line over 5,000 characters -- generated or vendored',
};
for (const [name, n] of scanSkips) {
  const b = SCAN_SKIPS.find((x) => x.name === name);
  say(`  not readable prose (${n} file(s)): ${b ? b.why : SKIP_WHY[name] ?? 'NO REASON RECORDED'}`);
}
say(`
Scanned ${scanRead} file(s) of ${scanEnumerated} enumerated for published counts `
  + `(${scanPrunedDirs} director(ies) pruned unread); ${claimSites.length} claim(s) checked `
  + `against ${derivedValues.size} derived value(s), plus ${familyClaimSites.length} family `
  + `claim(s) against control_families_referenced and ${tableClaimSites.length} table-cell `
  + 'claim(s) (P2-2408).');
// The claim COUNT is printed because a pattern that matches nothing looks
// exactly like a repository with nothing to fix; the ANCHOR count is printed
// for the same reason, and because an anchor table silently emptied by a
// refactor is the same failure with a different cause.
say(`Anchored ${ANCHORS.length} published figure(s) at ${new Set(ANCHORS.map((a) => a.file)).size} `
  + `site(s); ${anchorsOk} reproduce verbatim.`);
if (UNPUBLISHED_ANCHORS.size) {
  const skipped = ANCHORS.filter((a) => UNPUBLISHED_ANCHORS.has(a.file)).length;
  say(`  ${skipped} anchor(s) at ${UNPUBLISHED_ANCHORS.size} site(s) NOT CHECKED: `
    + `${[...UNPUBLISHED_ANCHORS].join(", ")} -- gitignored, absent from every clone, `
    + "holding no published claim. NOT a pass; there was nothing to pass. Present "
    + "on this disk and they are checked (P0-2370).");
}
// EVERY EXEMPTION, AND WHAT IT SUPPRESSED. A marker is a hole in the scan that
// somebody argued for; the argument is only auditable if the size of the hole
// is on screen. `EXEMPT` is a line-wide test, so one marker can cover several
// figures -- which is fine when that is what was intended and invisible when it
// is not.
{
  const total = exemptions.reduce((a, e) => a + e.suppressed.length, 0);
  say(`${exemptions.length} nist-count-exempt marker(s) suppressed ${total} claim-shaped `
    + 'figure(s):');
  for (const e of exemptions) {
    say(`  ${e.file}:${e.line} — ${e.suppressed.length} figure(s): ${e.suppressed.join(', ')}`);
  }
}
// P3-2129. SAY WHICH TREE THIS WAS MEASURED OVER. The derivations count
// `git ls-files`; untracked first-party files are not in them, so a green run
// here is a statement about the tracked tree and nothing else.
if (untracked.length > 0) {
  const moved = wouldChangeADerivation();
  say(`NOTE: ${untracked.length} untracked, non-ignored file(s) present; every figure above is `
    + 'derived from the TRACKED tree only. '
    + (moved
      ? `Staging them WOULD move: ${moved.join('; ')}. \`--fix\` is refused until they are staged.`
      : 'None of them changes any of the six derivations, so this run measured the same '
        + 'tree these figures describe.'));
}

if (AS_JSON) {
  const out = {};
  for (const [name, l] of Object.entries(LABELS)) {
    out[name] = { value: l.value, what: l.what, where: l.where, ids: l.ids ? [...l.ids].sort() : null };
  }
  console.log(JSON.stringify({ labels: out, claims: claimSites, failures }, null, 2));
}

if (failures) {
  if (!AS_JSON) console.error(`\n${failures} NIST count problem(s).`);
  process.exit(1);
}
say('Every published NIST count reproduces from source.');
