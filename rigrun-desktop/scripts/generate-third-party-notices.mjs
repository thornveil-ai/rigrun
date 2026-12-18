#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THIRD-PARTY NOTICES -- generator and gate.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-121: "the installer strips third-party licences")
// ---------------------------------------------------------------------------
// RigRun ships as an Electron app. Electron apps do not "link against" their npm
// dependencies at run time the way a web page does -- the dependency SOURCE is
// copied, verbatim, into resources/app.asar and handed to every user who runs the
// installer. That is redistribution of third-party code in binary form, and
// almost every permissive licence in this tree attaches one condition to it:
//
//   MIT            "The above copyright notice and this permission notice shall
//                   be included in all copies or substantial portions of the
//                   Software."
//   BSD-2/3        "Redistributions in binary form must reproduce the above
//                   copyright notice ... in the documentation and/or other
//                   materials provided with the distribution."
//   Apache-2.0 4d  "... you must include a readable copy of the attribution
//                   notices contained within such NOTICE file ..."
//   CC-BY-4.0 3a   attribution must travel with the distribution.
//
// Before this script existed, RigRun met none of those conditions, and the cause
// was a single line of packaging config. electron-builder.yml's `files:` block
// contains
//
//     - "!node_modules/**/*.{md,ts,map}"
//
// which was added to keep READMEs and TypeScript sources out of a 200MB
// installer. It also deletes LICENSE.md -- and `LICENSE.md` / `license.md` is how
// a large share of npm packages ship their licence. This was MEASURED, not
// inferred, against the real packaged artefact in
// release/win-unpacked/resources/app.asar:
//
//     @electron/asar listPackage             ->  19,770 entries
//     entries under node_modules             ->  19,245
//     entries under node_modules ending .md  ->       0
//
// Zero. Among the casualties was `next` itself -- the largest bundled dependency,
// MIT-licensed, whose licence is published only as `license.md`. Across the 338
// packages in the production closure: 285 publish a licence file the globs leave
// alone, 42 publish one ONLY as .md and therefore lost it entirely, and 11
// publish none at all upstream.
//
// nsis.license: LICENSE is not a substitute. That is RigRun's OWN licence, shown
// as the installer click-through EULA (see .github/scripts/check-licence.mjs
// RULE 4). It says nothing about the several hundred other people's packages in
// the box.
//
// ---------------------------------------------------------------------------
// WHAT THIS PRODUCES, AND WHY IT IS NOT A NEW DEPENDENCY
// ---------------------------------------------------------------------------
// THIRD_PARTY_NOTICES.txt, generated from the dependency tree on disk. No
// `license-checker`, no `oss-attribution-generator`, nothing added to
// devDependencies -- this reads package.json files that are already present. A
// licence-attribution tool that itself needs auditing for licence attribution is
// a joke that writes itself.
//
// The package set is deliberately NOT "every non-dev entry in package-lock.json".
// That set is 829 entries here and it is WRONG, because this is an npm workspace
// root: npm does not mark a workspace's own devDependencies as `dev`, so eslint,
// typescript, mermaid, d3, chevrotain and electron itself all appear as
// production. None of them are in the shipped asar. Verified by name against the
// real artefact -- `eslint`, `d3`, `mermaid`, `typescript`, `electron`,
// `@babel/core` and every `@rigrun/*` workspace package: zero entries in app.asar.
//
// The set this script computes is the one electron-builder actually uses:
// app-builder-lib/out/node-module-collector/npmNodeModulesCollector.js runs
// `npm list -a --include prod --include optional --omit dev` and then prunes it
// with isProductionDependency(), which follows `dependencies` and
// `optionalDependencies` edges ONLY, starting at the app's own package.json. This
// script performs that same walk directly against node_modules, which is both
// faithful and immune to `npm list` exiting ELSPROBLEMS (which it currently does
// in this checkout).
//
// ---------------------------------------------------------------------------
// IT IS A BUILD PRODUCT, NOT A COMMITTED FILE, AND THAT IS DELIBERATE
// ---------------------------------------------------------------------------
// THIRD_PARTY_NOTICES.txt is gitignored. The first version of this work
// committed it, and that was wrong for two reasons.
//
// The decisive one is measurable: .github/scripts/check-licence.mjs RULE 1 scans
// every TRACKED text file for prose licence claims -- BSD-style
// reservation-of-rights lines, and any statement that something is offered under
// a choice of two licences -- because a tracked file claiming a non-AGPL licence
// is precisely the defect that gate exists to catch. This file reproduces
// third-party licences VERBATIM, so it contains eleven such lines, jszip's
// two-licence announcement among them. Committing it turned a green gate red
// with eleven findings that were all CORRECT readings of text RigRun does not
// own and must not edit. Verified both ways: with the file untracked,
// check-licence exits 0 over 1,838 files; with it tracked, exit 1.
//
// The second reason is that it is 680KB of output derived entirely from
// node_modules. The beforePack hook regenerates it on every pack, so a stale
// copy cannot reach an installer -- staleness is eliminated rather than
// detected, which is the better of the two.
//
// What replaces the committed copy as evidence is stronger than a diff:
// scripts/after-pack.js reads the PACKED output and fails the build unless the
// notices file is physically there and byte-identical to what was generated.
// That checks the artefact, not a glob.
//
// ---------------------------------------------------------------------------
// THREE EXIT CODES. THIS IS THE PART THAT MATTERS.
// ---------------------------------------------------------------------------
//   0  clean.
//   1  the repository is wrong -- notices missing, stale, excluded from
//      packaging, or a dependency carries a licence nobody has adjudicated.
//   2  THE GATE COULD NOT CHECK. node_modules does not satisfy package.json, a
//      file would not parse, or the scan returned an implausibly small result.
//
// Collapsing 2 into 1 is how a broken gate spends a week telling everyone their
// code is wrong. Collapsing 2 into 0 is worse: a licence-attribution tool that
// finds nothing and exits 0 is indistinguishable from compliance, and that is the
// exact failure this file exists to prevent. Hence the FLOORS below -- if the
// walk returns fewer than MIN_PACKAGES packages, or fewer than MIN_TEXT_RATIO of
// them carry licence text, that is a blind scan and it exits 2, never 0.
//
// Usage:
//   node scripts/generate-third-party-notices.mjs           # write the file
//   node scripts/generate-third-party-notices.mjs --check   # gate

