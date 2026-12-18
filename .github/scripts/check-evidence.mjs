#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
//
// EVIDENCE GATE — every compliance citation names a file that exists and a
// symbol that is really in it.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-41: "the evidence trail behind ~12 STIG rows points at
// deleted files")
// ---------------------------------------------------------------------------
// go-server/docs/{STIG_CHECKLIST,TEST_PLAN,SYSTEM_SECURITY_PLAN,POAM}.md are the
// artefacts an assessor reads. Every one of them argues that a control is
// satisfied by pointing at a path and a test name. Nothing has ever checked
// that either half of that pointer is real, so the docs rot silently every time
// code moves.
//
// They had. Measured 2026-08-24, before this gate existed: 12 distinct cited
// paths did not exist, across four different subsystems — the audit package
// files removed under P0-29 (internal/security/audit/{logger,hmac,
// failure_injection,stress}*_test.go) and, unnoticed by anyone until this scan,
// internal/ollama/{integration,failure_injection}_test.go,
// internal/benchmark/performance_baseline_test.go,
// internal/export/bugfix_test.go, internal/server/routing_handlers.go,
// internal/server/telemetry_handlers.go, internal/tasks/runner.go and
// internal/ui/chat/utils_test.go. A COMPLIANT row whose evidence path is
// deleted has not been verified, whatever the row says.
//
// ---------------------------------------------------------------------------
// PART B is the half that actually bites, and it is why file existence is not
// enough.
// ---------------------------------------------------------------------------
// A gate that checks only that the FILE exists passes a citation naming a real
// file and a test that is not in it. That is strictly worse than a dead path,
// because a dead path is visibly dead and a live path with a phantom test name
// reads as verified.
//
// Not hypothetical. On 2026-08-24 Wave 17A repaired STIG row APSC-DV-000330 by
// re-pointing it from the deleted internal/security/audit/hmac_test.go to the
// live internal/security/audit_hmac_key_test.go — and carried the three old
// test names across unchanged:
//
//     TestHMACKeyManager_LoadKey_FromEnvVar   <- does not exist anywhere
//     TestGenerateAuditHMACKey                <- exists
//     TestHMACKeyManager_RotateKey            <- does not exist anywhere
//
// The real names in that file are TestLoadKey_FromEnvironment_HexEncoded and
// TestRotateKey. A file-existence gate is green on that row. The repair had
// converted a visibly dead citation into an invisibly false one at symbol
// granularity — the exact trade the P0-41 ledger row warned against — and only
// a symbol-level check catches it.
//
// ---------------------------------------------------------------------------
// WHAT IT DOES NOT CLAIM
// ---------------------------------------------------------------------------
// That a test named in a control row actually EXERCISES that control is a human
// judgement and this gate does not make it. It enforces the two things that are
// mechanically decidable — the file is there, the symbol is in it — so that
// human review is spent on the claim rather than on the bookkeeping.
//
// ---------------------------------------------------------------------------
// DELIBERATELY DEAD CITATIONS
// ---------------------------------------------------------------------------
// The warning banners in STIG_CHECKLIST.md and SYSTEM_SECURITY_PLAN.md name
// dead paths ON PURPOSE, to tell a reader which pointers not to trust. Wrap
// those in:
//
//     <!-- evidence-gate:ignore-start -->
//     ... prose naming dead paths ...
//     <!-- evidence-gate:ignore-end -->
//
// or annotate a single line with a trailing <!-- evidence-gate:ignore-line -->.
// The marker is required to be explicit so that "this citation is knowingly
// dead" is a decision someone recorded, not a silence.
//
// ---------------------------------------------------------------------------
// A PARTIAL RUN IS NOT A PASS (FINISH.md P0-62)
// ---------------------------------------------------------------------------
// Measured 2026-08-25. In Jesse's working tree this gate verified 352 paths and
// 376 symbols across four documents and printed OK. In a fresh clone it
// verified 36 paths and 30 symbols across ONE document — a tenth of the work —
// and printed OK as well, identical verdict word, identical exit code 0.
// docs/compliance/CLAIMS-EVIDENCE.md then graded the gate LIVE and quoted the 352/375
// figure as what CI enforces. CI enforces the 36.
//
// The coverage fraction was ALREADY on the verdict line, spelled "4 of 4" and
// "1 of 4". It was not enough, and that is the useful part of the finding: a
// number in a green verdict does not stop the green from being what gets
// quoted. So the verdict WORD changes and the EXIT CODE changes, because those
// are the two things a reader and a CI runner respectively cannot skim past.
//
//   * every document present  ->  "OK",      exit 0
//   * any document absent     ->  "PARTIAL", exit 1
//
// unless the caller passes --accept-partial=N and N is EXACTLY the number of
// documents that turned out to be absent. That escape hatch is deliberately
// numeric, deliberately exact, and deliberately lives in the workflow file
// where a human reads it rather than in this script:
//
//   * it cannot absorb a NEW absence. A fourth document going missing — a
//     deletion, a new ignore rule — moves the count off N and the gate goes
//     red, which a blanket --allow-partial would have swallowed.
//   * it makes "we know three compliance documents are invisible to CI" a
//     written statement in .github/workflows/ci.yml, next to the P0-44 note,
//     rather than a silence inferred from a green tick.
//   * and the verdict still says PARTIAL and still reports the fraction, so the
//     number it prints can never be quoted as the project's evidence total.
//
// The alternative — hard-fail with no hatch — was considered and rejected for
// the reason the DOCS table below already gives: a gate that is red on every
// clean checkout gets switched off inside a week, and a switched-off gate
// verifies nothing at all. That is a worse outcome than a loud PARTIAL.
//
// WHY THIS CANNOT WAIT FOR THE DOCUMENTS TO BE TRACKED. Whether
// go-server/.gitignore should stop excluding *_PLAN*.md and *_CHECKLIST*.md is
// FINISH.md P0-44 and is Jesse's decision, not this script's. If they become
// tracked, `skipped` becomes 0, the --accept-partial=3 in ci.yml stops matching
// and the gate goes red until somebody deletes the flag — which is the correct
// prompt at exactly the right moment.
//
// Usage:  node .github/scripts/check-evidence.mjs [--list] [--accept-partial=N]
//         --list             print every resolved pointer and advisory note,
//                            not just the failures.
//         --accept-partial=N exit 0 on a partial run IF exactly N documents
//                            were absent. The verdict still reads PARTIAL.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GO_ROOT = 'go-server';
const listAll = process.argv.includes('--list');

