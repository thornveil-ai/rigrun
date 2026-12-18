#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-362 — the runnable half of "a client deadline is derived from
 * the server's".
 *
 * All the logic is in `scripts/lib/long-call-budgets.mjs`, which is also what
 * the vitest driver
 * (`apps/desktop/src/lib/__tests__/p0-362-a-client-deadline-is-derived.test.ts`)
 * calls. Two entry points, ONE implementation — a gate that reimplements the
 * thing it checks agrees with itself and not with the tree.
 *
 * WHY THERE IS A CLI AT ALL, GIVEN THE VITEST DRIVER. Exit 2. A vitest test has
 * pass and fail and nothing else, so "the Go scanner found eleven routes"
 * and "your call site inherited 30 s against a 90-second endpoint" would come
 * out of it as the same red. Under `npm run check` this is a real process with
 * a real exit code, and the three answers stay three:
 *
 *   0  every apiFetch/apiFetchRaw call site against a slow or streaming
 *      endpoint declares a budget, and none of them ties the server's
 *   1  a call site inherited the 30-second default against an endpoint the Go
 *      source says will take longer, or streamed through it, or tied it
 *   2  COULD NOT CHECK — the Go walk lost its subject, the transport's own
 *      defaults would not parse, or a source file would not parse
 *
 * `--report` prints the full census including the sites the gate deliberately
 * does not grade, and always exits 0 unless it could not check.
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { auditTree } from './lib/long-call-budgets.mjs';
import { rendererSourceRoots, uncoveredWorkspacePackages, REPO_ROOT } from '../tools/source-roots.mjs';

const REPORT = process.argv.includes('--report');
const GO_ROOT = path.resolve(REPO_ROOT, '..', 'go-server');
const API_SOURCE = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'lib', 'api.ts');

/**
 * The trees a transport call site can live in.
 *
 * DERIVED, never hand-typed — `rendererSourceRoots()` reads the repo manifest's
 * `workspaces` field, so a package added under `packages/` is in scope on the
 * day it is created. `electron` is appended because the main process can import
 * the same module and is not a workspace; `uncoveredWorkspacePackages` then
 * fails loudly if the derivation ever stops covering a package, which is the
 * P0-203 failure this helper exists to prevent.
 */
function scanRoots() {
  const roots = [...rendererSourceRoots()];
  if (fs.existsSync(path.join(REPO_ROOT, 'electron'))) roots.push('electron');
  const uncovered = uncoveredWorkspacePackages(roots);
  if (uncovered.length) {
    console.log(`long-call: COULD NOT CHECK — workspace packages outside the scan: ${uncovered.join(', ')}`);
    process.exit(2);
  }
  return roots;
}

const ms = (n) => `${Math.round(n / 1000)}s`;

const result = auditTree({
  repoRoot: REPO_ROOT,
  goRoot: GO_ROOT,
  roots: scanRoots(),
  apiSourcePath: API_SOURCE,
});

if (result.blockers.length) {
  console.log('');
  console.log(`long-call: COULD NOT CHECK — ${result.blockers.length} item(s):`);
  for (const b of result.blockers) console.log(`  - ${b}`);
  console.log('');
  console.log('  Nothing above is a verdict on any call site. Exit 2.');
  process.exit(2);
}

console.log(
  `long-call: ${result.sites.length} apiFetch/apiFetchRaw call sites against ` +
    `${result.model.routes.length} Go route registrations ` +
    `(${result.model.functions.size} functions indexed, ` +
    `default ${ms(result.defaults.DEFAULT_TIMEOUT_MS)} / streaming ${ms(result.defaults.STREAMING_TIMEOUT_MS)}).`,
);

if (result.violations.length) {
  console.log('');
  console.log(`long-call: FAILED — ${result.violations.length} call site(s).`);
  for (const v of result.violations) {
    console.log('');
    console.log(`  ${v.rule}  ${v.site.file}:${v.site.line}  ${v.site.callee}  ${v.site.method ?? 'ANY'} ${v.requestPath}`);
    console.log(`         ${v.detail}`);
    console.log(`         matched: ${v.matched.join(', ')}`);
    if (v.rule === 'SILENT' && !v.streaming) {
      console.log(`         fix: pass an explicit timeoutMs that CLEARS ${v.serverMs} ms — the option already exists on RequestOptions.`);
    } else if (v.rule === 'SILENT') {
      console.log('         fix: pass `streaming: true` — the option already exists on RequestOptions.');
    } else if (v.rule === 'TIED') {
      console.log(`         fix: raise the client budget above ${v.serverMs} ms, or lower the server's.`);
    } else {
      console.log(`         fix: declare at least ${result.defaults.STREAMING_TIMEOUT_MS} ms, or pass \`streaming: true\`.`);
    }
  }
}

if (REPORT || result.violations.length) {
  console.log('');
  console.log(`long-call: ${result.declared.length} call site(s) DECLARED a budget, and the gate does not grade the number:`);
  for (const d of result.declared.sort((a, b) => b.serverMs - a.serverMs)) {
    const note = d.serverMs > 0 && d.clientMs < d.serverMs ? '  <-- shorter than the server' : '';
    console.log(
      `  ${String(ms(d.clientMs)).padStart(5)} client / ${String(d.serverMs ? ms(d.serverMs) : '-').padStart(5)} server` +
        `${d.streaming ? ' [stream]' : '        '}  ${d.site.file}:${d.site.line} ${d.requestPath}${note}`,
    );
  }
}