import { printCoverageNote } from './lib/coverage-note.mjs';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '..'));
const OUT_NAME = 'THIRD_PARTY_NOTICES.txt';
const OUT_FILE = join(desktopRoot, OUT_NAME);
const BUILDER_YML = join(desktopRoot, 'electron-builder.yml');

const CHECK = process.argv.includes('--check');

// --------------------------------------------------------------------- floors
// Blindness guards. Today's real numbers are 338 packages and 327 with licence
// text (96.7%). These floors sit well below that: they are not a target, they are
// the line under which the SCAN, not the tree, is what broke.
const MIN_PACKAGES = 250;
const MIN_TEXT_RATIO = 0.85;

// ------------------------------------------------------- licence adjudication
// Deny by default. An SPDX expression that is not in this map is not "probably
// fine", it is UNREVIEWED, and it exits 1 with the package named so a human
// decides. Every entry states why it may be redistributed inside an
// AGPL-3.0-or-later work.
//
// The one-way rule: permissive licences can be absorbed into a GPL-family work;
// GPL-family code cannot be absorbed into a more restrictive one. The classic
// blocker -- GPL-2.0-only, which is NOT compatible with the v3 family -- does not
// appear anywhere in this tree. Neither does any proprietary or UNLICENSED entry.
const APPROVED = new Map([
  ['MIT', 'permissive; one-way compatible into GPL/AGPL-3.0'],
  ['ISC', 'permissive, functionally MIT'],
  ['BSD-2-Clause', 'permissive'],
  ['BSD-3-Clause', 'permissive'],
  ['0BSD', 'permissive, no attribution condition at all'],
  ['Apache-2.0', 'FSF-stated one-way compatible with GPLv3/AGPLv3'],
  ['BlueOak-1.0.0', 'permissive'],
  ['Unlicense', 'public-domain dedication'],
  ['CC0-1.0', 'public-domain dedication'],
  ['MPL-2.0', 'MPL-2.0 section 3.3 secondary-licence clause permits GPL/AGPL distribution'],
  ['Zlib', 'permissive'],
  ['Python-2.0', 'FSF-listed GPL-compatible'],
  [
    'CC-BY-4.0',
    'caniuse-lite. Attribution-only; one-way compatible with GPLv3+ per Creative ' +
      'Commons and the FSF. The attribution IS this generated file.',
  ],
  ['LGPL-3.0-or-later', 'compatible; see OBLIGATIONS for the relinking condition'],
  ['AGPL-3.0-or-later', 'same licence as RigRun'],
  ['GPL-3.0-or-later', 'compatible with AGPL-3.0 distribution'],
  // Compound expressions, adjudicated whole rather than parsed. A real SPDX
  // expression parser would be a dependency; these are the expressions that
  // actually occur, each checked by hand against the package's own licence file.
  ['(MPL-2.0 OR Apache-2.0)', 'dompurify; either disjunct is approved above'],
  ['(MIT OR CC0-1.0)', 'type-fest; either disjunct is approved above'],
  ['(MIT OR GPL-3.0-or-later)', 'jszip; the MIT disjunct is taken'],
  ['(MIT AND Zlib)', 'pako; both conjuncts approved above'],
  [
    'Apache-2.0 AND LGPL-3.0-or-later',
    '@img/sharp-win32-x64 -- sharp is Apache-2.0, the bundled libvips binary is ' +
      'LGPL-3.0-or-later. Compatible with AGPL-3.0, but it carries the LGPL ' +
      'relinking obligation; see OBLIGATIONS.',
  ],
  [
    'BSD',
    'duck@0.1.12 (mammoth > lop > duck). Non-SPDX legacy string. Its LICENSE file ' +
      'was read by hand: two numbered conditions, no endorsement clause, i.e. ' +
      'BSD-2-Clause. Permissive.',
  ],
]);

