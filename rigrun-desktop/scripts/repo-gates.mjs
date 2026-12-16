#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// REPO-GATES -- run the gates that live in .github/scripts/, with the registry
// derived from the workflows that declare them.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-2120)
// ---------------------------------------------------------------------------
// This repository has TWO gate registries and, until this file, no overlap
// between them:
//
//   * rigrun-desktop/scripts/check.mjs -- 21 gates. This is what a wave close
//     runs, and it is the only one anybody has run locally for months.
//   * .github/workflows/ci.yml -- 14 MORE gates, in .github/scripts/, that
//     check.mjs has never invoked once.
//
// The second registry is not a copy of the first. It holds the gates that
// police what a working tree cannot see by itself: published counts against
// derived ones, ledger citations, licence headers, private material, the TLS
// floor, packaging, and publication readiness.
//
// MEASURED 2026-09-20, and this is the part that matters: `rigrun CI` last
// EXECUTED on 2026-07-24 and last SUCCEEDED on 2026-07-05. Its triggers are
// `push: [main]` and `pull_request: [main]`; the work is on a personal branch,
// and origin/main is four months stale. So for roughly twenty-eight waves,
// "the gates are green" has meant 21 of 35 -- and the other 14 were green by
// never having run.
//
// Run by hand at wave 64, FOUR of them were red. One was
// check-publication-readiness.mjs: a gate about making this repository public,
// found red on the eve of making this repository public, invoked by no
// workflow at all.
//
// ---------------------------------------------------------------------------
// WHY THIS DERIVES INSTEAD OF LISTING
// ---------------------------------------------------------------------------
// The obvious version of this file is an array of fourteen script names. That
// is how the drift happened in the first place: ci.yml is a hand list,
// check.mjs is a hand list, and nothing compared them. A third hand list adds
// a third thing to forget.
//
// So the registry is COMPUTED, every run, from .github/workflows/*.yml -- the
// same text that tells GitHub what to run. A gate added to ci.yml runs here
// the same day with no edit to this file, and a gate invoked by NO workflow is
// a finding rather than an omission. That is P0-1722's rule -- compute it, do
// not transcribe it -- applied one level up.
//
// ---------------------------------------------------------------------------
// WHAT IT DOES NOT RUN, AND WHY THAT IS SAID OUT LOUD
// ---------------------------------------------------------------------------
// Gates declared only in release.yml are NAMED and NOT RUN: their subject is a
// signed, packaged artefact that does not exist at commit time, and running
// them here would produce exit 2 every time until exit 2 stopped meaning
// anything. Same for the one gate that materialises a whole clone and builds
// it -- real, slow, and run by `--all`.
//
// Nothing skipped is ever reported as passing. A gate that did not run prints
// as NOT RUN, is counted separately, and is named in the summary, because
// "I did not check" reading as "it is fine" is the exact defect this registry
// exists to prevent.
//
// EXIT CODES
//   0  every gate that ran passed, and every gate script is wired to a workflow
//   1  a gate failed, or a .github/scripts/check-*.mjs is invoked by nothing
//   2  could not check -- no workflows directory, or the registry parsed empty

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const WF_DIR = join(REPO_ROOT, '.github', 'workflows');
const SCRIPT_DIR = join(REPO_ROOT, '.github', 'scripts');
const TAG = '[check:repo-gates]';
const RUN_ALL = process.argv.includes('--all');
const ORPHANS_ONLY = process.argv.includes('--orphans-only');

// Gates whose subject is not in this tree, or whose cost is a clone and a
// build. Each carries the REASON it is off the commit path, because a skip
// list with no reasons is an allowlist with better manners.
const NOT_ON_THE_COMMIT_PATH = new Map([
  [
    'check-fresh-clone.mjs',
    'materialises the repository elsewhere and builds it -- minutes, not seconds. ' +
      'ci.yml runs --tier=fast on PRs and nightly runs --tier=full; `--all` runs it here.',
  ],
]);

function bail(msg) {
  console.error(`${TAG} COULD NOT CHECK -- ${msg}`);
  process.exit(2);
}

if (!existsSync(WF_DIR)) bail(`no ${WF_DIR}`);
if (!existsSync(SCRIPT_DIR)) bail(`no ${SCRIPT_DIR}`);

// ---------------------------------------------------------------------------
// Derive the registry from the workflows.
// ---------------------------------------------------------------------------
// One entry per invocation: the script, its arguments as written, and the
// workflow declaring it. Arguments are part of the gate -- `--tier=fast` and
// `--tier=full` are different runs of one file, and `--report` is not
// `--selftest`.
const INVOCATION = /node\s+(?:\.\/)?\.github\/scripts\/(check-[a-z0-9-]+\.mjs)([^\n|&;]*)/g;

const workflowFiles = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
const invocations = new Map();
for (const f of workflowFiles) {
  const text = readFileSync(join(WF_DIR, f), 'utf8');
  for (const m of text.matchAll(INVOCATION)) {
    const args = m[2].trim();
    const list = invocations.get(m[1]) ?? [];
    // A shell variable in the arguments means the workflow supplies something
    // this tree cannot: $TARGET is a packaged binary, $TAG a release tag.
    list.push({ workflow: f, args, needsCI: args.includes('$') });
    invocations.set(m[1], list);
  }
}

