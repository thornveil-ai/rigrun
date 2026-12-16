#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
//
// RELEASE GATE 1 of 2 — the version stamp.
//
// electron-builder stamps every artifact name, and the `version:` field inside
// the auto-updater's latest.yml, from rigrun-desktop/package.json — NOT from the
// git tag. Nothing ever reconciled the two. The evidence, on disk today:
//
//   git tag (newest)                     v1.0.4
//   rigrun-desktop/package.json          0.2.0
//   rigrun-desktop/release/latest.yml    version: 0.2.0
//
// So a `v1.0.5` tag would publish `RigRun-0.2.0-win-x64.exe` under a release
// named v1.0.5, and hand the shipped app an update feed advertising 0.2.0 —
// which every already-installed 0.2.0 client reads as "no update available",
// permanently. That is not a cosmetic filename mismatch; it is a dead updater.
//
// This is a gate, not a comment. It runs BEFORE anything is built, so a
// mismatched release costs 10 seconds instead of a 3-OS matrix and a bad
// artifact on a public download page.
//
// Usage: node .github/scripts/check-release-version.mjs [tag]
//   tag defaults to $RELEASE_TAG, then $GITHUB_REF (refs/tags/... is stripped).

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function fail(msg) {
  console.error(`\n[check:release-version] FATAL: ${msg}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------- resolve tag
let tag = process.argv[2] || process.env.RELEASE_TAG || process.env.GITHUB_REF || '';
tag = tag.replace(/^refs\/tags\//, '').trim();

if (!tag) {
  fail(
    'no release tag given.\n' +
      '  Pass one as argv[2], or set RELEASE_TAG, or run from a tag push (GITHUB_REF).'
  );
}
if (!/^v/.test(tag)) {
  fail(`tag "${tag}" does not start with "v". Release tags are v<semver>, e.g. v1.0.5.`);
}

const tagVersion = tag.slice(1);
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(tagVersion)) {
  fail(`tag "${tag}" is not v<semver>. Got version part "${tagVersion}".`);
}

// ------------------------------------------------------- read the stamp source
const pkgPath = join(repoRoot, 'rigrun-desktop', 'package.json');
let pkg;
try {
  pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
} catch (err) {
  fail(`cannot read ${pkgPath}: ${err.message}`);
}

const pkgVersion = pkg.version;
if (!pkgVersion) fail(`${pkgPath} has no "version" field.`);

// ----------------------------------------------------------------- the verdict
if (pkgVersion !== tagVersion) {
  fail(
    `release tag and packaged version disagree.\n\n` +
      `    git tag                        ${tag}          (-> ${tagVersion})\n` +
      `    rigrun-desktop/package.json    ${pkgVersion}\n\n` +
      `  electron-builder stamps artifact names and latest.yml from package.json,\n` +
      `  so this tag would publish "RigRun-${pkgVersion}-win-x64.exe" on a release\n` +
      `  called ${tag}, and every installed client would see an update feed\n` +
      `  advertising ${pkgVersion} — i.e. no update, forever.\n\n` +
      `  Fix: set "version": "${tagVersion}" in rigrun-desktop/package.json,\n` +
      `  commit it, and re-tag. Do not "just rename the file".`
  );
}

console.log(
  `[check:release-version] OK — tag ${tag} matches rigrun-desktop/package.json ${pkgVersion}`
);
