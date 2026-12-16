#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// macOS SIGNING GATE — every executable RigRun ships inside the .app must be
// named in `mac.binaries`, and the release lane must actually assess the
// result.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-110)
// ---------------------------------------------------------------------------
// Three files have to agree on one path, and nothing checked that they did:
//
//   .github/workflows/release.yml  builds a universal rigrun-server with lipo
//                                  into rigrun-desktop/resources/backend/
//   electron-builder.yml           copies resources/backend/ -> "backend",
//                                  i.e. Contents/Resources/backend/ in the .app
//   electron-builder.yml mac.binaries
//                                  must name that nested Mach-O, or codesign
//                                  never touches it
//
// The third was missing entirely. With `hardenedRuntime: true`, an unsigned
// nested executable inside a signed bundle is a notarization REJECTION —
// notarytool returns Invalid — and what reaches the release page is a
// partially-signed .app. That is worse than an unsigned one: macOS blocks the
// Electron Framework on a Team ID mismatch and "Open Anyway" cannot rescue it.
// open-webui/desktop#127 shipped exactly that for weeks.
//
// This gate is a PATH-COUPLING check, not a signing check. It cannot be a
// signing check: it runs on the `verify` job, on ubuntu, before any packaging,
// and it runs on a Windows workstation where `codesign` does not exist. What it
// can do — and what nothing else does — is fail in ten milliseconds when
// somebody changes `to: backend` in one file and leaves the other two behind.
//
// The real signing assessment is release.yml's post-notarization step
// (codesign --verify --deep --strict, spctl --assess, xcrun stapler validate),
// and RULE 3 below exists so that step cannot be quietly deleted.
//
// Usage: node .github/scripts/check-mac-signing.mjs

import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const configPath = join(repoRoot, 'rigrun-desktop', 'electron-builder.yml');
const workflowPath = join(repoRoot, '.github', 'workflows', 'release.yml');

const failures = [];
const fail = (rule, msg) => failures.push({ rule, msg });

for (const p of [configPath, workflowPath]) {
  if (!existsSync(p)) {
    console.error(`[check:mac-signing] FATAL: ${p} does not exist.`);
    process.exit(1);
  }
}

const yml = readFileSync(configPath, 'utf8');
const workflow = readFileSync(workflowPath, 'utf8');

