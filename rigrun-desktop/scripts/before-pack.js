// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// electron-builder `beforePack` hook. Runs the third-party licence gate at the
// only moment that cannot be routed around: inside electron-builder itself,
// before it writes a single byte of an app directory.
//
// ---------------------------------------------------------------------------
// WHY A HOOK AND NOT A CI STEP (FINISH.md P0-121)
// ---------------------------------------------------------------------------
// `npm run licences:gate` is wired into dist:win / dist:mac / dist:linux in
// package.json, and that covers a developer building locally. It does NOT cover
// the lane that produces the artefacts users actually download:
//
//     .github/workflows/release.yml:372
//         run: npx electron-builder --"$TARGET" --publish never
//
// The release lane calls electron-builder DIRECTLY. It never runs dist:win, so
// every npm-script guard in package.json is invisible to it. A gate that the
// release path does not execute is documentation.
//
// beforePack is the fix, because electron-builder runs it regardless of how it
// was invoked -- npm script, bare npx, CI, a maintainer's laptop. There is no
// entry point that packages the app and skips this file.
//
// It also costs nothing that matters: the licence walk is a few hundred
// package.json reads, far under a second, against a pack that takes minutes.
//
// ---------------------------------------------------------------------------
// IT THROWS. IT DOES NOT WARN.
// ---------------------------------------------------------------------------
// The failure this guards is silent by construction: an installer with no
// third-party licences in it looks, runs and installs exactly like a compliant
// one. Nobody notices for years, and then it is a lawyer who notices. A
// console.warn here would be indistinguishable from no gate at all.
//
// Exit 2 from the gate -- "could not check" -- also throws, and says so
// differently. A licence check that could not read the dependency tree has not
// told you the tree is clean; it has told you nothing, and shipping on "nothing"
// is the same bet as shipping on a known failure.

/* eslint-disable @typescript-eslint/no-require-imports --
 * electron-builder loads hook files through app-builder-lib's resolveFunction,
 * and every other hook in this repo (scripts/notarize.js) is CommonJS. Keeping
 * this one CommonJS keeps the loading path identical to the one already proven
 * on the release runner; an ESM hook would be a second, unproven loader path on
 * the lane that produces shipped installers, bought for a lint rule.
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const GATE = path.join(__dirname, 'generate-third-party-notices.mjs');

async function beforePack(context) {
  // WRITE mode, not --check. THIRD_PARTY_NOTICES.txt is a gitignored build
  // product (see the generator's header for why it is not committed), so this is
  // where it comes into existence -- freshly derived from the node_modules that
  // this very pack is about to copy into app.asar. Regenerating here is what
  // makes a stale notices file impossible rather than merely detectable.
  //
  // The validation is identical in both modes: floors, licence adjudication,
  // required-dependency resolution and the packaging-config assertions all run
  // before a byte is written.
  const res = spawnSync(process.execPath, [GATE], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });

  if (res.error) {
    throw new Error(
      `[before-pack] could not run the third-party licence gate: ${res.error.message}\n` +
        `  ${GATE}\n` +
        '  Packaging is refused. An unrun licence gate is not a passed one.'
    );
  }

  const out = `${res.stdout || ''}${res.stderr || ''}`.trimEnd();

  if (res.status === 0) {
    console.log(out);
    return;
  }

  const kind =
    res.status === 2
      ? 'THE LICENCE GATE COULD NOT CHECK (exit 2).\n' +
        '  This is not "probably fine". The dependency tree could not be read, so\n' +
        '  nothing is known about what this installer would redistribute.'
      : 'THE LICENCE GATE FAILED (exit 1).\n' +
        `  ${context && context.packager ? context.packager.platform.name : 'this'} ` +
        'package would redistribute third-party code without carrying its licences.';

  throw new Error(`[before-pack] ${kind}\n\n${out}\n`);
}

exports.default = beforePack;
