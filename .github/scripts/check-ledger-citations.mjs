#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-CITATION GATE -- a comment that names a ledger row must name one that
// exists.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-1656, P3-1859, P0-1630, P3-1825)
// ---------------------------------------------------------------------------
// This repository's comment convention is `// FINISH.md P0-430 -- <headline>`,
// and it is load-bearing: it is how a reader of a test named
// `p0_432_a_reading_has_an_age_test.go` finds out what the test is for. At wave
// 62 there were **140 row ids cited in files a clone receives, with no row in
// the ledger -- 602 citations across 156 files** -- and 30 of them have a FILE
// NAMED AFTER THEM, so the work is real, shipped and passing under a number a
// reader cannot look up. 57 of the 140 carry their own headline in a
// `FINISH.md <id> -- ...` comment, which is what makes most of them
// reconstructible at all.
//
// WHAT THIS GATE CANNOT SEE, stated here rather than left to be discovered --
// FINISH.md P0-1724. The rule runs in ONE direction: cited => filed. The
// converse -- shipped => filed, which is the failure P0-1656 is actually about
// -- is beyond it, because work that no file ever cites leaves nothing for a
// scan to find. Measured at wave 62: of 1,092 filed rows, 633 were cited in
// code and 459 were not, so ~42% of the ledger is invisible to this and so is
// the same kind of UNFILED work. The gate recomputes and PRINTS that ceiling
// on every run (see CEILING below) so a later reader cannot mistake its green
// for coverage. It is still worth having: it closes the larger half and every
// one of the test-file cases. The other half is the dispatch denominator in
// `_private_docs/ledger/waves/<n>.json` (P0-1723); the two are complements,
// not alternatives.
//
// This is the sibling of check-dangling-refs.mjs. That gate says a message
// naming a DOCUMENT must name one that exists; this one says the same of a ROW.
// Four instances are already on the record: P3-1825 (34 rows never filed),
// P0-1630 (a lane briefed on P0-1460, an id that never existed), P3-1859
// (P0-432 cited twice inside the ledger itself), and P0-1656 (this, at scale).
// `cmd/serve/main.go:679` records the gap in its own words: *"no gate in this
// repository checks a row id cited in source"*. This is that gate.
//
// ---------------------------------------------------------------------------
// DECISION 1 -- WHAT COUNTS AS A CITATION: every occurrence, in any form
// ---------------------------------------------------------------------------
// Comments, string literals, YAML, CSS, TOML, Markdown prose, `.gitignore`,
// `.gitattributes`, and FILE NAMES. Not a comment-only rule, and the
// measurement is why: of the 140, **30 are file names**, and the four
// most-cited ids in the whole set (P0-470, P0-542, P0-541, P0-540) all have
// one. A rule that read only comments would call the loudest part of the
// defect clean.
//
// The file selection is a DENYLIST -- everything tracked is read unless it is a
// binary container or a lockfile -- and that was not a style choice either. The
// census that sized this gate used an extension ALLOWLIST and therefore never
// opened `.gitattributes` or `.gitignore`; this gate found a dangling citation
// in each on its first run. Same failure check-dangling-refs.mjs records
// against its own thirteen-extension list.
//
// The test is not "did the author mean a citation". It is "can a reader who
// meets this string look it up". They meet it in a filename exactly as they
// meet it in a comment.
//
// ---------------------------------------------------------------------------
// DECISION 2 -- WHAT COUNTS AS EXISTING: a FILED ROW, never a mention
// ---------------------------------------------------------------------------
// This is the sharpest decision in the gate and it was made from a measurement.
//
// The instrument that produced P0-1656 defined "exists" as *the id appears
// ANYWHERE in FINISH.md*, on the reasoning that the loosest reading under-counts
// ghosts rather than inventing them. That reasoning is correct about direction
// and wrong about stability. P0-1656's own row text names its four worst
// offenders -- P0-470, P0-540, P0-541, P0-542. The moment that row was filed,
// those four ids appeared in FINISH.md, and re-running the instrument returns
// **143 ghosts and 11 named test files where the row published 147 and 15**.
// Exactly four, exactly the four it named.
//
// **An instrument that is disarmed by writing down its own finding is not an
// instrument.** So `exists` here means a table row whose FIRST CELL is the id --
// `| P0-430 | ... |` -- which is the only reading under which "a reader can look
// it up" is true.
//
// ---------------------------------------------------------------------------
// DECISION 3 -- WHERE THE ID SET COMES FROM, AND WHY A FILE IS COMMITTED
// ---------------------------------------------------------------------------
// `FINISH.md` is gitignored (`.gitignore:395`). A clone of the published repo
// receives none of it. A gate that read the ledger directly would therefore
// exit 2 on every CI run forever -- and the fix for a permanently-2 gate is
// always, eventually, to delete it.
//
// So the subject of comparison is `.github/ledger-ids.txt`: one id per line,
// derived FROM the ledger, committed. When the ledger IS present -- on the
// owner's machine, where rows are written -- the gate re-derives the index and
// fails if the committed copy has drifted. When it is absent, the index stands
// alone and the gate still checks every citation.
//
// That is also the direct answer to P0-1656's stated root cause: *"the ledger is
// a derived artefact nobody derives."* Something derives from it now, on every
// run, and drift is a failure rather than a silence.
//
// ---------------------------------------------------------------------------
// DECISION 4 -- DAY ONE: A FROZEN LIST IN THIS FILE, NOT A BASELINE FILE
// ---------------------------------------------------------------------------
// 140 findings cannot be fixed in the change that adds the gate, and WAVES.md
// records what happens next: the lint baseline nearly absorbed a live error
// (wave 31), the homework baseline's recorded `1` turned out to be a
// misclassification nobody re-read (wave 59), and P3-215 is the standing note
// that a gate people learn to ignore has stopped being a gate.
//
// Every one of those failures needed two things: a baseline in a SEPARATE FILE,
// and a SCRIPT THAT REWRITES IT. This gate has neither.
//
//   * The debt is a frozen `UNFILED_AT_WAVE_62` set **in this source file**,
//     enumerated id by id with the file that proves the work shipped. It is not
//     a count, so it cannot absorb a substitution.
//   * **There is no --update, --regenerate or --accept flag, deliberately.**
//     Adding an id to the debt means editing this gate, in a diff a reviewer
//     reads. A baseline absorbs findings because a command does it silently;
//     take the command away and it cannot.
//   * A citation of an id that is neither filed nor in the frozen set is
//     **exit 1**, on day one, with no grace.
//   * Entries that have since been FILED, and entries nothing cites any more,
//     are printed as `RESOLVED` / `STALE` with the line to delete -- as a
//     NOTICE, never a failure. The i18n and README gates are red-on-progress
//     and WAVES.md names that as the reason people stop reading them.
//   * The remaining debt is printed on **every** run, clean or not. A number
//     that appears only in a report is a number nobody sees.
//
// ---------------------------------------------------------------------------
// DECISION 5 -- THE REVERSE DIRECTION IS MEASURED AND REJECTED
// ---------------------------------------------------------------------------
// "A filed row that nothing cites" was measured before it was judged: **445 of
// 1,092 rows (41%), of which 299 are `done`.** A row recording a decision, a
// refutation, a deleted feature or a doctrine lesson has nothing to cite it and
// never will. Gating it means 445 day-one findings that are all correct as they
// stand, which is the definition of a gate that trains people to skip output.
//
// It is PRINTED under `--report` and never fails. If that number ever has to
// mean something, the rule to write is narrower than this one -- a row with a
// FILE column naming a path that exists and no citation in that file -- and it
// belongs in its own gate with its own falsification.
//
// ---------------------------------------------------------------------------
// WHAT IT DOES NOT CHECK
// ---------------------------------------------------------------------------
//   - Whether the citing comment says what the row says. A citation that
//     resolves to the wrong row passes. Same limit as the sibling gate.
//   - Anything outside what a clone receives. `_private_docs/`, `FINISH.md` and
//     `WAVES.md` are gitignored, and 19 further ghost ids live only in there.
//     They are real and they are NOT this gate's subject, because this gate's
//     promise is about what a reader of the published repository can resolve.
//     They are listed in the wave-62 report instead.
//   - Phases other than the ledger's own `P<digit>-<digits>` shape.
//
// Three exit codes:
//   0  checked, every citation resolves (debt printed)
//   1  checked, a citation names a row that does not exist
//   2  COULD NOT CHECK -- git refused, the enumeration was empty, the index is
//      missing or parsed to nothing, the ledger is present but parsed to
//      nothing, or the frozen debt set was emptied while ghosts remain
//
// Usage: node .github/scripts/check-ledger-citations.mjs [--report]

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORT = process.argv.includes('--report');
const TAG = '[check:ledger-citations]';