// Dependency-free, for the same reason check-packaging.mjs is: this runs in the
// release `verify` job, which does setup-node and nothing else.
const lines = yml.split(/\r?\n/);
const uncommented = lines.filter((l) => !/^\s*#/.test(l));

function unquote(v) {
  const t = v.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
    ? t.slice(1, -1)
    : t;
}

// --- what extraResources puts inside Contents/Resources/
const destinations = [];
{
  let inExtra = false;
  let pending = null;
  for (const line of uncommented) {
    if (/^extraResources:\s*$/.test(line)) {
      inExtra = true;
      continue;
    }
    if (!inExtra) continue;
    if (line.trim() !== '' && !line.startsWith(' ')) {
      inExtra = false;
      continue;
    }
    const from = line.match(/^\s*-\s*from:\s*(.+?)\s*$/);
    if (from) {
      pending = unquote(from[1]).replace(/\\/g, '/').replace(/\/+$/, '');
      continue;
    }
    const to = line.match(/^\s*to:\s*(.+?)\s*$/);
    if (to && pending !== null) {
      destinations.push({ from: pending, to: unquote(to[1]).replace(/^\/+|\/+$/g, '') });
      pending = null;
    }
  }
}

// --- mac.binaries
const macBinaries = [];
{
  let inBinaries = false;
  for (const line of uncommented) {
    if (/^\s{2}binaries:\s*$/.test(line)) {
      inBinaries = true;
      continue;
    }
    if (!inBinaries) continue;
    const item = line.match(/^\s*-\s*(.+?)\s*$/);
    if (item) macBinaries.push(unquote(item[1]).replace(/\\/g, '/'));
    else if (line.trim() !== '') inBinaries = false;
  }
}

// ------------------------------------------------------------------- RULE 1
// Every extraResources destination that holds an executable must be signed.
//
// "Holds an executable" is decided by the SOURCE directory being the backend
// build product, because on a fresh checkout the directory is empty by design
// and a file-extension test would see nothing to complain about — precisely the
// hole that lets an unsigned binary through on a release runner and nowhere
// else.
const BACKEND_EXECUTABLE = 'rigrun-server';
const backendDest = destinations.find((d) => d.from === 'resources/backend');

if (!backendDest) {
  fail(
    1,
    'electron-builder.yml no longer copies resources/backend/ into the app.\n' +
      '      That is either a mistake (the installer now has no server in it, which\n' +
      '      .github/scripts/check-backend-binary.mjs exists to stop) or a deliberate\n' +
      '      change that must delete this gate on purpose.'
  );
} else {
  const expected = `Contents/Resources/${backendDest.to}/${BACKEND_EXECUTABLE}`;
  if (!macBinaries.includes(expected)) {
    fail(
      1,
      `mac.binaries does not name "${expected}".\n` +
        `      extraResources copies "${backendDest.from}" to "${backendDest.to}", which lands\n` +
        `      at that path inside RigRun.app. electron-builder's own walk does not reach it,\n` +
        `      so codesign never signs it, so notarytool returns Invalid — and the artifact\n` +
        `      that reaches the release page is a PARTIALLY SIGNED .app, which macOS refuses\n` +
        `      to open at all. FINISH.md P0-110.\n` +
        `      mac.binaries currently: ${macBinaries.length ? macBinaries.join(', ') : '(empty)'}`
    );
  } else {
    console.log(`  RULE 1  ok   mac.binaries signs ${expected}`);
  }
}

// ------------------------------------------------------------------- RULE 2
// The workflow must write the backend to the path RULE 1 just signed. Two
// places already spell it out; this is what keeps them from drifting apart.
if (backendDest) {
  const packedProbe = `*.app/Contents/Resources/${backendDest.to}/${BACKEND_EXECUTABLE}`;
  if (!workflow.includes(packedProbe)) {
    fail(
      2,
      `.github/workflows/release.yml does not verify the packaged backend at\n` +
        `      "${packedProbe}".\n` +
        `      Its "Verify packaged output" step and electron-builder.yml disagree about\n` +
        `      where the server ends up, so one of them is checking a path nothing writes.`
    );
  } else {
    console.log(`  RULE 2  ok   release.yml verifies the same packed path`);
  }
}

// ------------------------------------------------------------------- RULE 3
// The post-notarization assessment must exist. This is the Jan pattern and the
// only step in the pipeline that can tell a notarized bundle from a
// partially-signed one; without it, P0-110's fix is a comment.
const REQUIRED_ASSESSMENTS = [
  ['codesign --verify', 'proves the signature covers the whole bundle including the nested server'],
  ['spctl --assess', 'proves Gatekeeper would let a user open it'],
  ['stapler validate', 'proves the notarization ticket is attached, so it works offline'],
];
for (const [needle, why] of REQUIRED_ASSESSMENTS) {
  if (!workflow.includes(needle)) {
    fail(
      3,
      `.github/workflows/release.yml contains no \`${needle}\` step — ${why}.\n` +
        `      scripts/notarize.js refusing without credentials stops the SKIP; only this\n` +
        `      step catches a notarization that ran and came back Invalid.`
    );
  } else {
    console.log(`  RULE 3  ok   release.yml runs ${needle}`);
  }
}

// ------------------------------------------------------------------- RULE 4
// The notarize hook must not be able to no-op its way past a missing
// credential. Behaviour is covered by
// rigrun-desktop/apps/desktop/src/lib/__tests__/notarize-fails-closed.test.ts;
// this is the release-lane copy, because that suite does not run in the
// `verify` job.
{
  const notarize = join(repoRoot, 'rigrun-desktop', 'scripts', 'notarize.js');
  if (!existsSync(notarize)) {
    fail(4, 'rigrun-desktop/scripts/notarize.js is missing, but electron-builder.yml names it as afterSign.');
  } else {
    const src = readFileSync(notarize, 'utf8');
    if (!/action:\s*'refuse'/.test(src)) {
      fail(
        4,
        'rigrun-desktop/scripts/notarize.js has no `refuse` branch.\n' +
          '      It used to end the missing-credentials case with a console.log and a bare\n' +
          '      `return`, which is how a release ships an unnotarized, hardened-runtime,\n' +
          '      partially-signed .app and reports success. FINISH.md P0-110.'
      );
    } else {
      console.log('  RULE 4  ok   notarize.js can refuse');
    }
  }
}

if (failures.length) {
  console.error(`\n[check:mac-signing] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(`  RULE ${f.rule}: ${f.msg}\n`);
  console.error(
    '  Rules:\n' +
      '    1. every nested executable shipped in the .app is named in mac.binaries\n' +
      '    2. the release workflow verifies the same packed path\n' +
      '    3. the release workflow assesses the signature AFTER notarization\n' +
      '    4. the notarize hook refuses rather than skipping (FINISH.md P0-110)\n'
  );
  process.exit(1);
}

console.log('\n[check:mac-signing] OK — the .app signs everything it ships, and the release lane checks.');
