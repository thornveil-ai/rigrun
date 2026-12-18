// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P4-4 — `npm run check`, without the short circuit.
 *
 * It used to be `npm run lint && npm run typecheck && npm run test`. With an
 * 89-error lint baseline that command exited on step one, every time, on a
 * clean checkout — so typecheck and the 635 tests, both of which were GREEN,
 * never ran under it. The command reported a failure that was already known,
 * hid two results that were not, and cost a full lint run to do it. People
 * stopped typing it, which is the actual defect: the rule that would have
 * caught the hooks crash was in the config and nothing ever executed it.
 *
 * `&&` is the wrong operator for a check runner. A developer wants every result
 * from one invocation, not the first one alphabetically. This runs every
 * gate, prints a table, and exits non-zero if any failed — so a red lint no
 * longer conceals a red test, and a red test no longer waits for a lint fix to
 * become visible.
 *
 * Order is cheapest-first so the fastest feedback lands first, and every gate
 * runs regardless.
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GATES = [
  {
    name: 'orphans',
    why: 'a module no product entry point can reach',
    args: ['scripts/orphan-check.mjs'],
  },
  {
    // Directly after 'orphans' because it is the same question one level down:
    // orphan-check asks whether a MODULE can be reached, this asks whether a
    // DECLARATION inside a reachable module is. Every zero-caller defect this
    // project has found -- TruncateForContext, loadArtifacts, initSecureStorage,
    // SelectModel, onShareConversation -- lived inside a module orphan-check
    // was happy with.
    name: 'wiring',
    why: 'an SSE event with no consumer, a consumer with no producer, or a switch that discards silently',
    args: ['scripts/wiring-gate.mjs'],
  },
  {
    // Immediately after 'wiring' because it is the same question aimed at a
    // value rather than a declaration. wiring-gate RULE 8 proves a field the
    // server reports is READ somewhere; this proves no shipped code RE-DERIVES
    // one instead. P3-307 needed both and had only the first, which is how the
    // last `parsed.port = '8096'` survived in the main process.
    name: 'addresses',
    why: 'an address the server reports, computed by the client instead',
    args: ['scripts/address-gate.mjs'],
  },
  {
    // Immediately after 'addresses' because it is the same question about the
    // rest of the URL. That gate asks whether the client re-derived the HOST;
    // this asks whether it re-derived a QUERY PARAMETER NAME. P0-920:
    // `listAllConversationIds` sent `?cursor=` to a handler that reads
    // `after`, so "Export all data" and "Delete all conversations" both ran on
    // page one, five hundred times, and reported success. Neither is a failing
    // signal anywhere -- an unread parameter is silence on both sides of the
    // wire -- so the assertion has to be cross-module, against the Go handler.
    name: 'paging',
    why: 'a query parameter the client sends and the handler for that route never reads',
    args: ['scripts/paging-contract-gate.mjs'],
  },
  {
    name: 'specs',
    why: 'a spec file no runner collects or TWO do, or a locator with no markup',
    args: ['scripts/spec-gate.mjs'],
  },
  {
    // P0-261. The third question about a spec, after "does a runner collect it"
    // and "does its locator exist": CAN IT FAIL. feature-settings.spec.ts
    // answered yes to the first two and no to the third for its whole life --
    // twelve tests inside `if (opened)` with `opened` permanently false.
    name: 'spec-assertions',
    why: 'a test with no reachable assertion, or one that asserts its own fixture',
    args: ['scripts/spec-conditional-gate.mjs'],
  },
  {
    // Next to 'specs' because it is the other half of the same question. That
    // gate asks WHICH runner collects a spec; this one asks what the runner's
    // dev server is allowed to reach. P0-156: the default config used to proxy
    // to :8787, so a Download click in any spec posted a permanent record into
    // the developer's own tamper-evident audit chain -- and the default config
    // is the obvious home for a new spec, so a warning in a header was never
    // going to hold.
    name: 'e2e-writes',
    why: 'a Playwright dev server that could write into a real backend',
    args: ['scripts/e2e-write-gate.mjs'],
  },
  {
    // FINISH.md P0-1632. Sibling of e2e-writes above and the same family: that
    // one stops a harness WRITING into the owner's backend, this one stops a
    // harness CONFIGURING the product it is measuring. The packaged smoke
    // harness set RIGRUN_SERVER_URL for isolation; the app read it as a
    // setting, seeded backend_url and marked onboarding complete, so every
    // packaged run in this project's history skipped first-run.
    name: 'harness-config',
    why: 'a harness setting an env var the product stores as a user decision',
    args: ['scripts/harness-config-gate.mjs'],
  },
  {
    name: 'i18n',
    why: 'a hardcoded user-facing string, or a t() key that does not resolve',
    args: ['scripts/i18n-gate.mjs'],
  },
  {
    name: 'claims',
    why: 'a user-facing string asserting an accreditation RigRun does not hold',
    args: ['scripts/claims-gate.mjs'],
  },
  {
    // FINISH.md P0-440. Directly after 'claims' because it is the same shape
    // of defect aimed at the other kind of sentence: claims-gate catches a
    // string that says something FALSE about RigRun, this one catches a string
    // that hands the reader a JOB. Both are pleasant to write, both read as
    // helpfulness in review, and neither makes anything fail to compile.
    //
    // Its subject is wider than every other gate here: the Go server and the
    // electron main process are both in it, and `electron/` has never been in
    // ANY gate's subject before this one.
    name: 'homework',
    why: 'a user-facing string sending the reader to a terminal, a file, a website or another app',
    args: ['scripts/homework-gate.mjs'],
  },
  {
    // FINISH.md P0-660. Third of the same family, and the one aimed OUTWARD:
    // claims-gate catches a string that asserts an accreditation, homework-gate
    // catches a string that hands the reader a job, and this one catches a
    // PUBLIC DOCUMENT describing a capability the launch ledger does not record
    // as PROVEN. The subject is README.md, CONTRIBUTING.md, SECURITY.md, CLA.md
    // and docs/compliance/CAPABILITY-SHEET.md -- the first thing a stranger reads, and
    // until now the only claim surface with no gate over it at all.
    name: 'public-claims',
    why: 'a public document describing a capability the launch ledger does not call PROVEN',
    args: ['scripts/public-claims-gate.mjs'],
  },
  {
    // FINISH.md P0-228. Here rather than only in vitest because a vitest test
    // has two outcomes and this gate has three: "the walk did not close its
    // accounting" is exit 2, not a failing mock. The rules themselves are data
    // in scripts/lib/mock-policy.mjs, which the vitest driver
    // (apps/desktop/src/lib/__tests__/p0-228-mock-policy.test.ts) also calls —
    // two entry points, one implementation.
    name: 'mocks',
    why: 'a test double that hand-lists a module the real one keeps growing',
    args: ['scripts/mock-policy-gate.mjs'],
  },
  {
    // FINISH.md P0-362, the general instrument P0-360 and P0-361 owed. Both of
    // those were invisible to the entire test suite AND to five packaged waves,
    // because the class needs a SLOW REAL DEPENDENCY to appear — a mocked
    // backend returns in milliseconds and passes identically with the bug and
    // without it. So this one cannot be behavioural; it reads the Go
    // `context.WithTimeout` behind each route and fails a client call site that
    // inherited the 30-second default against it. Three exit codes, same reason
    // as `mocks` above: "the Go walk lost its subject" is exit 2, not a defect.
    name: 'long-call',
    why: 'a client deadline inherited from the transport against an endpoint the server budgets longer for',
    args: ['scripts/long-call-gate.mjs'],
  },
  {
    // FINISH.md P0-2840, and it is the reason this entry exists rather than a
    // fifth census. Measured across four ledger rows: EVERY counted defect
    // class without a cap GREW between waves -- apiFetch<T> 125 -> 132,
    // seedStore remainders 14 -> 20 and 11 -> 20, the never-passed props list
    // still naming all twelve of its components -- while the ONE inventory
    // with a numeric ceiling, route-single-spelling.txt, went 113 -> 92 -> 91
    // with the cap untouched.
    //
    // Directly after 'long-call' because it is the same idea aimed at a
    // POPULATION rather than a call site: long-call budgets one deadline,
    // this budgets how many instances of a known defect may exist. A class
    // FALLING is exit 0 with a notice naming the new number -- deliberately,
    // because `check-readme-counts` and `i18n-gate` are red more often than
    // green and WAVES.md records what that costs.
    name: 'ratchet',
    why: 'a counted defect class that grew, because nothing stopped it',
    args: ['scripts/ratchet-gate.mjs'],
  },
  {
    // FINISH.md P0-600. Placed with the other cheap walks rather than at the
    // end, because it is the one gate whose finding cannot be fixed after the
    // fact: a credential that reaches a published commit is disclosed whether
    // or not the commit is later rewritten. 0.6s over 2,243 files.
    //
    // This is the WORKING TREE only -- tracked plus untracked-not-ignored,
    // because one `git add -A` is what turns the second kind into the first.
    // The history subject is `npm run secret:history`, which is a different
    // and much larger question and belongs to the publication checklist, not
    // to the inner loop.
    name: 'secrets',
    why: 'a credential-shaped value in anything this repository can publish',
    args: ['scripts/secret-gate.mjs'],
  },
  {
    // FINISH.md P0-1751 and P3-1971. Sibling of 'secrets' above and the same
    // question one layer down: that gate asks what a published file SAYS, this
    // one asks what it actually CONTAINS. Wave 63 shipped two literal NUL bytes
    // in a .ts file and a literal U+202E inside the test for U+202E, all of it
    // runtime-identical, so every gate and every test above stayed green.
    //
    // Its name rule enumerates from a WORKING-TREE WALK rather than from git,
    // deliberately: both `nul` files of P3-1971 were gitignored, so a
    // git-keyed subject could not see the class at all. That is P0-1771's
    // finding -- a gate whose subject is tracked files cannot police an
    // ignored directory -- applied at design time instead of discovered later.
    name: 'bytes',
    why: 'a source file carrying a byte nobody can see, or a reserved device name',
    args: ['scripts/byte-gate.mjs'],
  },
  {
    // FINISH.md P3-1861, and it is the SIBLING of `bytes` rather than part
    // of it: byte-gate rules on the bytes you can't see INSIDE a line, this
    // one rules on the bytes that END the lines. Owner decision, 2026-09-21:
    // fix the detector, because a line-ending accident is warned about at
    // commit time and this repository's characteristic test reads a source
    // file and asserts on a multi-line literal long before then.
    //
    // It rules on YOUR EDIT, not on the checkout: `core.autocrlf=true` here,
    // so 1,454 tracked files are legitimately CRLF on disk and a gate that
    // failed on those would be red on a third of the repo forever (P3-215).
    name: 'eol',
    why: 'a file you changed with MIXED terminators, or a new file born CRLF against eol=lf',
    args: ['scripts/eol-gate.mjs'],
  },
  {
    name: 'lint',
    why: 'a new lint error, or any crash-class rule',
    args: ['scripts/lint-gate.mjs'],
  },
  {
    // FINISH.md P0-3064. The `why` used to read "the app or the Electron main
    // process". IT IS NOT THE ELECTRON MAIN PROCESS: tsconfig.json's own
    // `exclude` list names "electron", so this entry is green over a region it
    // never opens, and the two entries below are what cover it. A brief that
    // says "run `npx tsc --noEmit`" -- which every brief in this effort has
    // said -- is therefore naming a command that misses the main process
    // entirely; a re-export into electron/main/backend-readiness.ts passed
    // this and failed the next one with six TS2304s.
    name: 'typecheck',
    why: 'a type error in the app and packages/ -- NOT electron/, which this tsconfig excludes',
    args: ['node_modules/typescript/lib/tsc.js', '--noEmit'],
  },
  {
    name: 'typecheck:electron',
    why: 'a type error in the Electron main/preload tsconfig',
    args: ['node_modules/typescript/lib/tsc.js', '-p', 'electron/tsconfig.json', '--noEmit'],
  },
  {
    // FINISH.md P3-155. electron/tsconfig.json is the SHIP build, and it stopped
    // compiling __tests__ so that seventeen compiled test files would stop
    // landing in the installer. The root tsconfig.json lists "electron" in its
    // own `exclude`, so without this entry `npm run check` would type-check the
    // Electron main process and NOT the tests that hold it to account — which is
    // how "excluded from the package" quietly becomes "excluded from the
    // compiler". The padEnd in the summary below is 10 wide; this name is
    // longer, which only costs a ragged column.
    name: 'typecheck:electron-tests',
    why: 'a type error in the Electron main-process TESTS, which the ship tsconfig no longer sees',
    args: ['node_modules/typescript/lib/tsc.js', '-p', 'electron/tsconfig.tests.json', '--noEmit'],
  },
  {
    // FINISH.md P0-3064. THE THREE ENTRIES ABOVE ARE A HAND LIST, which is the
    // shape this repository has been caught by twice (a third gate registry,
    // and an id block transcribed beside the function that computes it). This
    // one DERIVES the set of TypeScript projects from the tree and fails on a
    // tsconfig that no typecheck entry names and no written reason covers, so
    // adding a fourth project cannot quietly become a fourth blind spot.
    name: 'tsconfig-coverage',
    why: 'a TypeScript project that no typecheck command opens',
    args: ['scripts/tsconfig-coverage-gate.mjs'],
  },
  {
    // LAST BEFORE THE TESTS, AND THE REASON IT EXISTS IS THIS LIST.
    //
    // Everything above is a gate somebody wrote and wired HERE. There is a
    // second registry -- .github/workflows/ci.yml -- holding fourteen more,
    // and until wave 64 these two lists had no overlap and nothing compared
    // them. `rigrun CI` last ran 2026-07-24 and last passed 2026-07-05, so
    // for roughly twenty-eight waves "the gates are green" meant 21 of 35
    // and the other fourteen were green by never having run. Four were red
    // when finally executed by hand, one of them the publication-readiness
    // gate, which no workflow invoked at all.
    //
    // repo-gates.mjs does not hold a third hand list: it DERIVES the
    // registry from the workflow files every run, so a gate added to ci.yml
    // runs here with no edit, and a gate wired to nothing is a finding.
    name: 'repo-gates',
    why: 'a gate in .github/scripts that this suite has never run, or that no workflow invokes',
    args: ['scripts/repo-gates.mjs'],
  },
  {
    name: 'test',
    why: 'a failing unit test',
    args: ['node_modules/vitest/vitest.mjs', 'run'],
  },
];