function couldNotCheck(msg) {
  console.error(`${TAG} COULD NOT CHECK: ${msg}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// A citation. Left and right boundaries are explicit: without the left one
// `SP0-12` matches, and without the right one a five-digit id truncates to a
// four-digit one that may well exist -- a ghost silently reported as resolved.
// ---------------------------------------------------------------------------
const CITE = /(?<![0-9A-Za-z_])(P[0-9]-[0-9]{1,6})(?![0-9])/g;
// A file named for a row: p0-470-....test.tsx and p0_470_..._test.go both.
const FILE_CITE = /^(p[0-9])[-_]([0-9]{1,6})(?![0-9])/i;
// A row in the ledger. The id is the FIRST CELL. See DECISION 2.
const LEDGER_ROW = /^\s*\|\s*\*{0,2}(P[0-9]+-[0-9]+)\*{0,2}\s*\|/;

// ---------------------------------------------------------------------------
// FINISH.md P0-2860 -- THE LEDGER IS A RESERVOIR OF UNRESOLVABLE CITATIONS
// POINTED DIRECTLY AT SOURCE, AND THIS GATE CAN ONLY SEE THE SECOND HALF.
//
// `[[P0-1619]]` inside FINISH.md is a WIKI-LINK. This gate does not scan the
// ledger, so a wiki-link costs nothing there. The same words pasted into a
// `.go` comment become `P0-1619`, a CITATION this gate does scan, and the build
// goes red on an id the ledger never held.
//
// The direction is what makes it a mechanism rather than an anecdote: ledger
// prose is the single most likely source of text a lane copies into a fix
// comment -- it is where the analysis lives, it is written to be quoted, and
// every row of it is dense with `[[...]]`. So the more carefully a lane grounds
// its comment in the row it is closing, the more likely it is to trip.
//
// MEASURED at wave 69 over the live ledger: 670 distinct ids are wiki-linked
// across 1,537 occurrences, and 12 of those ids (24 occurrences) have NO FILED
// ROW. That is the reservoir, and it is not empty. Any of those 24 sentences
// turns red the moment it is quoted into source.
//
// This function is the half that is mechanical: when a citation dangles and
// the id appears in ledger prose as `[[id]]`, SAY SO. The gate has both
// strings in hand; leaving the reader to work it out is the same defect as
// [[P0-2610]], where the instrument printed the finding and nobody read it.
//
// The other half is a convention -- strip `[[...]]` when quoting a row into
// source -- and a convention cannot be gated here, so it is stated in the
// remedy text instead of pretended to.
// ---------------------------------------------------------------------------
const WIKI_LINK = /\[\[(P[0-9]-[0-9]{1,6})\]\]/g;

// ---------------------------------------------------------------------------
// FINISH.md P0-2488 -- A RED GATE IS ATTRIBUTED TO THE CHANGE THAT CAUSED IT.
//
// Wave 66 left this gate red on 8 citations of `P0-2520` from a peer lane that
// had not yet filed its row, and the only way to learn that was to run
// `git grep` against HEAD by hand. Wave 69 reproduced it exactly: three
// citations of `P0-2980`/`P0-2981`, neither at HEAD, both inside the computed
// id block of a lane that was live at the time.
//
// That is a LOOKUP, not an investigation, because the id block is computed.
// `ledger_lib.block_for(wave, slot)` maps (wave, slot) -> a 20-id range; this
// inverts it, so a dangling id in the computed band names the lane that owes
// the row.
//
// THE CONSTANTS ARE READ OUT OF `ledger_lib.py`, NEVER TRANSCRIBED HERE.
// [[P0-2104]] is the record of that scheme being mis-applied by hand on its
// first use, and WAVES.md's rule from the wave-64 close is the same one:
// "compute it, do not transcribe it beside the thing it is supposed to match."
// A second copy of BLOCK/SLOTS/WAVE0 in this file would be two lists that
// drift silently, which is the defect one level up from the one being
// diagnosed.
//
// Returns null -- NOT a guess -- whenever the allocator cannot be read (a
// clone has no `_private_docs/`) or the id is below the computed band.
// ---------------------------------------------------------------------------
const LANE_LETTERS = 'ABCDEFGH';

function readAllocator(libText) {
  if (libText == null) return null;
  const grab = (name) => {
    const m = new RegExp(`^${name}\\s*=\\s*(\\d+)`, 'm').exec(libText);
    return m ? Number(m[1]) : null;
  };
  const a = {
    base: grab('NEW_BAND_START'),
    block: grab('BLOCK'),
    slots: grab('SLOTS'),
    wave0: grab('WAVE0'),
  };
  // Any missing constant means the allocator moved and this inversion is now a
  // guess. Refuse rather than answer.
  if (Object.values(a).some((v) => v === null || v <= 0)) return null;
  return a;
}

/**
 * @returns {{wave:number, slot:number, lane:string}|null}
 */
function laneForId(id, alloc) {
  if (!alloc) return null;
  const m = /^P[0-9]-([0-9]+)$/.exec(id);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < alloc.base) return null; // hand-allocated era; nothing to invert.
  const perWave = alloc.slots * alloc.block;
  const off = n - alloc.base;
  const wave = alloc.wave0 + Math.floor(off / perWave);
  const slot = Math.floor((off % perWave) / alloc.block);
  if (slot >= LANE_LETTERS.length) return null;
  return { wave, slot, lane: `${wave}${LANE_LETTERS[slot]}` };
}

/**
 * Which ids does ledger prose wiki-link WITHOUT filing a row for them?
 *
 * Pure so it can be self-tested; `ledgerText` is null on any tree without the
 * ledger, and the answer there is "unknown", never "none" -- a clone must not
 * read this diagnosis as an all-clear.
 *
 * @param {string|null} ledgerText
 * @returns {Set<string>|null} null means COULD NOT CLASSIFY.
 */
function wikiLinkedButUnfiled(ledgerText) {
  if (ledgerText == null) return null;
  const filedRows = new Set();
  for (const line of ledgerText.split('\n')) {
    const m = LEDGER_ROW.exec(line);
    if (m) filedRows.add(m[1]);
  }
  // A ledger that parses to no rows tells us nothing about wiki-links either.
  if (filedRows.size === 0) return null;
  const out = new Set();
  WIKI_LINK.lastIndex = 0;
  let m;
  while ((m = WIKI_LINK.exec(ledgerText)) !== null) {
    if (!filedRows.has(m[1])) out.add(m[1]);
  }
  return out;
}

const BINARY_EXT =
  /\.(png|jpe?g|gif|bmp|ico|svgz|webp|pdf|zip|gz|tgz|7z|xz|bz2|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|exe|dll|so|dylib|node|wasm|class|jar|bin|pptx?|docx?|xlsx?|db|sqlite3?|pyc|keystore|jks|p12|pfx|der|icns)$/i;
const NOT_PROSE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock)$|\.b64$/i;
// A generated file's citations belong to its generator. Fixing them anywhere
// else does not survive the next regeneration.
const GENERATED = ['rigrun-desktop/packages/shared/src/generated/'];

// ---------------------------------------------------------------------------
// QUOTED AS ABSENT -- a source file that names an id in order to RECORD that
// the id does not exist. Firing on these means firing on the documentation of
// the defect, which is the `"> "` shape WAVES.md warns about: a gate that fires
// on its own fix.
//
// Keyed file + id, not file alone, so the exemption cannot quietly cover a
// second dangling citation that lands in the same file later.
// ---------------------------------------------------------------------------
const QUOTED_AS_ABSENT = new Map([
  [
    'go-server/cmd/serve/main.go::P3-1701',
    'the comment states verbatim that this row HAS NEVER EXISTED and that the ' +
      'citation was removed rather than carried. Deleting the id deletes the record.',
  ],
  [
    'go-server/cmd/serve/main.go::P0-1460',
    'cited as the precedent for the line above it -- the lane briefed on a ' +
      'fabricated id (FINISH.md P0-1630). Naming it is the point.',
  ],
]);

// This gate's own header quotes the ids it exists to discuss.
//
// The INDEX is exempt for a sharper reason, and it was caught by this gate's
// first run rather than by reading it: `.github/ledger-ids.txt` contains all
// 1,092 filed ids, one per line. Swept, it makes EVERY filed row look cited,
// so the `--report` reverse count came back `0 of 1092` against a hand
// measurement of 292. The forward direction was unaffected -- every id in the
// index is filed, so none could dangle -- which is why it would have survived
// review: a vacuous number sitting inside a gate that was otherwise correct.
const EXEMPT_FILES = new Set([
  '.github/scripts/check-ledger-citations.mjs',
  '.github/ledger-ids.txt',
]);

// ---------------------------------------------------------------------------
// FROZEN AT WAVE 62 -- 138 ids cited in files a clone receives, with no row.
// SHRUNK BY HAND AT WAVE 64 to 132: the eight below were filed (six in waves
// 62-63 and left on the census, two -- P0-462 and P0-600 -- recovered by 64C
// under their ORIGINAL ids). The set may only ever shrink; nothing writes it.
// See DECISION 4. This set may SHRINK by hand. Nothing writes it.
//
// Disposition for every entry is in the wave-62 report; the short form is:
// 111 of these are work that shipped and whose row was never written, 26 of
// them with a test file named after the id.
// ---------------------------------------------------------------------------
const UNFILED_AT_WAVE_62 = new Set([
  // ---- FOUND BY THIS GATE ON ITS FIRST RUN, NOT BY THE CENSUS THAT SIZED IT.
  // The wave-62 census walked the filesystem filtering on EXTENSION, so it read
  // neither `.gitattributes` nor `.gitignore` -- both tracked, both shipped to
  // every clone, both citing a row that does not exist. That is this gate's
  // denylist-over-allowlist design earning its keep on run one, and it is the
  // same defect check-dangling-refs.mjs records against its own thirteen-
  // extension allowlist.
  //
  // They are here rather than failing the build because they are wave-62
  // findings that the wave-62 instrument missed -- a correction to the census,
  // not an absorption of something new. Both are fully recoverable: each line
  // states its own headline.
  // ---- the census proper
  'P0-420', // 4 citations, e.g. go-server/internal/server/p0_420_no_reentrant_lock_test.go
  'P0-421', // 2 citations, e.g. go-server/internal/server/p0_421_boots_in_process_test.go
  'P0-430', // 7 citations, e.g. go-server/internal/server/agentic_handlers.go
  'P0-431', // 6 citations, e.g. .../__tests__/p0-431-the-composer-does-not-assert-vision.test.ts
  'P0-440', // 9 citations, e.g. go-server/internal/sandbox/hostexec_gate.go
  'P0-441', // 3 citations, e.g. go-server/internal/research/pdf_compiler.go
  'P0-442', // 12 citations, e.g. go-server/cmd/serve/main.go
  'P0-444', // 9 citations, e.g. go-server/internal/orchestrator/readiness.go
  'P0-445', // 3 citations, e.g. go-server/internal/llm/client.go
  'P0-446', // 8 citations, e.g. go-server/internal/cli/doctor_inference.go
  'P0-447', // 3 citations, e.g. go-server/internal/cli/doctor_inference.go
  'P0-448', // 5 citations, e.g. go-server/internal/cli/doctor_inference.go
  'P0-450', // 2 citations, e.g. go-server/internal/httputil/p0_450_a_reason_has_an_operand_test.go
  'P0-451', // 11 citations, e.g. go-server/internal/config/p0-451_the_admin_layer_carries_what_it_states_test.go
  'P0-452', // 4 citations, e.g. go-server/cmd/serve/p0-452_the_guessed_port_name_works_test.go
  'P0-453', // 3 citations, e.g. go-server/internal/config/config.go
  'P0-460', // 10 citations, e.g. go-server/internal/cli/p0_460_a_pass_examined_something_test.go
  'P0-461', // 5 citations, e.g. go-server/internal/cli/audit_cmd.go
  'P0-470', // 43 citations, e.g. go-server/internal/server/p0_470_a_refusal_is_not_a_report_test.go
  'P0-471', // 20 citations, e.g. .../stores/__tests__/p0-471-the-product-remembers-its-images.test.tsx
  'P0-500', // 10 citations, e.g. go-server/internal/security/p0_500_no_self_deadlock_test.go
  'P0-501', // 3 citations, e.g. go-server/internal/security/backup.go
  'P0-502', // 3 citations, e.g. go-server/internal/security/training.go
  'P0-503', // 5 citations, e.g. go-server/internal/security/vulnscan.go
  'P0-504', // 13 citations, e.g. go-server/internal/auth/p0_504_close_is_idempotent_test.go
  'P0-505', // 12 citations, e.g. go-server/internal/server/p0_505_shutdown_is_idempotent_test.go
  'P0-520', // 11 citations, e.g. go-server/internal/config/p0-520_the_lock_is_the_last_word_test.go
  'P0-521', // 7 citations, e.g. go-server/internal/config/config.go
  'P0-522', // 4 citations, e.g. go-server/internal/config/config.go
  'P0-523', // 1 citation, e.g. go-server/internal/config/config.go
  'P0-540', // 18 citations, e.g. .../hooks/__tests__/p0-540-code-execution-says-where-it-ran.test.tsx
  'P0-541', // 21 citations, e.g. .../lib/__tests__/p0-541-the-sandbox-block-reaches-a-screen.test.tsx
  'P0-542', // 24 citations, e.g. .../chat/__tests__/p0-542-the-refusal-operands-reach-the-renderer.test.tsx
  'P0-558', // 6 citations, e.g. .../chat/__tests__/p0-558-the-banner-names-the-right-subsystem.test.tsx
  'P0-559', // 2 citations, e.g. .../chat/__tests__/p0-558-the-banner-names-the-right-subsystem.test.tsx
  'P0-560', // 2 citations, e.g. go-server/internal/server/p0_560_every_precondition_is_a_dependency_test.go
  'P0-630', // 3 citations, e.g. .github/scripts/check-private-material.mjs
  'P0-631', // 2 citations, e.g. .github/scripts/check-private-material.mjs
  'P0-660', // 4 citations, e.g. .github/scripts/check-fresh-clone.mjs
  'P0-661', // 1 citation, e.g. .github/scripts/check-readme-counts.mjs
  'P0-691', // 2 citations, e.g. .github/workflows/cla.yml
  'P0-692', // 2 citations, e.g. .github/ISSUE_TEMPLATE/feature_request.md
  'P0-693', // 1 citation, e.g. .github/scripts/check-publication-readiness.mjs
  'P0-723', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-802', // 4 citations, e.g. .../chat/__tests__/p0-1080-one-composer-submits-to-code-mode.test.tsx
  'P0-803', // 9 citations, e.g. .../chat/__tests__/p0-1082-the-badge-cannot-outlive-the-panel.test.tsx
  'P0-804', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-805', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-807', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-808', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-809', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-810', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-811', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-812', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-813', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P0-1040', // 6 citations, e.g. go-server/internal/server/p0_1040_memory_facts_are_facts_test.go
  'P0-1041', // 3 citations, e.g. go-server/internal/server/memory_pipeline.go
  'P0-1042', // 2 citations, e.g. rigrun-desktop/apps/desktop/src/lib/api.ts
  'P0-1043', // 3 citations, e.g. rigrun-desktop/src/app/onboarding.tsx
  'P0-1044', // 6 citations, e.g. rigrun-desktop/src/app/onboarding.tsx
  'P0-1045', // 2 citations, e.g. .../features/sidebar/settings-capabilities-tab.tsx
  'P0-1046', // 1 citation, e.g. rigrun-desktop/apps/desktop/src/features/sidebar/sidebar.tsx
  'P0-1047', // 8 citations, e.g. go-server/internal/orchestrator/p0_1047_the_free_question_is_answered_first_test.go
  'P0-1121', // 2 citations, e.g. rigrun-desktop/apps/desktop/src/features/sidebar/folderStore.ts
  'P3-510', // 6 citations, e.g. go-server/internal/server/p3_510_discovery_code_test.go
  'P3-690', // 5 citations, e.g. .../chat/components/__tests__/p3-690-the-panel-owns-escape-badly.test.tsx
  'P3-691', // 10 citations, e.g. rigrun-desktop/apps/desktop/e2e/harness-required-hooks.spec.ts
  'P3-740', // 6 citations, e.g. go-server/internal/config/cascade.go
  'P3-741', // 5 citations, e.g. go-server/internal/config/cascade.go
  'P3-780', // 2 citations, e.g. go-server/internal/detect/detect.go
  'P3-922', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1000', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1001', // 3 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1002', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1003', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1004', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1005', // 5 citations, e.g. .../chat/components/__tests__/p3-1820-controls-have-accessible-names.test.tsx
  'P3-1006', // 3 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1007', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1008', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1009', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1010', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1011', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1012', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1013', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1014', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1015', // 3 citations, e.g. .../chat/components/code-mode-panel.tsx
  'P3-1016', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1017', // 3 citations, e.g. .../chat/__tests__/p0-1080-one-composer-submits-to-code-mode.test.tsx
  'P3-1018', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1019', // 7 citations, e.g. .../chat/components/imagegen-prompt-panel.tsx
  'P3-1020', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1021', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1022', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1023', // 4 citations, e.g. .../chat/__tests__/p0-1300-imagine-delivers-or-keeps-the-words.test.tsx
  'P3-1024', // 3 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1025', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1026', // 4 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1027', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1028', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1029', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1030', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1031', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1032', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1033', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1034', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1035', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1036', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1037', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1038', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1039', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1040', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1041', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1042', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1043', // 2 citations, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1044', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1045', // 1 citation, e.g. 2026-09-15 audit (removed from tree, in git history)
  'P3-1240', // 1 citation, e.g. rigrun-desktop/src/app/globals.css
  'P3-1242', // 1 citation, e.g. rigrun-desktop/apps/desktop/src/lib/api.ts
  'P3-1280', // 5 citations, e.g. .../components/__tests__/p3-1280-the-panel-spends-its-discriminant.test.tsx
  'P3-1281', // 7 citations, e.g. .../lib/__tests__/p3-1281-a-designed-refusal-is-not-toasted.test.ts
  'P3-1282', // 4 citations, e.g. go-server/internal/orchestrator/p3_1282_one_conclusion_rule_test.go
  'P3-1320', // 2 citations, e.g. go-server/openapi.yaml
  'P3-1540', // 4 citations, e.g. rigrun-desktop/electron/main/__tests__/backend-port.test.ts
  'P3-1542', // 4 citations, e.g. .../lib/__tests__/fixtures/p0-218/horizon.fixture.ts
  'P3-1543', // 1 citation, e.g. rigrun-desktop/scripts/busy-ports-gate.mjs
  'P3-1580', // 2 citations, e.g. go-server/internal/server/memory_handlers.go
  'P3-1581', // 1 citation, e.g. go-server/internal/server/server.go
  'P3-1582', // 2 citations, e.g. go-server/internal/server/server.go
  'P3-1583', // 1 citation, e.g. go-server/internal/server/server.go
  'P3-1584', // 1 citation, e.g. go-server/internal/server/server.go
]);
const UNFILED_COUNT_AT_WAVE_62 = 140;

// ---------------------------------------------------------------------------
// POSITIVE + NEGATIVE CONTROL for the P0-2860 classifier.
//
// Run it with  node .github/scripts/check-ledger-citations.mjs --self-test
// It is hermetic: it never touches git, the index, or the real ledger, which
// is why it is placed BEFORE the enumeration that needs all three.
//
// The classifier's failure mode is silent in BOTH directions -- an empty set
// means "no lifted citations" and also means "the regex stopped matching" --
// so every arm below pins one of them.
// ---------------------------------------------------------------------------
if (process.argv.includes('--self-test')) {
  const LEDGER = [
    '# Ledger',
    '',
    '| ID | Finding | Where | Acceptance | Status |',
    '|---|---|---|---|---|',
    '| P9-90030 | A finding that cites [[P9-90031]] and [[P9-90032]]. | `x.go:1` | Done. | done |',
    '| P9-90031 | A filed sibling. | `y.ts:2` | Done. | todo |',
    '',
  ].join('\n');

  let ok = true;
  const arm = (name, cond, detail) => {
    if (cond) {
      console.log(`  pass  ${name}${detail ? ` -> ${detail}` : ''}`);
    } else {
      ok = false;
      console.log(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
    }
  };

  console.log('POSITIVE CONTROL -- P0-2860 wiki-link classifier');
  console.log('-'.repeat(70));

  // POSITIVE: the defect planted. P9-90032 is wiki-linked and never filed, so
  // any source file quoting that sentence cites a row that does not exist.
  const got = wikiLinkedButUnfiled(LEDGER);
  arm(
    'a wiki-linked id with no row is FOUND',
    got !== null && got.has('P9-90032'),
    got === null ? 'null' : `{${[...got].sort().join(',')}}`
  );

  // NEGATIVE, arm 1: it is not firing on everything. P9-90031 is wiki-linked
  // AND filed; a classifier that returned every wiki-link would pass the arm
  // above while being useless.
  arm(
    'a wiki-linked id that IS filed is not reported',
    got !== null && !got.has('P9-90031'),
    got === null ? 'null' : `size=${got.size}`
  );

  // NEGATIVE, arm 2: the row's own id is not reported as its own ghost.
  arm('a filed row id is not reported', got !== null && !got.has('P9-90030'));

  // NEGATIVE, arm 3: exact size. An over-broad match shows up here and
  // nowhere else.
  arm('exactly one id is reported', got !== null && got.size === 1, `size=${got && got.size}`);

  // NEGATIVE, arm 4: a bare (non-wiki) mention must NOT be reported. The whole
  // claim of P0-2860 is about the BRACKETS -- they are what the ledger costs
  // nothing for and source costs a red build for. If a bare mention counted,
  // the diagnosis would name the wrong cause.
  const bare = wikiLinkedButUnfiled(LEDGER.replace('[[P9-90032]]', 'P9-90032'));
  arm(
    'a BARE unfiled mention is not reported (the brackets are the subject)',
    bare !== null && !bare.has('P9-90032'),
    bare === null ? 'null' : `size=${bare.size}`
  );

  // COULD-NOT-CHECK, both shapes. A clone has no ledger; a ledger whose row
  // pattern stopped matching is a defect in this gate. Neither may read as
  // "no lifted citations".
  arm('no ledger text -> null (unknown, not empty)', wikiLinkedButUnfiled(null) === null);
  arm(
    'a ledger that parses to zero rows -> null',
    wikiLinkedButUnfiled('no rows here, but [[P9-90032]] is mentioned') === null
  );

  // -------------------------------------------------- P0-2488 lane inversion
  // A synthetic allocator, so the arms state the arithmetic rather than
  // depending on today's constants.
  const A = { base: 2000, block: 20, slots: 8, wave0: 63 };
  arm('block start of wave 63 slot 0 -> 63A', laneForId('P0-2000', A)?.lane === '63A');
  arm('block END of wave 63 slot 0 -> 63A', laneForId('P0-2019', A)?.lane === '63A');
  arm('one past it -> 63B, not 63A', laneForId('P0-2020', A)?.lane === '63B');
  arm('last slot of a wave -> 63H', laneForId('P0-2159', A)?.lane === '63H');
  arm('first id of the next wave -> 64A', laneForId('P0-2160', A)?.lane === '64A');
  // The live wave-69 instance this was written for.
  arm(
    'the wave-69 red: P0-2980 -> 69B',
    laneForId('P0-2980', A)?.lane === '69B',
    laneForId('P0-2980', A)?.lane
  );
  // NEGATIVE: a hand-allocated id predates the scheme and must NOT be
  // attributed. Inventing a lane for P0-279 would be worse than silence.
  arm('a pre-band id is NOT attributed', laneForId('P0-279', A) === null);
  arm('a non-id string is NOT attributed', laneForId('P0-XX', A) === null);
  // COULD-NOT-CHECK: no allocator, and an allocator missing a constant.
  arm('no allocator -> null', laneForId('P0-2980', null) === null);
  arm(
    'an allocator missing a constant -> null (refuse, do not guess)',
    readAllocator('BLOCK = 20\nSLOTS = 8\nWAVE0 = 63\n') === null
  );
  arm('a well-formed allocator parses', readAllocator(
    'NEW_BAND_START = 2000\nBLOCK = 20\nSLOTS = 8\nWAVE0 = 63\n'
  ) !== null);

  // THE ROUND TRIP. Every arm above uses a synthetic allocator, which proves
  // the arithmetic and nothing about whether this file still agrees with the
  // real one. Read the live allocator and require the inversion to reproduce
  // the block boundaries it declares -- if ledger_lib.py changes BLOCK or
  // SLOTS, this goes red here instead of mis-attributing a red build.
  const realLibPath = join(repoRoot, '_private_docs', 'ledger', 'ledger_lib.py');
  if (existsSync(realLibPath)) {
    const real = readAllocator(readFileSync(realLibPath, 'utf8'));
    arm(
      'the LIVE allocator in ledger_lib.py parses',
      real !== null,
      real && `base=${real.base} block=${real.block} slots=${real.slots} wave0=${real.wave0}`
    );
    if (real) {
      let rt = true;
      for (let w = real.wave0; w < real.wave0 + 12; w++) {
        for (let s = 0; s < real.slots; s++) {
          const base = real.base + (w - real.wave0) * real.slots * real.block + s * real.block;
          const want = `${w}${LANE_LETTERS[s]}`;
          if (
            laneForId(`P0-${base}`, real)?.lane !== want ||
            laneForId(`P0-${base + real.block - 1}`, real)?.lane !== want
          ) {
            rt = false;
          }
        }
      }
      arm('round trip: every block boundary of 12 waves x 8 slots inverts correctly', rt);
    }
  } else {
    console.log('  n/a   live allocator not in this tree (clone) -- round trip not run');
  }

  console.log('-'.repeat(70));
  console.log(`POSITIVE CONTROL: ${ok ? 'PASS' : 'FAIL'}`);
  process.exit(ok ? 0 : 1);
}

// -------------------------------------------------------------------- inputs
let files;
try {
  // Tracked PLUS untracked-and-not-ignored: exactly what a clone of the merged
  // result contains. Same reasoning as check-dangling-refs.mjs, and here it
  // also decides the SUBJECT: the gitignored ledger and _private_docs/ are out,
  // which is correct -- this gate's promise is about what a published reader
  // can resolve.
  files = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .filter(Boolean);
} catch (err) {
  couldNotCheck(`\`git ls-files\` failed.\n  ${err.message}`);
}
if (!files || files.length === 0) {
  couldNotCheck(
    '`git ls-files` returned zero files.\n' +
      '  A scan that looked nowhere has not found the tree clean.'
  );
}