// Obligations that go BEYOND "reproduce the notice", and therefore cannot be
// discharged by this file alone. Printed into the artefact so they are visible to
// whoever ships the build rather than buried in a script.
const OBLIGATIONS = [
  '@img/sharp-win32-x64 bundles libvips under LGPL-3.0-or-later. LGPL section 4',
  'requires that a recipient be able to replace the library and relink. For this',
  'app that means the .node binary stays a separate, replaceable file inside',
  'app.asar.unpacked, and its upstream source is published at',
  'https://github.com/libvips/libvips . Do not statically fold it into the main',
  'binary without revisiting this.',
];

// A file in a package root that is licence text. Matched on the WHOLE filename so
// that `license.md`, `LICENSE-MIT`, `LICENCE.txt`, `COPYING` and `NOTICE` all hit
// and `license-check.js` does not.
const LIC_FILE = /^(licen[cs]e|licen[cs]es|copying|notice|unlicen[cs]e)([-._][^/\\]*)?$/i;

const bail = (code, msg) => {
  console.error(`[licences] ${code === 2 ? 'CANNOT CHECK' : 'FAILED'}: ${msg}`);
  process.exit(code);
};

// A THROW FROM THIS SCRIPT IS A GATE FAULT, NOT A VERDICT (FINISH.md P0-2765).
//
// Node exits 1 on an uncaught exception, and 1 is also what `bail(1, ...)`
// means here: "the tree is wrong". scripts/before-pack.js reads that number and
// tells the operator their "package would redistribute third-party code without
// carrying its licences". So when this script threw a TypeError on line 412 --
// sorting a Map whose key was `null` -- electron-builder refused to pack and
// blamed the dependency tree for something that had not been measured at all.
//
// The three exit codes only work if the third one can be reached. This handler
// is what reaches it: any escape that is not a deliberate bail() is exit 2, and
// the stack is printed so the fault is fixable rather than merely reported.
//
// It fires for a throw during module evaluation too, which is where all of this
// script's work happens -- verified against node 25 rather than assumed.
process.on('uncaughtException', (e) => {
  console.error(
    '[licences] CANNOT CHECK: the licence gate itself threw. Nothing about the\n' +
      '  dependency tree was decided, and packaging must not read this as a verdict\n' +
      '  on the tree. Fix the gate.\n\n' +
      (e && e.stack ? e.stack : String(e))
  );
  process.exit(2);
});

