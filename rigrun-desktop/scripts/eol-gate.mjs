#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1861 -- FIX THE DETECTOR.
 *
 * The owner decision on P3-1861 was not "renormalise the tree" and not "leave
 * it": it was that a line-ending accident must fail at EDIT time rather than be
 * warned about at COMMIT time, because this repository's characteristic test
 * shape reads a source file and asserts on a multi-line literal, so a \r nobody
 * typed breaks an assertion on a byte nobody can see. The four files converted
 * during lane 61A were caught only because a falsification harness happened to
 * be wrong in a different way.
 *
 * WHAT THE ROW ASSUMED, AND WHAT MEASURING FOUND INSTEAD. The row reads as
 * though CRLF in the working tree is itself the defect. It is not, on this
 * clone: `core.autocrlf` is **true**, so git CHECKS OUT CRLF and converts back
 * on commit, and 1,454 tracked files are legitimately CRLF on disk against an
 * all-LF index. A gate that failed on those would be red on a third of the
 * repository from its first run, and a gate that is usually red is one people
 * learn to ignore (P3-215). So this gate rules on the two shapes that no
 * configuration explains:
 *
 *   RULE 1  MIXED terminators inside one file you changed. Some lines CRLF,
 *           some bare LF. No checkout produces that; a tool wrote part of a
 *           file in the other convention. This is the shape that made an
 *           anchored multi-line patch match zero times.
 *
 *   RULE 2  A NEW (untracked, un-ignored) text file born CRLF. Nothing checked
 *           it out, so the author's tool chose the terminator, and
 *           `.gitattributes` says `eol=lf`. Such a file differs from its own
 *           index entry from the moment it is added.
 *
 * Deliberately NOT a rule: a tracked file that is whole-file CRLF, or
 * whole-file LF, after you edit it. Under `core.autocrlf=true` the first is
 * what git handed you and the second is what most tools in this repo write;
 * both normalise identically on commit. Ruling on them would make the gate a
 * report about the checkout rather than about the edit.
 *
 *   0  checked, clean
 *   1  checked, a file in this working tree has an accidental terminator
 *   2  COULD NOT CHECK -- git did not answer, or `.gitattributes` no longer
 *      declares eol=lf, in which case this gate's whole premise is gone
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printCoverageNote } from './lib/coverage-note.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