// ------------------------------------------------------------- the index
const INDEX_REL = '.github/ledger-ids.txt';
const indexPath = join(repoRoot, '.github', 'ledger-ids.txt');
const ledgerPathEarly = join(repoRoot, 'FINISH.md');

// --write-index BEFORE the index is required to exist, or the index can never
// be bootstrapped -- the gate would demand the file it exists to produce.
if (process.argv.includes('--write-index')) {
  if (!existsSync(ledgerPathEarly)) {
    couldNotCheck(
      '--write-index needs FINISH.md, and it is not present.\n' +
        '  The index can only be derived on a machine that has the ledger.'
    );
  }
  const derivedEarly = new Set();
  for (const line of readFileSync(ledgerPathEarly).toString('utf8').split('\n')) {
    const m = LEDGER_ROW.exec(line);
    if (m) derivedEarly.add(m[1]);
  }
  if (derivedEarly.size === 0) {
    couldNotCheck('FINISH.md is present but no `| P0-NNN |` row matched.');
  }
  process.stdout.write(
    [...derivedEarly]
      .sort((a, b) => {
        const [ap, an] = a.split('-');
        const [bp, bn] = b.split('-');
        return ap === bp ? Number(an) - Number(bn) : ap < bp ? -1 : 1;
      })
      .join('\n') + '\n'
  );
  console.error(`${TAG} --write-index: ${derivedEarly.size} ids on stdout.`);
  process.exit(0);
}