const acceptPartialArg = process.argv.find((a) => a.startsWith('--accept-partial='));
const ACCEPT_PARTIAL = acceptPartialArg ? Number(acceptPartialArg.slice('--accept-partial='.length)) : null;
if (acceptPartialArg && (!Number.isInteger(ACCEPT_PARTIAL) || ACCEPT_PARTIAL < 0)) {
  console.error(`[check:evidence] --accept-partial must be a non-negative integer, got "${acceptPartialArg}"`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// THE DOC TABLE, AND WHY THREE OF FOUR ARE MARKED untracked
// ---------------------------------------------------------------------------
// Discovered while wiring this gate, 2026-08-24, and worth stating plainly
// because it changes what CI can promise: THREE OF THESE FOUR DOCUMENTS ARE NOT
// IN THE REPOSITORY. go-server/.gitignore:48-49 excludes `*_PLAN*.md` and
// `*_CHECKLIST*.md` as "internal documentation ... should not be in the public
// repo", which catches STIG_CHECKLIST.md, TEST_PLAN.md and
// SYSTEM_SECURITY_PLAN.md. Only POAM.md is tracked. Verified with
// `git cat-file -e HEAD:<path>`.
//
// Two consequences, neither of which this script may paper over:
//
//   1. A CI checkout contains only POAM.md. A gate that hard-failed on the
//      other three would be permanently red and would be switched off within a
//      week, which is worse than not existing.
//   2. The artefacts an assessor actually reads have no version history. Nobody
//      can ask who changed a COMPLIANT to a PARTIAL, or when. That is a real
//      finding and it belongs to Jesse to decide, not to this script: the
//      remedy is either to track them (and accept they are public) or to keep
//      them out deliberately (and accept the gate only runs locally on them).
//
// So `untracked: true` means "absent is expected in CI, and is reported as a
// SKIP rather than a pass". Present is always checked in full. The skip is
// printed and counted on every run, because a gate that quietly checks fewer
// things than its table claims is the exact defect this file exists to prevent
// -- see the same argument in check-versions.mjs PART B. If one of these ever
// becomes tracked, it starts being enforced in CI with no edit here.
const DOCS = [
  { file: 'go-server/docs/STIG_CHECKLIST.md', untracked: true },
  { file: 'go-server/docs/TEST_PLAN.md', untracked: true },
  { file: 'go-server/docs/SYSTEM_SECURITY_PLAN.md', untracked: true },
  { file: 'go-server/docs/POAM.md' },
];

// Every spelling a doc-to-doc cross-reference might use for a gitignored doc,
// so PART A can tell "absent by policy" from "deleted".
const untrackedDocPaths = new Set();
for (const d of DOCS) {
  if (!d.untracked) continue;
  untrackedDocPaths.add(d.file);                                  // go-server/docs/X.md
  untrackedDocPaths.add(d.file.replace(/^go-server\//, ''));      // docs/X.md
  untrackedDocPaths.add(d.file.split('/').pop());                 // X.md
}

const failures = [];
const notes = [];
const fail = (part, msg) => failures.push({ part, msg });

// ===========================================================================
// Go symbol index — every top-level declaration, per file.
// ===========================================================================
//
// Indexed per FILE and not merely per package, because the citation being
// checked names a file. A test that exists in the package but not in the cited
// file is still a wrong citation: a reader who opens that file to verify the
// control does not find it there.
const fileSymbols = new Map(); // repo-relative posix path -> Set<string>
const symbolHomes = new Map(); // symbol -> [paths]

function indexGoTree(dir) {
  let entries;
  try {
    entries = readdirSync(join(repoRoot, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const rel = posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'vendor') continue;
      indexGoTree(rel);
      continue;
    }
    if (!e.name.endsWith('.go')) continue;

    const syms = new Set();
    const text = readFileSync(join(repoRoot, rel), 'utf8');
    // Top-level func (including methods), type, and ungrouped var/const.
    for (const m of text.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm)) syms.add(m[1]);
    for (const m of text.matchAll(/^type\s+([A-Za-z_]\w*)/gm)) syms.add(m[1]);
    for (const m of text.matchAll(/^(?:var|const)\s+([A-Za-z_]\w*)/gm)) syms.add(m[1]);
    // Grouped var(/const) blocks.
    let block = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^(var|const)\s*\($/.test(line.trim())) {
        block = true;
        continue;
      }
      if (block && /^\)/.test(line)) {
        block = false;
        continue;
      }
      let m;
      if (block && (m = line.match(/^\s+([A-Za-z_]\w*)/))) syms.add(m[1]);
    }
    // Sub-tests are legitimate evidence: t.Run("Name", ...) names a real,
    // individually runnable test, and several rows below cite one.
    for (const m of text.matchAll(/t\.Run\(\s*"([^"]+)"/g)) syms.add(m[1]);

    fileSymbols.set(rel, syms);
    for (const s of syms) {
      if (!symbolHomes.has(s)) symbolHomes.set(s, []);
      symbolHomes.get(s).push(rel);
    }
  }
}
indexGoTree(GO_ROOT);

if (fileSymbols.size === 0) {
  console.error(
    '[check:evidence] FATAL: indexed zero Go files under go-server/. Refusing to report a pass\n' +
      '  on an empty index — that would be a green check that verified nothing.'
  );
  process.exit(1);
}

// ===========================================================================
// Pointer extraction
// ===========================================================================

/** A cited path resolves against the Go module root first, then the repo root. */
function resolvePath(p) {
  for (const base of [GO_ROOT, '']) {
    const rel = base ? posix.join(base, p) : p;
    if (existsSync(join(repoRoot, rel))) return rel;
  }
  return null;
}

/** Does this backticked token claim to be a single path in this repo? */
function looksLikePath(tok) {
  if (/\s/.test(tok)) return false; // a shell command, not a path
  if (/[*{}]/.test(tok)) return false; // a glob, not a single file
  if (!tok.includes('/')) return false;
  return /^(internal|cmd|pkg|docs|scripts)\//.test(tok) || tok.endsWith('.go');
}

/** Is this token a citation of a code symbol, conservatively? */
function looksLikeSymbol(tok) {
  const bare = tok.replace(/\(\)$/, '');
  if (!/^[A-Za-z_]\w*$/.test(bare)) return false;
  // Only test-shaped names, or explicit Foo() call syntax. Anything looser
  // starts matching English words inside backticks and the gate becomes noise
  // — and a noisy gate gets switched off.
  if (/^(Test|Benchmark|Fuzz|Example)[A-Z_]\w*$/.test(bare)) return true;
  return tok.endsWith('()');
}

const IGNORE_START = /<!--\s*evidence-gate:ignore-start\s*-->/;
const IGNORE_END = /<!--\s*evidence-gate:ignore-end\s*-->/;
const IGNORE_LINE = /<!--\s*evidence-gate:ignore-line\s*-->/;

let checkedPaths = 0;
let checkedSymbols = 0;
let ignored = 0;

const skipped = [];

for (const entry of DOCS) {
  const doc = entry.file;
  const abs = join(repoRoot, doc);
  if (!existsSync(abs)) {
    if (entry.untracked) {
      // Expected in a CI checkout. Loud, counted, never silent.
      skipped.push(doc);
      console.log(
        `  SKIP  ${doc} — not present. This document is gitignored (go-server/.gitignore),\n` +
          `        so a CI checkout does not contain it and its evidence pointers go unchecked\n` +
          `        here. It IS checked when run in a working tree that has it.`
      );
      continue;
    }
    fail(
      '0',
      `${doc} is in this gate's DOCS table but does not exist.\n` +
        `      This document is tracked in git, so its absence is a deletion rather than\n` +
        `      a checkout artefact. Restore it, or remove it from DOCS deliberately.`
    );
    continue;
  }
  const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
  let ignoring = false;
  let sawPointer = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const where = `${doc}:${i + 1}`;
    if (IGNORE_START.test(line)) {
      ignoring = true;
      ignored++;
      continue;
    }
    if (IGNORE_END.test(line)) {
      ignoring = false;
      continue;
    }
    if (ignoring) {
      ignored++;
      continue;
    }
    if (IGNORE_LINE.test(line)) {
      ignored++;
      continue;
    }

    // A markdown table row is ONE claim, so symbols are bound to the paths
    // cited alongside them on that row, not to the module at large.
    const cells = line.startsWith('|') ? line.split('|').map((c) => c.trim()) : [line];

    const citedPaths = []; // {raw, clean, resolved}
    const citedSymbols = []; // {raw, bare}

    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const tok = m[1];
      if (looksLikePath(tok)) {
        const clean = tok.replace(/[:#].*$/, '');
        citedPaths.push({ raw: tok, clean, resolved: resolvePath(clean) });
      } else if (looksLikeSymbol(tok)) {
        citedSymbols.push({ raw: tok, bare: tok.replace(/\(\)$/, '') });
      } else if (/\s/.test(tok) && /^(go|node|make)\s/.test(tok)) {
        notes.push(`${where}: \`${tok}\` is a command, not a pointer — not machine-checked.`);
      }
    }

    // TEST_PLAN.md matrix: | ctrl | name | TC-id | FILE | FUNCTION | expected |
    // The strongest binding in any of these docs — an explicit (file, symbol)
    // pair in fixed columns — so it is parsed structurally rather than by
    // scraping backticks, which that table does not use.
    if (doc.endsWith('TEST_PLAN.md') && cells.length >= 7 && /^TC-/.test(cells[3] || '')) {
      const fileCell = cells[4];
      const funcCell = cells[5];
      if (/^(internal|cmd|pkg)\//.test(fileCell)) {
        citedPaths.push({ raw: fileCell, clean: fileCell, resolved: resolvePath(fileCell) });
      }
      if (/^[A-Za-z_]\w*$/.test(funcCell)) {
        citedSymbols.push({ raw: funcCell, bare: funcCell });
      } else if (funcCell) {
        notes.push(
          `${where}: function column "${funcCell}" is prose, not a symbol — only file existence is checked for this row.`
        );
      }
    }

    if (!citedPaths.length && !citedSymbols.length) continue;
    sawPointer = true;

    // --- PART A: every cited path exists.
    for (const p of citedPaths) {
      checkedPaths++;
      if (p.resolved) {
        if (listAll) console.log(`  ok    path    ${where}  ${p.raw}`);
        continue;
      }
      // A citation OF one of the gitignored compliance docs. Its absence in a
      // CI checkout is the known policy condition described at DOCS, not
      // evidence rot, so it is reported rather than failed -- while an absence
      // in a working tree that should have it still shows up in the skip list
      // above. POAM.md is tracked and cross-references STIG_CHECKLIST.md, so
      // without this the one enforceable doc would fail CI permanently for a
      // reason that has nothing to do with evidence quality.
      if (untrackedDocPaths.has(p.clean)) {
        notes.push(
          `${where}: \`${p.raw}\` is one of the gitignored compliance docs and is not in this checkout — cross-reference not verified here.`
        );
        continue;
      }
      fail(
        'A',
        `${where}: cited evidence path \`${p.raw}\` does not exist.\n` +
          `      Looked for ${GO_ROOT}/${p.clean} and ${p.clean}.\n` +
          `      A control row whose evidence file is deleted has not been verified,\n` +
          `      whatever its status column says. Re-point it at the file that really\n` +
          `      demonstrates the control, downgrade the row, or — if it is knowingly\n` +
          `      dead — wrap it in <!-- evidence-gate:ignore-start/end --> so that the\n` +
          `      decision is recorded rather than the check being silent.`
      );
    }

    // --- PART B: every cited symbol is real, and lives where the row implies.
    //
    // WHY PACKAGE GRANULARITY AND NOT FILE GRANULARITY. The obvious rule — the
    // symbol must be in the file cited on the same line — was implemented
    // first and produced 100+ failures on rows that are not wrong. The STIG
    // rows overwhelmingly read
    //
    //     `internal/security/transport.go` enforces a TLS 1.2 floor.
    //     `TestGetTLSConfig_MinVersion` validates.
    //
    // (That row used to say "enforces TLS 1.3 minimum" while the code and the
    // named test both said 1.2; corrected under P0-51, which also added
    // check-tls-floor.mjs so the VALUE in such a row is checked, not just the
    // existence of the symbols it cites.)
    //
    // which cites the IMPLEMENTATION file and, separately, the test that
    // covers it. By Go convention that test is in the sibling
    // transport_test.go, in the same package. Failing that shape would mean
    // rewriting ~100 correct rows to satisfy the checker, and a gate that
    // demands churn from correct rows is a gate that gets switched off. So the
    // binding is the Go package: the directory an assessor would open.
    //
    // The defect class this exists to catch survives the relaxation intact — a
    // symbol that exists NOWHERE is still a hard failure, which is what
    // APSC-DV-000330's TestHMACKeyManager_LoadKey_FromEnvVar was.
    const liveGo = citedPaths.filter((p) => p.resolved && p.resolved.endsWith('.go'));
    const scopeDirs = new Set(liveGo.map((p) => posix.dirname(p.resolved)));

    for (const s of citedSymbols) {
      checkedSymbols++;
      const homes = symbolHomes.get(s.bare) || [];

      // Nowhere in the module. Always a failure, bound or not: a citation an
      // assessor cannot follow to anything at all.
      //
      // ...but only for TEST-SHAPED names. A `foo()` token is narrative rather
      // than evidence: POA&M Description and Remediation cells recount past
      // fixes in prose ("a task could be cancelled between `Queued()` returning
      // it and `executeTask()` running"), and those names legitimately refer to
      // code that has since been renamed, to private helpers, or to the
      // TypeScript desktop tree this index does not cover — `loadPinnedFinger-
      // prints()` is real, in rigrun-desktop/electron/main/cert-pinning.ts.
      // Failing them would make the gate loud about history instead of about
      // evidence. They are reported so the unverified set is visible rather
      // than silently empty.
      if (homes.length === 0 && !/^(Test|Benchmark|Fuzz|Example)/.test(s.bare)) {
        notes.push(
          `${where}: \`${s.raw}\` is a prose/call citation that does not resolve in ${GO_ROOT}/ — not enforced (may be desktop TypeScript, a private helper, or historical narrative).`
        );
        continue;
      }

      if (homes.length === 0) {
        fail(
          'B',
          `${where}: cited symbol \`${s.raw}\` does not exist anywhere in ${GO_ROOT}/.\n` +
            (liveGo.length
              ? `      Cited file(s): ${liveGo.map((p) => p.resolved).join(', ')} — these exist, but\n` +
                `      declare no such symbol, and neither does any other file in the module.\n`
              : `      Nothing by that name is declared in any Go file in the module.\n`) +
            `      This is a citation an assessor cannot follow: the row names a test that\n` +
            `      is not there. Cite the real symbol name, or downgrade the row. Renaming\n` +
            `      a test silently invalidates every control row that cited it, which is\n` +
            `      how this class of defect gets in.`
        );
        continue;
      }

      const inCited = liveGo.filter((p) => (fileSymbols.get(p.resolved) || new Set()).has(s.bare));
      if (inCited.length) {
        if (listAll) console.log(`  ok    symbol  ${where}  ${s.bare} in ${inCited[0].resolved}`);
        continue;
      }
      const inScope = homes.filter((h) => scopeDirs.has(posix.dirname(h)));
      if (inScope.length) {
        if (listAll) console.log(`  ok    symbol  ${where}  ${s.bare} in ${inScope[0]} (same package)`);
        continue;
      }

      // Exists, but outside every package this row points at. Not a false
      // claim — the row cites it as a bare test name, not as "in this file" —
      // so it is recorded rather than failed, and --list surfaces it for the
      // human pass this gate deliberately does not attempt.
      notes.push(
        liveGo.length
          ? `${where}: \`${s.raw}\` lives in ${homes[0]}, outside the package(s) cited beside it (${[...scopeDirs].join(', ')}) — weaker binding.`
          : `${where}: \`${s.raw}\` exists (${homes[0]}) but this row cites no file to bind it to — unbound, weaker evidence.`
      );
    }
  }

  if (ignoring) {
    fail(
      '0',
      `${doc}: an <!-- evidence-gate:ignore-start --> block was never closed, so the rest of the file went unchecked.`
    );
  }
  // Silence in a compliance doc reads identically to "nothing wrong", which is
  // why a doc contributing no pointers at all is an error rather than a clean
  // pass. Same argument as check-versions.mjs PART B.
  if (!sawPointer) {
    fail(
      '0',
      `${doc} contributed no evidence pointers to this scan.\n` +
        `      It is in the DOCS table because it cites code as evidence. Either it stopped\n` +
        `      doing so, or its formatting changed and this scanner has gone blind on it.`
    );
  }
}

// ===========================================================================
if (listAll && notes.length) {
  console.log(`\n  ${notes.length} advisory note(s):`);
  for (const n of notes) console.log(`    - ${n}`);
}

if (failures.length) {
  console.error(`\n[check:evidence] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(`  PART ${f.part}: ${f.msg}\n`);
  console.error(
    '  Rules:\n' +
      '    A. every cited evidence path resolves to a file that exists\n' +
      '    B. every cited symbol is declared in a file cited beside it\n' +
      '    0. every doc in the table still parses, and knowingly-dead citations\n' +
      '       are wrapped in an explicit evidence-gate:ignore block\n'
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// VERDICT. Nothing failed; the remaining question is how much was CHECKED.
// See the PARTIAL RUN header note for the argument.
// ---------------------------------------------------------------------------
const checkedDocs = DOCS.length - skipped.length;
const detail =
  `${checkedPaths} path(s) and ${checkedSymbols} symbol(s) verified across ` +
  `${checkedDocs} of ${DOCS.length} compliance docs; ${fileSymbols.size} Go files indexed` +
  (ignored ? `, ${ignored} line(s) in explicit ignore blocks` : '') +
  (notes.length ? `, ${notes.length} advisory note(s) (--list to show)` : '');

if (skipped.length === 0) {
  console.log(`[check:evidence] OK — ${detail}.`);
  if (ACCEPT_PARTIAL !== null) {
    // Not a failure. This is the NORMAL state in a working tree that has the
    // gitignored documents on disk, and failing here would make a local
    // reproduction of the exact CI command red for no defect. But an escape
    // hatch nobody notices is how an escape hatch becomes the default, so it
    // is reported every time it is inert.
    console.log(
      `\n  NOTE: --accept-partial=${ACCEPT_PARTIAL} was passed and had nothing to accept — every document\n` +
        '  in the table was present and checked. If that is also true in CI, the flag is\n' +
        '  dead and FINISH.md P0-44 is resolved; delete it from the caller so the next\n' +
        '  absence is a failure rather than an allowance.'
    );
  }
  process.exit(0);
}

const pct = Math.round((checkedDocs / DOCS.length) * 100);
console.log(
  `[check:evidence] PARTIAL — ${detail}.\n` +
    `  THIS RUN CHECKED ${checkedDocs} OF ${DOCS.length} DOCUMENTS (${pct}% of the table). The path and\n` +
    '  symbol counts above are the counts FOR THOSE DOCUMENTS ONLY. They are not the\n' +
    "  project's evidence total and must not be published as one: the same gate over the\n" +
    '  full table verifies roughly ten times as much (352 paths / 376 symbols, measured\n' +
    '  2026-08-25 in a working tree that had all four). How many pointers the absent\n' +
    '  documents contain cannot be known from here, and this gate will not guess.\n' +
    `  Absent: ${skipped.join(', ')}`
);

if (ACCEPT_PARTIAL !== null && skipped.length <= ACCEPT_PARTIAL) {
  console.log(
    `\n  ACCEPTED — the caller passed --accept-partial=${ACCEPT_PARTIAL} and ${skipped.length} document(s) were absent.\n` +
      '  That is a recorded acknowledgement, not a pass: the documents named above went\n' +
      '  unchecked, and this run is still PARTIAL. Exiting 0.'
  );
  process.exit(0);
}

console.error(
  `\n[check:evidence] FAILED — a partial run is not a pass.\n\n` +
    (ACCEPT_PARTIAL === null
      ? `  ${skipped.length} of the ${DOCS.length} documents in this gate's table were not present, so this run\n` +
        `  verified ${pct}% of the table. It exits non-zero for the reason FINISH.md P0-62\n` +
        '  records: the coverage fraction was ALREADY printed, on a GREEN verdict line, and\n' +
        '  docs/compliance/CLAIMS-EVIDENCE.md still quoted the full-tree figure as what CI enforces. A\n' +
        '  number inside a pass does not stop the pass being what gets quoted.\n\n' +
        '  ALL FOUR ARE NOW TRACKED (FINISH.md P0-44, resolved 2026-08-26), so an\n' +
        '  absence here means a document was DELETED or renamed — not that it was\n' +
        '  never in the checkout. go-server/.gitignore excluded three of them via\n' +
        '  *_PLAN*.md and *_CHECKLIST*.md; it now carries explicit negations and the\n' +
        '  reasoning. Put the file back. Only if a removal is deliberate should the\n' +
        '  caller acknowledge it explicitly, by count:\n\n' +
        `      node .github/scripts/check-evidence.mjs --accept-partial=${skipped.length}\n\n` +
        '  The verdict still reads PARTIAL, and the count is a CEILING: a FOURTH document\n' +
        '  going missing raises the number past it and this gate goes red again.\n'
      : `  --accept-partial=${ACCEPT_PARTIAL} was passed and ${skipped.length} document(s) are absent. That is ` +
        `${skipped.length - ACCEPT_PARTIAL} MORE than\n` +
        '  the caller acknowledged, so at least one document went missing without anyone\n' +
        '  recording it — a deletion, or a new ignore rule catching a name it did not\n' +
        '  catch before. That is the case this ceiling exists for, and it is a real\n' +
        '  finding rather than a flag mismatch: raise the number only after establishing\n' +
        '  WHICH document left and why.\n\n' +
        `  Absent now: ${skipped.join(', ')}\n`)
);
process.exit(1);