// --------------------------------------------------------------- the dep walk
function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function resolvePkgDir(name, fromDir) {
  let dir = resolve(fromDir);
  for (;;) {
    if (basename(dir) !== 'node_modules') {
      const cand = join(dir, 'node_modules', name);
      if (existsSync(join(cand, 'package.json'))) return cand;
    }
    if (resolve(dir) === desktopRoot) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const packages = new Map(); // absolute dir -> record
const missingRequired = [];
const missingOptional = [];

function walk(name, fromDir, optional, chain) {
  const dir = resolvePkgDir(name, fromDir);
  if (!dir) {
    (optional ? missingOptional : missingRequired).push(`${name}  (via ${chain})`);
    return;
  }
  const key = resolve(dir).toLowerCase();
  if (packages.has(key)) return;
  let pj;
  try {
    pj = readJson(join(dir, 'package.json'));
  } catch (e) {
    bail(2, `${join(dir, 'package.json')} would not parse: ${e.message}`);
  }
  packages.set(key, { name: pj.name || name, version: pj.version || '0.0.0', dir, pj });
  for (const d of Object.keys(pj.dependencies || {})) walk(d, dir, false, `${chain} > ${pj.name}`);
  for (const d of Object.keys(pj.optionalDependencies || {}))
    walk(d, dir, true, `${chain} > ${pj.name}`);
}

let rootPj;
try {
  rootPj = readJson(join(desktopRoot, 'package.json'));
} catch (e) {
  bail(2, `rigrun-desktop/package.json would not parse: ${e.message}`);
}
if (!existsSync(join(desktopRoot, 'node_modules'))) {
  bail(2, 'rigrun-desktop/node_modules does not exist. Run `npm ci` first.');
}

for (const d of Object.keys(rootPj.dependencies || {})) walk(d, desktopRoot, false, 'ROOT');
for (const d of Object.keys(rootPj.optionalDependencies || {})) walk(d, desktopRoot, true, 'ROOT');

// A REQUIRED edge that does not resolve means node_modules does not satisfy
// package.json. The notices file would then silently omit a dependency the
// installer ships -- which is the entire defect this script exists to fix -- so
// this is 2 (cannot check), never 1 and certainly never 0.
if (missingRequired.length) {
  bail(
    2,
    `${missingRequired.length} REQUIRED production dependenc${
      missingRequired.length === 1 ? 'y is' : 'ies are'
    } declared in package.json but absent from node_modules.\n` +
      missingRequired.map((m) => `    ${m}`).join('\n') +
      '\n  node_modules does not match the manifest, so a notices file generated now\n' +
      '  would under-report what the installer ships. Run `npm ci` and re-run.'
  );
}

// --------------------------------------------------------------------- licences
function licenceId(pj) {
  if (typeof pj.license === 'string') return pj.license.trim();
  if (pj.license && typeof pj.license === 'object' && pj.license.type) {
    return String(pj.license.type).trim();
  }
  if (Array.isArray(pj.licenses)) return pj.licenses.map((l) => l.type || l).join(' OR ');
  return null;
}

function licenceTexts(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    bail(2, `could not read ${dir}: ${e.message}`);
  }
  const out = [];
  for (const n of names.filter((f) => LIC_FILE.test(f)).sort()) {
    const p = join(dir, n);
    try {
      if (!statSync(p).isFile()) continue;
      out.push({ file: n, text: readFileSync(p, 'utf8').replace(/\r\n/g, '\n').trimEnd() });
    } catch (e) {
      bail(2, `could not read licence file ${p}: ${e.message}`);
    }
  }
  return out;
}

const records = [];
const unlicensed = [];
const unapproved = new Map();
for (const p of packages.values()) {
  const id = licenceId(p.pj);
  const texts = licenceTexts(p.dir);
  if (!id && texts.length === 0) {
    unlicensed.push(`${p.name}@${p.version}`);
    continue;
  }
  if (id && !APPROVED.has(id)) {
    if (!unapproved.has(id)) unapproved.set(id, []);
    unapproved.get(id).push(`${p.name}@${p.version}`);
  }
  records.push({ name: p.name, version: p.version, id, texts });
}
records.sort((a, b) =>
  a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)
);

// ----------------------------------------------------------------------- floors
if (records.length < MIN_PACKAGES) {
  bail(
    2,
    `the dependency walk produced only ${records.length} package(s); the floor is ${MIN_PACKAGES}.\n` +
      '  A licence scan that finds almost nothing is a broken scan, not a clean tree.\n' +
      '  Resolution or package.json changed shape. Fix the scan before trusting it.'
  );
}
const withText = records.filter((r) => r.texts.length > 0).length;
const ratio = withText / records.length;
if (ratio < MIN_TEXT_RATIO) {
  bail(
    2,
    `only ${withText}/${records.length} (${(ratio * 100).toFixed(1)}%) packages yielded licence TEXT;\n` +
      `  the floor is ${(MIN_TEXT_RATIO * 100).toFixed(0)}%. The licence-file matcher has probably\n` +
      '  stopped matching. An attribution file with no attributions in it is worse than none.'
  );
}