if (!existsSync(indexPath)) {
  couldNotCheck(
    `${INDEX_REL} does not exist.\n` +
      '  It is the committed index of filed row ids and it is this gate\'s only\n' +
      '  subject in a clone, because FINISH.md is gitignored (.gitignore:395).\n' +
      '  Regenerate it on a machine that has the ledger:\n' +
      '    node .github/scripts/check-ledger-citations.mjs --write-index'
  );
}
let filed;
try {
  filed = new Set(
    readFileSync(indexPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
  );
} catch (err) {
  couldNotCheck(`${INDEX_REL} could not be read.\n  ${err.message}`);
}
if (filed.size === 0) {
  couldNotCheck(
    `${INDEX_REL} parsed to zero ids.\n` +
      '  Every citation would read as dangling, which is a claim about the index.'
  );
}
for (const id of filed) {
  if (!/^P[0-9]+-[0-9]+$/.test(id)) {
    couldNotCheck(
      `${INDEX_REL} contains ${JSON.stringify(id)}, which is not a row id.\n` +
        '  The index is derived from the ledger; a line that is not an id means\n' +
        '  the derivation is wrong, not that the tree is dirty.'
    );
  }
}

// --------------------------------------------- the ledger, when it is present
// On the owner's machine the real ledger exists. Re-derive and compare, so the
// committed index cannot silently fall behind the artefact it is derived from.
// This is the answer to "the ledger is a derived artefact nobody derives".
const ledgerPath = join(repoRoot, 'FINISH.md');
let ledgerPresent = false;
let indexDrift = null;
// FINISH.md P0-2860. null until proven otherwise: on a clone there is no
// ledger, so the wiki-link cause is UNKNOWN rather than absent.
let wikiUnfiled = null;
if (existsSync(ledgerPath)) {
  ledgerPresent = true;
  // Read as BYTES and decode with replacement. FINISH.md carries a NUL byte
  // (offset 906788, inside the row that is ABOUT a NUL byte), and a strict text
  // read is entitled to refuse it.
  const text = readFileSync(ledgerPath).toString('utf8');
  const derived = new Set();
  for (const line of text.split('\n')) {
    const m = LEDGER_ROW.exec(line);
    if (m) derived.add(m[1]);
  }
  if (derived.size === 0) {
    couldNotCheck(
      'FINISH.md is present but no `| P0-NNN |` row matched.\n' +
        '  The ledger format changed, or the read failed. Either way this gate\n' +
        '  cannot say anything about the tree.'
    );
  }
  const missing = [...derived].filter((x) => !filed.has(x));
  const extra = [...filed].filter((x) => !derived.has(x));
  if (missing.length || extra.length) indexDrift = { missing, extra };
  wikiUnfiled = wikiLinkedButUnfiled(text);
}

// FINISH.md P0-2488. The allocator lives with the ledger, so a clone has
// neither and `alloc` is null there -- the attribution line then says it could
// not classify rather than inventing a lane.
let alloc = null;
{
  const libPath = join(repoRoot, '_private_docs', 'ledger', 'ledger_lib.py');
  if (existsSync(libPath)) {
    try {
      alloc = readAllocator(readFileSync(libPath, 'utf8'));
    } catch {
      alloc = null;
    }
  }
}

// -------------------------------------------------------------------- sweep
const dangling = [];
const debtSeen = new Set();
const citedIds = new Set();
let scanned = 0;
let skippedBinary = 0;
let skippedNotProse = 0;
let skippedGenerated = 0;
let skippedUnreadable = 0;

for (const rel of files) {
  const relPosix = rel.replace(/\\/g, '/');
  if (EXEMPT_FILES.has(relPosix)) continue;
  if (GENERATED.some((g) => relPosix.startsWith(g))) {
    skippedGenerated++;
    continue;
  }
  if (BINARY_EXT.test(relPosix)) {
    skippedBinary++;
    continue;
  }
  if (NOT_PROSE.test(relPosix)) {
    skippedNotProse++;
    continue;
  }
  let buf;
  try {
    buf = readFileSync(join(repoRoot, rel));
  } catch {
    // Deleted in the worktree but still in the index. Counted, not silent.
    skippedUnreadable++;
    continue;
  }
  if (buf.includes(0)) {
    skippedBinary++;
    continue;
  }
  scanned++;
  const text = buf.toString('utf8');

  const hits = [];
  const fm = FILE_CITE.exec(basename(relPosix));
  if (fm) {
    hits.push({
      id: `${fm[1].toUpperCase()}-${String(Number(fm[2]))}`,
      line: 0,
      what: 'file name',
    });
  }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    CITE.lastIndex = 0;
    let m;
    while ((m = CITE.exec(lines[i])) !== null) {
      hits.push({ id: m[1], line: i + 1, what: lines[i].trim().slice(0, 160) });
    }
  }

  for (const h of hits) {
    citedIds.add(h.id);
    if (filed.has(h.id)) continue;
    if (QUOTED_AS_ABSENT.has(`${relPosix}::${h.id}`)) continue;
    if (UNFILED_AT_WAVE_62.has(h.id)) {
      debtSeen.add(h.id);
      continue;
    }
    dangling.push({ file: relPosix, line: h.line, id: h.id, what: h.what });
  }
}

