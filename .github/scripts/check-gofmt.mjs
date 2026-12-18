#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// check-gofmt.mjs -- FINISH.md P3-2085.
//
// "Nothing in this repository runs `gofmt -l` over the Go tree, so a formatting
// drift is only ever found by whoever happens to run it." This is that gate,
// and building it required answering a question the row left open: what does
// `gofmt -l` actually SAY about this tree?
//
// MEASURED, 2026-09-22, over the ~1,295 tracked .go files (the exact totals
// move as the tree does; the gate prints its own every run):
//
//     gofmt -l ./...                            934 files
//     gofmt -l, line endings normalised first     27 files
//
// So a naive gate would have been ~907 files of NOISE. This working tree is
// CRLF -- git warns "CRLF will be replaced by LF the next time Git touches it"
// on every diff -- while `gofmt` emits LF unconditionally, so it reports every
// file in the repository as unformatted and buries the twenty-seven that have
// a real defect. `internal/sandbox/manager.go` was one of those twenty-seven:
// a missing blank line before `randRead`'s doc comment, sitting at HEAD, named
// by P3-2085 and invisible among 935 line-ending complaints.
//
// WHAT THIS GATE MEASURES, STATED SO IT CANNOT BE MISREAD AS MORE
// ---------------------------------------------------------------
// It normalises CRLF to LF, pipes the result through `gofmt`, and compares. So
// it reports FORMATTING only, and says nothing whatsoever about line endings.
// That is deliberate: line endings are a repository-wide posture governed by
// `.gitattributes` and `core.autocrlf`, and folding the two questions together
// is what made the honest number unreachable in the first place.
//
// THE LIST, AND WHY IT IS IN THIS FILE RATHER THAN A BASELINE
// -----------------------------------------------------------
// Twenty-seven files still carry a real defect. They are listed below rather
// than in a generated `.json`, because [[P0-2800]] is the rule that a detector
// change and a baseline rewrite are one atomic act no single lane can land --
// a file a script regenerates is a file a wave can quietly widen. Editing this
// list is a source edit, in the diff, next to the reason.
//
//   a file NOT on the list and unformatted  -> FAIL. New drift, which is the
//                                              whole point of the gate.
//   a file ON the list and now formatted    -> NOTICE, never a failure. A gate
//                                              that punishes someone for
//                                              fixing a file teaches people
//                                              not to fix files.
//   a listed file that no longer exists     -> NOTICE, same reasoning.
//
// The list only shrinks. Delete an entry when you fix the file.
//
//   node .github/scripts/check-gofmt.mjs            report + gate
//   node .github/scripts/check-gofmt.mjs --list     print today's real set
//
// Exit 0 clean, 1 on new drift, 2 COULD NOT CHECK (no `gofmt` on PATH). Two
// and one are different answers and this gate never conflates them: exit 1
// means the tree is wrong, exit 2 means this gate did not look.

import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Named rather than written inline. FINISH.md P3-2903's wrong-bytes family:
// this very file was first written through a shell heredoc that collapsed the
// escape in `join('\n')` into a real newline inside a string literal, and the
// script would not parse. A named constant cannot be mangled by a later edit
// passing through a quoting layer.
const LF = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