// --------------------------------------------------------------------- verdicts
if (unlicensed.length) {
  bail(
    1,
    `${unlicensed.length} packaged dependenc${
      unlicensed.length === 1 ? 'y declares' : 'ies declare'
    } NO licence and ship NO licence file:\n` +
      unlicensed.map((u) => `    ${u}`).join('\n') +
      '\n  RigRun would be redistributing code it has no stated permission to\n' +
      '  redistribute. Remove the dependency or obtain terms.'
  );
}
if (unapproved.size) {
  const lines = [...unapproved.entries()].map(
    ([id, pkgs]) => `    ${id}\n      ${pkgs.join('\n      ')}`
  );
  bail(
    1,
    `${unapproved.size} licence expression(s) in the packaged tree have never been adjudicated\n` +
      '  against AGPL-3.0-or-later redistribution:\n' +
      lines.join('\n') +
      '\n  Read the package licence, decide, then add it to APPROVED in\n' +
      '  scripts/generate-third-party-notices.mjs WITH the reason. Do not add it blind.'
  );
}

// ----------------------------------------------------------------------- render
// Deterministic: sorted, no timestamp, no host paths.
//
// FINISH.md P0-2964. This note used to end "`--check` byte-compares the
// regenerated text against the committed file". IT DOES NOT, AND CANNOT. The
// --check branch at the bottom of this file runs the validation and prints OK;
// it never reads OUT_FILE. Nor could it usefully: the header twenty lines up
// establishes that THIRD_PARTY_NOTICES.txt is a gitignored BUILD PRODUCT, so
// on a fresh clone there is no committed file to compare against. Staleness is
// handled by the write path instead -- beforePack regenerates the file
// immediately before electron-builder copies it, and after-pack.js compares the
// PACKED copy against what was just written.
//
// Determinism still matters for that comparison, so the rule above stands; the
// reason given for it was a claim about a check nobody had run.
const HR = '='.repeat(78);

// A PACKAGE THAT DECLARES NO LICENCE AND SHIPS ONE IS A THIRD STATE (P0-2765).
//
// licenceId() returns null when package.json carries no `license` field. The
// record loop above only treats that as fatal when the package ALSO ships no
// licence file; when the text is there, the record is kept with `id: null`,
// which is the honest thing to do -- the text exists and must be reproduced,
// and inventing an SPDX expression for it would be worse than having none.
//
// Nothing downstream was written for that state. `byId` acquired a null key,
// the sort called `.localeCompare` on it, and the whole packaging pipeline
// died. It was latent for as long as no packaged dependency was in that shape;
// `mermaid` brought `khroma@2.1.0`, which is exactly that shape, and
// `npm run dist:win` and release.yml's bare `npx electron-builder` both stopped
// being able to produce an installer.
//
// So the state gets a name. It groups and sorts like any other expression and
// renders as itself in the notices file -- never as the string "null", which is
// what `SPDX: ${r.id}` was about to write into a legal attribution document.
const UNDECLARED = '(none declared upstream; licence text reproduced)';
const licenceLabel = (r) => r.id || UNDECLARED;

const byId = new Map();
for (const r of records) byId.set(licenceLabel(r), (byId.get(licenceLabel(r)) || 0) + 1);
const undeclared = records.filter((r) => !r.id);

const head = [];
head.push(HR);
head.push('RigRun -- THIRD-PARTY SOFTWARE NOTICES');
head.push(HR);
head.push('');
head.push('RigRun itself is licensed under the GNU Affero General Public License v3.0');
head.push('or later; see the LICENSE file distributed alongside this one.');
head.push('');
head.push('This application redistributes the software listed below. Each entry is');
head.push('reproduced with the licence text its author published. RigRun claims no');
head.push('ownership of any of it, and nothing here modifies those licences.');
head.push('');
head.push(`Packages redistributed: ${records.length}`);
head.push(`Licence texts reproduced: ${withText}`);
head.push('');
head.push('Licence distribution:');
for (const [id, n] of [...byId.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))) {
  head.push(`  ${String(n).padStart(4)}  ${id}`);
}
head.push('');
head.push('OBLIGATIONS beyond attribution:');
for (const l of OBLIGATIONS) head.push(`  ${l}`);
head.push('');
const noText = records.filter((r) => r.texts.length === 0);
if (noText.length) {
  head.push(`The following ${noText.length} package(s) declare a licence but publish no licence`);
  head.push('file in their tarball. The declaration from their package.json is all that');
  head.push('exists upstream; it is reproduced rather than invented:');
  for (const r of noText) head.push(`  ${r.name}@${r.version}  --  ${licenceLabel(r)}`);
  head.push('');
}
if (undeclared.length) {
  head.push(
    `The following ${undeclared.length} package(s) publish licence text but declare no`
  );
  head.push('licence expression in their package.json. There is no SPDX identifier to');
  head.push('adjudicate, so the text below is what governs them, as published:');
  for (const r of undeclared) head.push(`  ${r.name}@${r.version}`);
  head.push('');
}
head.push('Generated by scripts/generate-third-party-notices.mjs. Do not edit by hand;');
head.push('`npm run licences:gate` rejects a hand-edited or stale copy.');
head.push('');