if (scanned === 0) {
  couldNotCheck(
    'every enumerated file was skipped; nothing was read.\n' +
      '  A sweep that opened nothing has not found the tree clean.'
  );
}

// The frozen set cannot be emptied to get a clean run. If it is gone while the
// tree still cites ids that are not filed, that is a defect in the GATE.
if (UNFILED_AT_WAVE_62.size === 0) {
  couldNotCheck(
    'the frozen UNFILED_AT_WAVE_62 set is empty.\n' +
      '  It is a worklist, not a switch. Emptying it does not resolve 138 rows.'
  );
}

// ------------------------------------------------------------------- output
const resolvedNow = [...UNFILED_AT_WAVE_62].filter((x) => filed.has(x));
const staleNow = [...UNFILED_AT_WAVE_62].filter(
  (x) => !filed.has(x) && !debtSeen.has(x)
);

console.error(
  `${TAG} scanned ${scanned} file(s); skipped ${skippedBinary} binary, ` +
    `${skippedNotProse} lockfile/blob, ${skippedGenerated} generated, ` +
    `${skippedUnreadable} unreadable. Index ${INDEX_REL}: ${filed.size} filed row(s)` +
    `${ledgerPresent ? ', re-derived from FINISH.md' : ', ledger not present (clone)'}.`
);
console.error(
  `${TAG} LEDGER DEBT: ${debtSeen.size} unfiled id(s) still cited ` +
    `(${UNFILED_COUNT_AT_WAVE_62} frozen at wave 62). ` +
    `Each one is work that shipped under a number no reader can look up.`
);