// Every gate is invoked as `node <script>`, never through a shell.
//
// The first version ran the npm ones with `shell: true` on Windows so that
// `npm.cmd` would resolve, and passed the same flag to the two plain node
// scripts — where cmd.exe re-parsed `process.execPath` and both "failed" in
// zero seconds with no output. A check runner that reports a false FAIL is
// worse than the short circuit it replaced, so there is now one code path:
// resolve the JS entry point of each tool and hand it to this same node.
const results = [];
for (const g of GATES) {
  console.log(`\n=== ${g.name} ${'='.repeat(Math.max(0, 68 - g.name.length))}`);
  const started = Date.now();
  const r = spawnSync(process.execPath, g.args, { cwd: ROOT, stdio: 'inherit' });
  results.push({ ...g, code: r.status ?? 1, ms: Date.now() - started });
}

console.log('\n=== summary ===========================================================');
let failed = 0;
// THREE EXIT CODES SURVIVE THE SUMMARY, OR THE RUNNER UNDOES THE DOCTRINE.
//
// This table used to print `FAIL` for every non-zero code, so a gate that
// exited 2 -- "I could not check" -- read in the summary exactly like a gate
// that exited 1 -- "your code is wrong". Several gates here already return 2
// deliberately (mocks, long-call, secrets), and collapsing the two here is the
// same defect those gates were written to avoid, one level up. The run still
// fails either way; what changes is that the reader is told WHICH kind.
let couldNotCheck = 0;
for (const r of results) {
  const mark = r.code === 0 ? 'PASS' : (r.code === 2 ? 'DEAD' : 'FAIL');
  if (r.code !== 0) failed += 1;
  if (r.code === 2) couldNotCheck += 1;
  console.log(`  ${mark}  ${r.name.padEnd(10)} ${String(Math.round(r.ms / 1000)).padStart(4)}s   ${r.why}`);
}
if (couldNotCheck) {
  console.log(`\n  DEAD = the gate COULD NOT CHECK (exit 2). That is a defect in the`);
  console.log(`  gate, not in your code, and it is not evidence of a clean tree.`);
}

if (failed) {
  console.log(`\ncheck: ${failed} of ${results.length} gates failed.`);
  process.exit(1);
}
console.log(`\ncheck: all ${results.length} gates passed.`);
printCoverageNote('check (every gate above)', [
  'WHETHER ANY CAPABILITY EXISTS TWICE. Every gate above checks that a thing EXISTS -- wiring-gate\n'
    + 'finds a consumer, orphan-check finds reachability, spec-gate finds markup behind a locator. A\n'
    + 'SECOND implementation satisfies all of them, and satisfies them BETTER, because there are now two\n'
    + 'of everything they look for. That is the wave 56 finding; npm run front-door:gate asks the\n'
    + 'other question.',
  'THE GO SERVER\'S ROUTES. No gate here reads the router table, so two handlers behind one\n'
    + 'documented URL (P3-1212) pass every one of them.',
  'THE MOBILE TREE AND THE PACKAGED INSTALLER. Neither is a subject of any gate above.',
  'THAT THE GATES THEMSELVES ARE NON-VACUOUS. This ledger records TWELVE vacuous gates. A PASS row\n'
    + 'means the child exited 0; only children that print a subject count have shown you the\n'
    + 'denominator that pass rests on.',
]);