// ---------------------------------------------------------------------------
// The known-unformatted set. Measured 2026-09-22. SHRINK ONLY.
// ---------------------------------------------------------------------------
const KNOWN_UNFORMATTED = new Set([
  'go-server/cmd/installer/welcome.go',
  'go-server/cmd/serve/main.go',
  'go-server/internal/auth/apikeys.go',
  'go-server/internal/auth/p0_504_close_is_idempotent_test.go',
  'go-server/internal/backend/p0_1661_adopting_your_own_ollama_is_not_an_adoption_test.go',
  'go-server/internal/chat/store.go',
  'go-server/internal/cli/p0_460_a_pass_examined_something_test.go',
  'go-server/internal/config/config.go',
  'go-server/internal/files/extract_xlsx_test.go',
  'go-server/internal/httputil/p0_982_omitempty_never_omits_a_struct_test.go',
  'go-server/internal/imagegen/types.go',
  'go-server/internal/llm/types.go',
  'go-server/internal/memory/vector_store.go',
  'go-server/internal/orchestrator/readiness.go',
  'go-server/internal/security/audit_hmac_key.go',
  'go-server/internal/security/boundary_transport_enforced_test.go',
  'go-server/internal/security/egresscensus/egress_census_test.go',
  'go-server/internal/security/vulnscan.go',
  'go-server/internal/server/authapi/service.go',
  'go-server/internal/server/cache_scope.go',
  'go-server/internal/server/conversation_handlers.go',
  'go-server/internal/server/orchestrator_runs.go',
  'go-server/internal/server/p0_470_a_refusal_is_not_a_report_test.go',
  'go-server/internal/server/sandboxapi/p0_2320_the_round_trip_test.go',
  'go-server/internal/server/template_handlers_v1.go',
  'go-server/internal/session/manager.go',
  'go-server/internal/storage/conversations.go',
]);

const LIST_ONLY = process.argv.includes('--list');

// ---------------------------------------------------------------------------
// COULD NOT CHECK is exit 2, and it is checked FIRST.
// ---------------------------------------------------------------------------
const probe = spawnSync('gofmt', ['--help'], { encoding: 'utf8' });
if (probe.error) {
  console.error('COULD NOT CHECK: `gofmt` is not on PATH, so this gate examined nothing.');
  console.error('  This is exit 2 and not exit 1 on purpose. A missing toolchain is not a');
  console.error('  verdict about the source -- FINISH.md P0-2984 is the whole class of a');
  console.error('  gate fault being read as the failure it was meant to detect.');
  process.exit(2);
}