// ------------------------------------------------------- FINISH.md P0-1724
// THE CEILING, PRINTED EVERY RUN, CLEAN OR NOT.
//
// This gate is one direction only: it asks whether every id the SOURCE cites
// is filed. It cannot ask the converse -- whether every piece of shipped work
// got a row -- because work that no file ever cites leaves nothing to scan.
// P0-1724 measured that blind spot at wave 62 and named it before anyone could
// read the gate's green as coverage: 633 of 1,092 filed rows were cited in
// code and 459 were not, so ~42% of the ledger is outside what this can see,
// and the same fraction of UNFILED work is outside it too.
//
// The number is recomputed here rather than quoted, for the reason WAVES.md
// gives about the homework baseline: a figure recorded once and never re-run
// becomes a claim about a tree that has moved. It is a NOTICE and never a
// failure -- an uncited row is not a defect.
//
// The complement is the dispatch denominator (P0-1723, `waves/<n>.json`), and
// the two are not alternatives: this one closes the larger half and all the
// test-file cases, and that one covers the work this cannot see.
const uncited = [...filed].filter((id) => !citedIds.has(id));
const ceilingPct = filed.size ? Math.round((uncited.length / filed.size) * 100) : 0;
console.error(
  `${TAG} CEILING: ${filed.size - uncited.length}/${filed.size} filed row(s) are cited ` +
    `somewhere this scan reads; ${uncited.length} (${ceilingPct}%) are not. This gate is ` +
    `structurally unable to see un-filed work of that ~${ceilingPct}% kind, because such ` +
    `work is never cited anywhere. A clean run here is not a statement that every shipped ` +
    `item has a row -- that is the dispatch denominator's job (P0-1723).`
);