const body = [];
for (const r of records) {
  body.push(HR);
  body.push(`${r.name}@${r.version}`);
  body.push(`SPDX: ${licenceLabel(r)}`);
  body.push(HR);
  if (r.texts.length === 0) {
    body.push('(No licence file is published in this package. See the note above.)');
  } else {
    for (const t of r.texts) {
      body.push(`--- ${t.file} ---`);
      body.push(t.text);
    }
  }
  body.push('');
}

const rendered = head.concat(body).join('\n');

// ------------------------------------------------- packaging inclusion check
// The notices file is carried by `extraFiles`, NOT `extraResources` and NOT
// `files`. Each exclusion has a reason:
//
//   files:           would put it inside app.asar, where a user cannot read it
//                    without tooling -- and the `!node_modules/**/*.{md,ts,map}`
//                    glob in that same block is what caused this defect.
//   extraResources:  .github/scripts/check-packaging.mjs calls readdirSync() on
//                    every extraResources `from:` value. A single FILE there
//                    throws ENOTDIR and takes that gate down with it.
//   extraFiles:      copies to the install root on Windows and Linux, next to
//                    Electron's own LICENSE.electron.txt and
//                    LICENSES.chromium.html. That is the idiomatic location and
//                    the one a user can actually open.
function packagingIncludesNotices() {
  let yml;
  try {
    yml = readFileSync(BUILDER_YML, 'utf8');
  } catch (e) {
    return {
      ok: false,
      cannotCheck: true,
      why: `could not read electron-builder.yml: ${e.message}`,
    };
  }
  const lines = yml.split(/\r?\n/);
  let inBlock = false;
  let found = false;
  for (const line of lines) {
    if (/^extraFiles:\s*$/.test(line)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (line.trim() !== '' && !line.startsWith(' ') && !line.trim().startsWith('#')) {
      inBlock = false;
      continue;
    }
    const m = line.match(/^\s*-?\s*(?:from:\s*)?["']?([^"'\s#]+)["']?\s*$/);
    if (m && m[1] === OUT_NAME) found = true;
  }

  // The beforePack hook is what makes this gate reach release.yml, which packages
  // with a bare `npx electron-builder` and never runs an npm script. Losing the
  // hook silently would leave the gate green while the release lane sails past
  // it, so it is checked here rather than trusted.
  //
  // THIS IS NO LONGER THE ONLY CHECK, AND IT WAS NEVER SUFFICIENT ALONE.
  // FINISH.md P0-158: this file runs from the beforePack hook, or from
  // `npm run licences:gate`, which NO workflow executes. So the only assertion
  // that electron-builder.yml still NAMES these hooks lived inside the thing
  // those hooks run -- delete the two lines and you delete the guards AND the
  // check that would have noticed. .github/scripts/check-packaging.mjs RULE 5
  // now asserts the same thing from OUTSIDE the pack, in a gate that both
  // ci.yml and release.yml run, and its ASSET_KEYS has learned
  // beforePack/afterPack so RULE 3 verifies the named scripts exist.
  //
  // Keep this copy too: it is the one that fires during the pack itself, so an
  // edit made after the PR gate ran is still caught.
  //
  //   beforePack  is what makes this gate reach release.yml, which packages with
  //               a bare `npx electron-builder` and never runs an npm script.
  //   afterPack   is what proves the notices file physically landed in the
  //               packaged output rather than merely being configured to.
  for (const [key, expected] of [
    ['beforePack', 'scripts/before-pack.js'],
    ['afterPack', 'scripts/after-pack.js'],
  ]) {
    const hookM = yml.match(new RegExp(`^${key}:\\s*(\\S+)\\s*$`, 'm'));
    if (!hookM) {
      return {
        ok: false,
        cannotCheck: false,
        why:
          `electron-builder.yml has no \`${key}:\` hook.\n` +
          (key === 'beforePack'
            ? '  Without it this gate never runs on the release lane --\n' +
              '  .github/workflows/release.yml packages with a bare `npx electron-builder`\n' +
              '  and never executes dist:win.'
            : '  Without it nothing checks the PACKED output; the notices file could be\n' +
              '  configured into the build and still not be in the installer.') +
          `\n  Restore: ${key}: ${expected}`,
      };
    }
    if (!existsSync(join(desktopRoot, hookM[1]))) {
      return {
        ok: false,
        cannotCheck: false,
        why:
          `electron-builder.yml ${key} points at ${hookM[1]}, which does not exist.\n` +
          '  Packaging would fail on the release runner.',
      };
    }
  }

  if (!found) {
    return {
      ok: false,
      cannotCheck: false,
      why:
        `electron-builder.yml has no extraFiles entry for ${OUT_NAME}.\n` +
        '  The notices file exists but does not reach the installed app, which is the\n' +
        '  same compliance position as not having it at all. Add:\n\n' +
        '    extraFiles:\n' +
        `      - from: ${OUT_NAME}\n` +
        `        to: ${OUT_NAME}\n`,
    };
  }
  return { ok: true };
}

// ------------------------------------------------------------------------ modes
// The validation above is IDENTICAL in both modes. The only difference is
// whether the artefact is written. `--check` is the PR-time gate (is every
// licence adjudicated? is packaging still configured to carry the file?);
// the write mode is what beforePack runs immediately before electron-builder
// copies the result. Splitting the rules between the two modes would mean a
// green PR gate and a different, weaker check on the release runner.
const pack = packagingIncludesNotices();
if (!pack.ok) bail(pack.cannotCheck ? 2 : 1, pack.why);

if (!CHECK) {
  writeFileSync(OUT_FILE, rendered, 'utf8');
  // Not paranoia about fs: the whole point is that this exact byte sequence must
  // survive into the installer, and after-pack.js compares the packed copy
  // against this file. If the write did not land, that comparison would be
  // against nothing.
  const back = readFileSync(OUT_FILE, 'utf8');
  if (back !== rendered) {
    bail(2, `${OUT_NAME} did not read back as written; refusing to report success.`);
  }
  console.log(
    `[licences] wrote ${OUT_NAME} -- ${records.length} packages, ${withText} licence texts, ` +
      `${byId.size} distinct licence expressions, all adjudicated.`
  );
  if (missingOptional.length) {
    console.log(
      `[licences] ${missingOptional.length} optional dependencies are not installed on this ` +
        'platform (platform-specific prebuilt\n           binaries). They are not packaged ' +
        'here either, so their absence from the notices is correct.'
    );
  }
  process.exit(0);
}

console.log(
  `[licences] OK -- ${records.length} packaged dependencies, ${withText} licence texts ` +
    `reproduced, ${byId.size} distinct\n` +
    '           licence expressions, all adjudicated. electron-builder.yml carries the\n' +
    `           file into the installer (extraFiles) and both hooks are in place.`
);
printCoverageNote('licences gate', [
  'WHETHER AN APPROVED SPDX EXPRESSION IS THE RIGHT ONE FOR THAT PACKAGE. It is trusted as\n'
    + 'declared by the package, not verified against its actual licence text.',
  'OPTIONAL DEPENDENCIES NOT INSTALLED ON THIS PLATFORM. They are not packaged here either, so\n'
    + 'their absence is correct -- but a different platform has a different closure.',
  'OBLIGATIONS BEYOND REPRODUCTION. Attribution and notice text are checked; copyleft source-offer\n'
    + 'duties, patent grants and field-of-use limits are not.',
  'THIS IS NOT A LEGAL REVIEW.',
  `THE ${undeclared.length} PACKAGE(S) THAT DECLARE NO LICENCE EXPRESSION. APPROVED adjudicates SPDX\n`
    + 'expressions, and these have none, so no entry in it can cover them. Their licence text is\n'
    + 'reproduced and they are named in the notices file; the text itself is not read by anything.',
]);
process.exit(0);
