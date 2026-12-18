#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// tsconfig-coverage-gate.mjs -- FINISH.md P0-3064.
//
// "The typecheck instruction a brief gives covers every tsconfig the suite
// gates, or it names the ones it does not."
//
// WHAT THE ROW FOUND. Every brief this effort issues says to run
// `npx tsc --noEmit`. On this repository that single command is green over a
// region that EXCLUDES the Electron main process -- `tsconfig.json`'s own
// `exclude` list names "electron" -- so a change re-exporting a type into
// `electron/main/backend-readiness.ts` passed the root run and failed
// `tsc -p electron/tsconfig.json` with six TS2304s. Four `system`-tagged
// vitest files then failed at `beforeAll` with `Command failed: npx tsc -p
// electron/tsconfig.harness.json`, which reads as a harness fault rather than
// as the type error it is.
//
// WHY A GATE AND NOT A SENTENCE IN A BRIEF. [[P3-2903]] is the standing
// lesson: a defect class is closed by a rule a later author is TOLD to run,
// not by a fix they will never read. `byte-gate.mjs` was wired the whole time
// through eighteen instances of the wrong-bytes class and no row ever cited
// it. A sentence about tsconfigs in one brief protects one wave.
//
// WHAT IT DOES. It derives the set of tsconfigs from the TREE -- same rule as
// `repo-gates.mjs`, which derives its registry from the workflow files rather
// than holding a third hand-written list -- and the set of typechecked
// projects from `check.mjs` and `package.json`. Anything in the first set and
// not the second must carry a written reason HERE, printed on every run, so
// "not gated" is a statement someone made rather than a silence.
//
//   node scripts/tsconfig-coverage-gate.mjs
//
// Exit 0 clean, 1 an ungated tsconfig with no declared reason, 2 COULD NOT
// CHECK.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => relative(ROOT, p).replaceAll('\\', '/');

// ---------------------------------------------------------------------------
// Declared reasons. A tsconfig here is NOT directly typechecked and says why.
// This list is the "or it names the ones it does not" half of the acceptance;
// it is printed every run rather than consulted silently.
// ---------------------------------------------------------------------------
const DECLARED = new Map([
  [
    'electron/tsconfig.harness.json',
    'extends electron/tsconfig.json and only NARROWS it (excludes **/__tests__/**), '
    + 'so every file it compiles is already compiled by typecheck:electron. It exists so '
    + 'the harness can build the product while a test file is deliberately broken.',
  ],
  [
    'packages/auth/tsconfig.json',
    'inside the root project: tsconfig.json includes **/*.ts from the repository root and '
    + 'excludes only node_modules, electron, dist-electron and out. The package configs '
    + 'shape editor/build behaviour; the TYPES are checked by the root run.',
  ],
  ['packages/chat-engine/tsconfig.json', 'see packages/auth/tsconfig.json'],
  ['packages/markdown-renderer/tsconfig.json', 'see packages/auth/tsconfig.json'],
  ['packages/network/tsconfig.json', 'see packages/auth/tsconfig.json'],
  ['packages/shared/tsconfig.json', 'see packages/auth/tsconfig.json'],
  ['packages/syntax-highlighter/tsconfig.json', 'see packages/auth/tsconfig.json'],
]);

const SKIP_DIRS = new Set(['node_modules', '.next', '.next-dev', 'out', 'dist', 'dist-electron', '.git', 'release']);

function findTsconfigs(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.next')) continue;
      findTsconfigs(join(dir, e.name), out);
    } else if (/^tsconfig.*\.json$/.test(e.name)) {
      out.push(rel(join(dir, e.name)));
    }
  }
  return out;
}

const found = findTsconfigs(ROOT).sort();
if (found.length === 0) {
  console.error('COULD NOT CHECK: no tsconfig found anywhere. A zero subject is not a pass.');
  process.exit(2);
}

// ---------------------------------------------------------------------------
// What the suite actually typechecks, read from the two registries rather than
// restated here.
// ---------------------------------------------------------------------------
const gated = new Set();
const sources = [];

function harvest(text, label) {
  let n = 0;
  // `-p <path>` / `--project <path>`, quoted or not.
  for (const m of text.matchAll(/(?:-p|--project)[\s'",]+([A-Za-z0-9_./\\-]+tsconfig[A-Za-z0-9_.-]*\.json)/g)) {
    gated.add(m[1].replaceAll('\\', '/'));
    n++;
  }
  // A bare `tsc --noEmit` with no -p is the ROOT project.
  if (/tsc(?:\.js)?['"\s,\]]+(?:[^\n]*?)--noEmit/.test(text) && /--noEmit/.test(text)) {
    if (/tsc(?:\.js)?['"\s,\]]*,?\s*['"]?--noEmit/.test(text)) {
      gated.add('tsconfig.json');
      n++;
    }
  }
  sources.push(`${label}: ${n} reference(s)`);
}

for (const [file, label] of [['scripts/check.mjs', 'check.mjs'], ['package.json', 'package.json scripts']]) {
  const p = join(ROOT, file);
  if (!existsSync(p) || !statSync(p).isFile()) {
    console.error(`COULD NOT CHECK: ${file} is missing, so this gate cannot read what the suite typechecks.`);
    process.exit(2);
  }
  harvest(readFileSync(p, 'utf8'), label);
}

if (gated.size === 0) {
  console.error('COULD NOT CHECK: no typecheck invocation found in either registry. That is a');
  console.error('  parsing failure of this gate, not a clean tree -- exit 2, never exit 0.');
  process.exit(2);
}

console.log('TSCONFIG COVERAGE GATE (FINISH.md P0-3064)');
console.log(`  tsconfig files in the tree : ${found.length}`);
for (const s of sources) console.log(`  ${s}`);
console.log(`  directly typechecked       : ${gated.size}`);
for (const g of [...gated].sort()) console.log(`      GATED     ${g}`);

const ungated = found.filter((f) => !gated.has(f));
const undeclared = ungated.filter((f) => !DECLARED.has(f));

for (const f of ungated.filter((f) => DECLARED.has(f))) {
  console.log(`      DECLARED  ${f}`);
  console.log(`                ${DECLARED.get(f)}`);
}

const staleDeclarations = [...DECLARED.keys()].filter((f) => !found.includes(f));
if (staleDeclarations.length) {
  console.log(`  NOTICE: ${staleDeclarations.length} declared tsconfig(s) no longer exist. Remove them from`);
  console.log('          DECLARED in this script. A notice, never a failure.');
  for (const f of staleDeclarations) console.log(`            ${f}`);
}

console.log('');
console.log('NOT CHECKED BY THIS GATE -- these would survive a PASS above:');
console.log('  * WHETHER a gated project actually compiles. That is the typecheck entries');
console.log('    themselves; this gate only asks whether every project HAS one.');
console.log('  * Whether a DECLARED reason is true. "extends and only narrows" is a claim');
console.log('    about the config, read by a person, not verified here.');

if (undeclared.length) {
  console.error('');
  for (const f of undeclared) {
    console.error(`FAIL  ${f} is typechecked by nothing and carries no declared reason.`);
  }
  console.error('');
  console.error('Add a typecheck entry for it in scripts/check.mjs and the `typecheck` script in');
  console.error('package.json, or add it to DECLARED in this file with the reason it does not');
  console.error('need one. An ungated tsconfig is a region every "npx tsc --noEmit" reports');
  console.error('green over without looking -- which is the P0-3064 defect.');
  process.exit(1);
}

console.log('');
console.log('OK: every tsconfig in the tree is typechecked, or names why it is not.');
process.exit(0);