// ------------------------------------------------------- FINISH.md P0-2860
// THE RESERVOIR, PRINTED EVERY RUN, CLEAN OR NOT -- and a NOTICE, never a
// failure. An unfiled wiki-link inside the ledger breaks nothing; it is a
// loaded round that fires only when a lane quotes that sentence into source.
// Printing the count where the reader already is turns a future red build from
// a mystery into a lookup, which is precisely what [[P0-2610]] says an
// instrument owes its reader.
if (wikiUnfiled === null) {
  console.error(
    `${TAG} RESERVOIR: NOT MEASURED -- FINISH.md is not in this tree (it is ` +
      `gitignored, so no clone has it). Unknown, not zero.`
  );
} else {
  console.error(
    `${TAG} RESERVOIR: ${wikiUnfiled.size} id(s) are wiki-linked in FINISH.md prose ` +
      `with no filed row${
        wikiUnfiled.size ? `: ${[...wikiUnfiled].sort().join(', ')}` : ''
      }. Quoting any such sentence into source promotes its \`[[id]]\` into a ` +
      `citation this gate fails on. File the row, or strip the brackets when quoting.`
  );
}
if (resolvedNow.length) {
  console.error(
    `${TAG} RESOLVED -- now filed, delete from UNFILED_AT_WAVE_62 in this file:\n` +
      resolvedNow.map((x) => `      ${x}`).join('\n')
  );
}
if (staleNow.length) {
  console.error(
    `${TAG} STALE -- nothing cites these any more, delete from UNFILED_AT_WAVE_62:\n` +
      staleNow.map((x) => `      ${x}`).join('\n')
  );
}