function git(args) {
  return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function bail2(why) {
  console.log('');
  console.log(`eol-gate: COULD NOT CHECK -- ${why}`);
  console.log('  Nothing above is a verdict on anyone\'s line endings. Exit 2.');
  process.exit(2);
}

// --- THE PREMISE ---------------------------------------------------------
// Every rule below assumes the repository normalises to LF. If that attribute
// is gone, the rules are not merely unsupported, they are wrong -- so this is
// a COULD NOT CHECK rather than a silent pass.
let attrs = '';
try {
  attrs = fs.readFileSync(path.join(REPO, '.gitattributes'), 'utf8');
} catch (e) {
  bail2(`reading .gitattributes: ${e.message}`);
}
if (!/^\s*\*\s+text=auto\s+eol=lf\s*$/m.test(attrs)) {
  bail2('.gitattributes no longer declares `* text=auto eol=lf`, so "LF is correct" is no longer a fact this gate may assume');
}

let changed = [];
let untracked = [];
let autocrlf = '';
try {
  changed = git(['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
  untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
} catch (e) {
  bail2(`git did not answer: ${e.message}`);
}
try {
  autocrlf = git(['config', '--get', 'core.autocrlf']).trim();
} catch {
  autocrlf = '(unset)';
}

/** LF / CRLF / MIXED / BINARY / NONE, read from the bytes rather than inferred. */
function terminatorOf(rel) {
  let b;
  try {
    b = fs.readFileSync(path.join(REPO, rel));
  } catch {
    return 'GONE';
  }
  if (b.includes(0)) return 'BINARY';
  let crlf = 0;
  let loneLf = 0;
  let loneCr = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x0a) {
      if (i > 0 && b[i - 1] === 0x0d) crlf++;
      else loneLf++;
    } else if (b[i] === 0x0d && (i + 1 >= b.length || b[i + 1] !== 0x0a)) {
      loneCr++;
    }
  }
  if (loneCr > 0) return 'MIXED';
  if (crlf > 0 && loneLf > 0) return 'MIXED';
  if (crlf > 0) return 'CRLF';
  if (loneLf > 0) return 'LF';
  return 'NONE';
}

const mixed = [];
const bornCrlf = [];
let read = 0;
let binary = 0;

for (const rel of changed) {
  const t = terminatorOf(rel);
  if (t === 'GONE') continue;
  if (t === 'BINARY') { binary++; continue; }
  read++;
  if (t === 'MIXED') mixed.push(rel);
}
for (const rel of untracked) {
  const t = terminatorOf(rel);
  if (t === 'GONE') continue;
  if (t === 'BINARY') { binary++; continue; }
  read++;
  if (t === 'MIXED') mixed.push(rel);
  else if (t === 'CRLF') bornCrlf.push(rel);
}

console.log(`eol-gate: ${changed.length} changed + ${untracked.length} new path(s); ${read} text file(s) read, ${binary} binary skipped.`);
console.log(`          core.autocrlf = ${autocrlf || '(empty)'} -- this is what makes whole-file CRLF on disk legitimate here.`);

if (mixed.length) {
  console.log('');
  console.log(`eol-gate: FAILED -- ${mixed.length} file(s) carry MIXED line terminators:`);
  for (const f of mixed) console.log(`    ${f}`);
  console.log('');
  console.log('  No checkout produces a mixed file. Something wrote part of it in the other');
  console.log('  convention -- usually a patch or a generator that did not detect the file\'s');
  console.log('  own terminator first. Rewrite the file in ONE convention: read the bytes,');
  console.log('  pick the terminator the majority of the file already uses, and write it back.');
}

if (bornCrlf.length) {
  console.log('');
  console.log(`eol-gate: FAILED -- ${bornCrlf.length} NEW file(s) were written with CRLF:`);
  for (const f of bornCrlf) console.log(`    ${f}`);
  console.log('');
  console.log('  Nothing checked these out, so the terminator was chosen by whatever wrote');
  console.log('  them, and `.gitattributes` says eol=lf. Write new files with LF -- in Python');
  console.log('  that is io.open(p, "w", encoding="utf-8", newline="\\n").');
}

if (mixed.length || bornCrlf.length) process.exit(1);

console.log('');
console.log('eol-gate: CLEAN -- no mixed terminators in this working tree, and no new file born CRLF.');
printCoverageNote('eol-gate', [
  'THE 1,400-ODD TRACKED FILES THAT ARE CRLF ON DISK AND LF IN THE INDEX. That is what\n'
    + '`core.autocrlf=true` does and it is not a finding here -- but it IS the reason a test that\n'
    + 'reads repository source on Windows sees different bytes than the same test in CI, which is\n'
    + 'P3-1861\'s actual cost. A source-reading assertion normalises terminators or it is measuring\n'
    + 'the checkout.',
  'ANYTHING YOU HAVE NOT CHANGED. The subject is `git diff HEAD` plus untracked-not-ignored, so\n'
    + 'this rules on YOUR edit, never on the tree you inherited. 36 tracked files are mixed at HEAD\n'
    + 'and this gate is silent about every one of them until somebody edits it.',
  'WHAT A .gitignore\'d FILE CONTAINS. FINISH.md and WAVES.md are both ignored and both are read\n'
    + 'by tooling; neither is in the subject.',
  'TRAILING-WHITESPACE, BOM, AND EVERY OTHER BYTE-LEVEL ACCIDENT. Terminators only --\n'
    + '`scripts/byte-gate.mjs` owns the non-ASCII and control-character half.',
]);
process.exit(0);