if (invocations.size === 0) {
  bail(
    `parsed no gate invocations out of ${workflowFiles.length} workflow file(s) -- the ` +
      `pattern this file derives its registry from has stopped matching, and an ` +
      `empty registry passes in silence`,
  );
}

const onDisk = readdirSync(SCRIPT_DIR)
  .filter((f) => f.startsWith('check-') && f.endsWith('.mjs'))
  .sort();

// FINDING A -- a gate no workflow invokes at all.
const orphans = onDisk.filter((f) => !invocations.has(f));

if (ORPHANS_ONLY) {
  console.log(
    `${TAG} registry derived from ${workflowFiles.length} workflow file(s): ` +
      `${onDisk.length} gate script(s), ${invocations.size} invoked by a workflow.`,
  );
  if (orphans.length) {
    console.log(`\n${TAG} FAIL: ${orphans.length} gate script(s) invoked by NO workflow:`);
    for (const o of orphans) console.log(`    .github/scripts/${o}`);
    console.log(`\n  A gate nothing runs is a file, not a gate. Wire it into a workflow`);
    console.log(`  (ci.yml for the commit path, release.yml for artefacts), or delete it.`);
    console.log(`  The third option -- leaving it here -- is what made this check necessary.`);
    process.exit(1);
  }
  console.log(`${TAG} OK -- all ${onDisk.length} .github/scripts/check-*.mjs gate(s) are wired to a workflow.`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Decide what runs. ci.yml is the commit path; any other workflow declares a
// lane that is not this one.
// ---------------------------------------------------------------------------
const plan = [];
for (const f of onDisk) {
  const uses = invocations.get(f) ?? [];
  const ci = uses.filter((u) => u.workflow === 'ci.yml' && !u.needsCI);
  if (ci.length === 0) {
    const why =
      uses.length === 0
        ? 'invoked by no workflow'
        : `declared only in ${[...new Set(uses.map((u) => u.workflow))].join(', ')}`;
    plan.push({ script: f, run: false, why });
    continue;
  }
  const slow = NOT_ON_THE_COMMIT_PATH.get(f);
  if (slow && !RUN_ALL) {
    plan.push({ script: f, run: false, why: slow });
    continue;
  }
  for (const u of ci) plan.push({ script: f, run: true, args: u.args });
}

// ---------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------
const results = [];
for (const p of plan) {
  if (!p.run) continue;
  const argv = ['.github/scripts/' + p.script, ...(p.args ? p.args.split(/\s+/) : [])];
  const label = p.script.replace(/^check-/, '').replace(/\.mjs$/, '') + (p.args ? ' ' + p.args : '');
  console.log(`\n--- ${label} ${'-'.repeat(Math.max(0, 62 - label.length))}`);
  const started = Date.now();
  const r = spawnSync(process.execPath, argv, { cwd: REPO_ROOT, stdio: 'inherit' });
  results.push({ label, code: r.status ?? 1, ms: Date.now() - started });
}

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------
console.log(
  `\n${TAG} registry derived from ${workflowFiles.length} workflow file(s): ` +
    `${onDisk.length} gate script(s), ${invocations.size} invoked by a workflow.`,
);

let failed = 0;
let dead = 0;
for (const r of results) {
  const mark = r.code === 0 ? 'PASS' : r.code === 2 ? 'DEAD' : 'FAIL';
  if (r.code !== 0) failed += 1;
  if (r.code === 2) dead += 1;
  console.log(`  ${mark}  ${r.label.padEnd(38)} ${String(Math.round(r.ms / 1000)).padStart(4)}s`);
}

const notRun = plan.filter((p) => !p.run);
if (notRun.length) {
  console.log(`\n  NOT RUN -- ${notRun.length} gate(s). None of these is a pass:`);
  for (const p of notRun) console.log(`    ${p.script.padEnd(34)} ${p.why}`);
}

if (dead) {
  console.log(`\n  DEAD = the gate COULD NOT CHECK (exit 2). That is a defect in the gate,`);
  console.log(`  not in the tree, and it is not evidence of anything being clean.`);
}

if (orphans.length) {
  console.log(`\n${TAG} FAIL: ${orphans.length} gate script(s) invoked by NO workflow:`);
  for (const o of orphans) console.log(`    .github/scripts/${o}`);
  console.log(`\n  A gate nothing runs is a file, not a gate. Wire it into a workflow`);
  console.log(`  (ci.yml for the commit path, release.yml for artefacts), or delete it.`);
  console.log(`  The third option -- leaving it here -- is what made this check necessary.`);
}

if (failed || orphans.length) {
  console.log(`\n${TAG} ${failed} gate(s) failed, ${orphans.length} orphaned.`);
  process.exit(1);
}
console.log(`\n${TAG} OK -- ${results.length} gate(s) ran and passed; every gate script is wired.`);