if (REPORT) {
  const uncited = [...filed].filter((x) => !citedIds.has(x));
  console.error(
    `${TAG} --report: ${uncited.length} filed row(s) of ${filed.size} are cited ` +
      'nowhere in the tree. NOT a failure -- see DECISION 5. A row recording a ' +
      'decision, a refutation or a deletion has nothing to cite it.'
  );
}

if (indexDrift) {
  console.error(
    `${TAG} FAIL: ${INDEX_REL} has drifted from FINISH.md.\n` +
      (indexDrift.missing.length
        ? `  ${indexDrift.missing.length} row(s) filed but not in the index: ` +
          `${indexDrift.missing.slice(0, 12).join(', ')}` +
          `${indexDrift.missing.length > 12 ? ', ...' : ''}\n`
        : '') +
      (indexDrift.extra.length
        ? `  ${indexDrift.extra.length} id(s) in the index with no row: ` +
          `${indexDrift.extra.slice(0, 12).join(', ')}` +
          `${indexDrift.extra.length > 12 ? ', ...' : ''}\n`
        : '') +
      '  Regenerate:\n' +
      '    node .github/scripts/check-ledger-citations.mjs --write-index > .github/ledger-ids.txt'
  );
}

if (dangling.length === 0 && !indexDrift) {
  console.log(
    `${TAG} OK -- every ledger id cited in ${scanned} file(s) resolves to a ` +
      `filed row, or is on the wave-62 debt list.`
  );
  process.exit(0);
}

let liftedCount = 0;
for (const d of dangling) {
  // FINISH.md P0-2860: name the cause ON THE FAILING LINE, not in a limits
  // block further down. The gate holds both strings; making the reader join
  // them is how [[P0-2610]] happened.
  let lifted = '';
  if (wikiUnfiled && wikiUnfiled.has(d.id)) {
    liftedCount++;
    lifted =
      `\n      LIKELY LIFTED OUT OF A LEDGER ROW (P0-2860): FINISH.md wiki-links ` +
      `\`[[${d.id}]]\` in prose and files no row for it. A wiki-link costs nothing ` +
      `inside the ledger; the same sentence pasted into source becomes a CITATION ` +
      `this gate scans. Remedy: file the row, or strip the \`[[...]]\` when quoting ` +
      `ledger prose into a comment.`;
  } else if (wikiUnfiled === null) {
    lifted =
      '\n      (cause not classified: FINISH.md is not in this tree, so the ' +
      'P0-2860 wiki-link check could not run. Unknown, not absent.)';
  }
  // FINISH.md P0-2488: if the id sits in the computed band, name the lane that
  // owes the row instead of leaving the next reader to `git grep HEAD`.
  const owner = laneForId(d.id, alloc);
  if (owner) {
    lifted +=
      `\n      ALLOCATED TO LANE ${owner.lane} (wave ${owner.wave}, slot ${owner.slot}) by ` +
      `ledger_lib.block_for -- inverted from the allocator, not transcribed. If that ` +
      `wave is live, this red is that lane's unfiled row and NOT a defect in your ` +
      `change; confirm with \`git grep ${d.id} HEAD\` (no hit = uncommitted peer work).`;
  } else if (alloc === null) {
    lifted +=
      '\n      (lane not classified: _private_docs/ledger/ledger_lib.py is not in ' +
      'this tree, so the id block could not be inverted.)';
  }
  console.error(
    `${TAG} FAIL: ${d.file}${d.line ? `:${d.line}` : ''} cites ${d.id}, and ` +
      `no \`| ${d.id} |\` row exists.\n` +
      `      ${d.line === 0 ? '(file name)' : d.what}${lifted}`
  );
}
if (dangling.length) {
  console.error(
    `\n${TAG} ${dangling.length} dangling citation(s) of ` +
      `${new Set(dangling.map((d) => d.id)).size} id(s)` +
      (wikiUnfiled ? `, ${liftedCount} of them lifted out of ledger prose` : '') +
      `.\n` +
      '  Either the row exists and this id is wrong, or the work shipped and the\n' +
      '  row was never written. Write the row -- do not add the id to\n' +
      '  UNFILED_AT_WAVE_62, which is a wave-62 census and not an allowlist.'
  );
}
process.exit(1);