let tracked;
try {
  tracked = execFileSync('git', ['ls-files', '--', '*.go'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
} catch (err) {
  console.error(`COULD NOT CHECK: git ls-files failed (${err.message}).`);
  process.exit(2);
}

if (tracked.length === 0) {
  console.error('COULD NOT CHECK: git ls-files reported no .go files. A zero subject is not a pass.');
  process.exit(2);
}

// ---------------------------------------------------------------------------
// TWO gofmt processes, not 1,294.
//
// Pass 1: `gofmt -l` over the real tree. On a CRLF checkout that is every
//         file, but it is a SUPERSET of the real set by construction -- a
//         formatting defect survives line-ending normalisation -- so nothing
//         can hide behind it.
// Pass 2: copy exactly the flagged files into a temp mirror with LF endings
//         and run `gofmt -l` once over that. What it names is the real set.
//
// The first version of this gate spawned one gofmt per flagged file and took
// over two minutes. A gate slow enough to be skipped is the P3-2085 defect
// with extra steps.
// ---------------------------------------------------------------------------
const flagged = new Set();
{
  const r = spawnSync('gofmt', ['-l', '.'], { cwd: join(ROOT, 'go-server'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && r.status !== null && !r.stdout) {
    console.error(`COULD NOT CHECK: gofmt -l exited ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
    process.exit(2);
  }
  for (const line of (r.stdout || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    flagged.add('go-server/' + t.replaceAll('\\', '/'));
  }
}

// THE SUBJECT IS THE WORKING TREE, NOT THE INDEX -- and that distinction was
// a real hole, not a nicety. The first version filtered `flagged` through
// `git ls-files`, so a probe file planted to test this gate was IGNORED and
// the gate reported OK. An untracked .go file is exactly what a half-finished
// change looks like, and it compiles and ships like any other. So the subject
// is what `gofmt` itself walked, minus anything .gitignore excludes.
const ignored = new Set();
if (flagged.size) {
  const r = spawnSync('git', ['check-ignore', '--stdin'], {
    cwd: ROOT, input: [...flagged].join(LF), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  // exit 0 = some ignored, 1 = none ignored, >1 = error. Only >1 is a problem.
  if (r.status !== null && r.status > 1) {
    console.error(`COULD NOT CHECK: git check-ignore exited ${r.status}: ${(r.stderr || '').slice(0, 300)}`);
    process.exit(2);
  }
  for (const line of (r.stdout || '').split(LF)) {
    const t = line.trim().replaceAll(BACKSLASH, '/');
    if (t) ignored.add(t);
  }
}
const subject = [...flagged].filter((f) => !ignored.has(f)).sort();

const mirror = mkdtempSync(join(tmpdir(), 'rigrun-gofmt-'));
/** mirror-relative path -> repo-relative path */
const backMap = new Map();
let examined = 0;
for (const f of subject) {
  const abs = join(ROOT, f);
  if (!existsSync(abs)) continue;
  const normalised = readFileSync(abs).toString('utf8').replaceAll('\r\n', '\n');
  // Flat names keep the mirror one directory deep; gofmt does not care about
  // package layout for formatting, and a flat name cannot collide because the
  // repo-relative path is encoded into it.
  const flat = f.replaceAll('/', '__');
  writeFileSync(join(mirror, flat), normalised, 'utf8');
  backMap.set(flat, f);
  examined++;
}

const unformatted = [];
{
  const r = spawnSync('gofmt', ['-l', '.'], { cwd: mirror, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && r.status !== null && !r.stdout && (r.stderr || '').trim()) {
    rmSync(mirror, { recursive: true, force: true });
    console.error(`COULD NOT CHECK: gofmt -l over the normalised mirror exited ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
    process.exit(2);
  }
  // A parse error is reported on stderr and the file is NOT listed, so read
  // both: a file gofmt cannot parse is a failure, not a skip.
  for (const line of (r.stderr || '').split('\n')) {
    const m = line.match(/^(.+?\.go):(\d+):(\d+):\s*(.+)$/);
    if (!m) continue;
    const f = backMap.get(m[1].replaceAll('\\', '/').replace(/^\.[\\/]/, ''));
    if (f) unformatted.push([f, `gofmt could not parse it: ${m[4].slice(0, 160)}`]);
  }
  for (const line of (r.stdout || '').split('\n')) {
    const t = line.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!t) continue;
    const f = backMap.get(t);
    if (f) unformatted.push([f, 'unformatted']);
  }
}
rmSync(mirror, { recursive: true, force: true });

if (LIST_ONLY) {
  for (const [f] of unformatted) console.log(f);
  process.exit(0);
}

console.log('GOFMT GATE (FINISH.md P3-2085)');
console.log(`  tracked .go files            : ${tracked.length}`);
console.log(`  flagged by bare \`gofmt -l\`   : ${flagged.size}  <- includes every CRLF file; NOT the defect count`);
console.log(`  of those, .gitignore'd       : ${ignored.size}`);
console.log(`  re-checked line-ending-blind : ${examined}`);
console.log(`  really unformatted           : ${unformatted.length}`);
console.log(`  known and accepted           : ${KNOWN_UNFORMATTED.size}`);

const newDrift = unformatted.filter(([f]) => !KNOWN_UNFORMATTED.has(f));
const fixedSince = [...KNOWN_UNFORMATTED].filter((f) => !unformatted.some(([g]) => g === f));

if (fixedSince.length) {
  console.log(`  NOTICE: ${fixedSince.length} listed file(s) are formatted now or gone. Delete them from`);
  console.log('          KNOWN_UNFORMATTED in this script. This is a notice, never a failure.');
  for (const f of fixedSince) console.log(`            ${f}`);
}

if (newDrift.length) {
  console.error('');
  for (const [f, why] of newDrift) console.error(`FAIL  ${f} -- ${why}`);
  console.error('');
  console.error(`${newDrift.length} Go file(s) drifted out of gofmt. Run \`gofmt -w\` on each, or add it to`);
  console.error('KNOWN_UNFORMATTED with a reason if it genuinely cannot be reformatted.');
  console.error('NOTE: this tree is CRLF. `gofmt -w` will rewrite the file to LF, which is a');
  console.error('different change from the one you intend; fix the formatting by hand, or');
  console.error('restore the line endings afterwards.');
  process.exit(1);
}

console.log('');
console.log('OK: no Go file is unformatted beyond the accepted list.');
process.exit(0);