if (REPORT) {
  console.log('');
  console.log(`long-call: ${result.unreachable.length} budget(s) over the default that NO route handler declares directly —`);
  console.log('           the measured size of the depth-0 blind spot, not a finding:');
  for (const u of result.unreachable.slice(0, 20)) {
    console.log(`  ${String(ms(u.ms)).padStart(6)}  ${u.file} ${u.fn}(): ${u.raw}`);
  }
}

if (result.unchecked.length) {
  console.log('');
  console.log(`long-call: ${result.unchecked.length} call site(s) UNCHECKED — not passes (P3-297: an unknown value is absent, not matching):`);
  for (const u of result.unchecked) console.log(`  ${u.site.file}:${u.site.line} — ${u.why}`);
}

// ---------------------------------------------------------------------------
// FINISH.md P0-2610 -- THE CEILING, PRINTED EVERY RUN, CLEAN OR NOT.
//
// That row: "THE GATE FOR THIS EXACT CLASS PRINTED THE DEFECT AND CALLED IT
// UNCHECKED, AND NOBODY READ THE LINE." The instrument was correct, complete
// and self-aware; the reader was not.
//
// Re-measured at wave 69 and the same shape is still live one column over.
// `--report` shows **13 of the 23 declared budgets resolve NO server budget at
// all** -- `NNs client / - server` -- including the very site that caused the
// row (`onboarding.tsx` -> `/v1/chat/completions`). The default run, which is
// the run a close performs, printed only `23 declared a budget` and the word
// CLEAN. A comparison with one side missing is not a comparison, and 57% of
// the declared budgets were in that state behind a flag.
//
// THE STRUCTURAL REASON, which a reader cannot infer from a dash: for these
// paths the binding constraint is not an HTTP handler's deadline but the Go
// server's own UPSTREAM client budget, one hop further out
// (`internal/llm/client.go`). **This gate models two hops and the chain has
// three.** Following a route into the server's outbound call is the fix and it
// is still NOT taken -- so it is named here, in the default output, where the
// reader is looking, instead of being left to be rediscovered.
//
// This block is a NOTICE and never a failure. That is deliberate and it is
// what keeps it from becoming the next thing that lies: an unresolvable server
// budget is a limit of the instrument, not a defect in the caller's code.
// ---------------------------------------------------------------------------
const halfResolved = result.declared.filter((d) => !d.serverMs);
const graded = result.clean.length + (result.declared.length - halfResolved.length);
const totalSites = result.clean.length + result.declared.length + result.unchecked.length;
const gradedPct = totalSites ? Math.round((graded / totalSites) * 100) : 0;

function printCeiling() {
  console.log('');
  console.log(
    `long-call: CEILING — ${graded}/${totalSites} (${gradedPct}%) call site(s) were graded against ` +
      'a resolved server-side value.',
  );
  console.log(
    `           ${halfResolved.length} declared budget(s) resolved NO server budget to compare against, and ` +
      `${result.unchecked.length} site(s)`,
  );
  console.log(
    '           were UNCHECKED. Neither is a pass (P3-297: an unknown value is absent, not matching).',
  );
  if (halfResolved.length) {
    console.log('           Declared, with nothing on the other side of the comparison:');
    for (const d of halfResolved.sort((a, b) => b.clientMs - a.clientMs)) {
      console.log(`             ${String(ms(d.clientMs)).padStart(5)} client / — server  ` +
        `${d.site.file}:${d.site.line} ${d.requestPath}`);
    }
    console.log(
      '           WHY (FINISH.md P0-2610): for these paths the constraint is the Go server\'s own\n' +
        '           UPSTREAM client budget, one hop further out. This gate models TWO hops and the\n' +
        '           chain has THREE. Widening it to follow a route into the server\'s outbound call\n' +
        '           is the fix and has not been done.',
    );
  }
}

if (result.violations.length) {
  printCeiling();
  process.exit(1);
}

console.log('');
console.log(
  `long-call: CLEAN — ${result.clean.length} site(s) on fast endpoints, ` +
    `${result.declared.length} declared a budget (${halfResolved.length} with no server budget ` +
    `resolvable), ${result.unchecked.length} unchecked.`,
);
printCeiling();
printCoverageNote('long-call-gate', [
  'THE UNCHECKED SITES NAMED ABOVE. They are printed as UNCHECKED precisely because they are not\n'
    + 'passes (P3-297: an unknown value is absent, not matching). A clean line does not cover them.',
  'ANY CALL THAT IS NOT apiFetch / apiFetchRaw. A slow request made with bare fetch, or through a\n'
    + 'helper this gate cannot resolve, has no budget and is not counted.',
  `WHETHER A DECLARED BUDGET IS THE RIGHT NUMBER. ${result.declared.length} site(s) declare one and this\n`
    + `gate grades none of the numbers; ${halfResolved.length} of them have no server budget to be graded\n`
    + 'AGAINST, because the chain is three hops and this gate models two (FINISH.md P0-2610).',
]);
process.exit(0);
