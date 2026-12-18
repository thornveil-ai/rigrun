// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// THE SIGNING-STATE GATE (FINISH.md P0-187)
//
// electron-builder printed "signing with signtool.exe" four times and produced
// three files that `Get-AuthenticodeSignature` calls NotSigned. Why it prints
// them, and which four files they are, is in scripts/signing-state.js. This is
// where the build is made to state its own result instead.
// ---------------------------------------------------------------------------
//
// WHY `afterAllArtifactBuild` AND NOT `afterPack` OR `afterSign`
//
// Neither of those can see the answer.
//
//   afterPack   runs BEFORE signing. app-builder-lib/out/platformPackager.js
//               emits it at line 246 and calls doSignAfterPack() at line 256,
//               so every file it can reach is unsigned at that moment whether
//               or not the build is about to sign it. A signature check there
//               would fail every correct build and pass none.
//   afterSign   runs ONLY IF SIGNING HAPPENED. platformPackager.js:333-339 (in
//               doSignAfterPack, declared at :322) —
//               `const didSign = await this.signApp(...); if (didSign) emit`.
//               On Windows with no certificate, didSign is false, so the hook
//               is skipped and electron-builder logs "skipping afterSign hook
//               as no signing occurred". A gate placed there is switched off by
//               exactly the condition it was written to detect, which is the
//               P0-161 shape: a guard disabled by the failure it explains.
//
// `afterAllArtifactBuild` runs after packaging, signing and target assembly,
// unconditionally, and a throw here rejects the build promise and exits
// non-zero (app-builder-lib/out/index.js:55-80).
//
// AND NOT AN npm SCRIPT, for the reason the brief names:
// .github/workflows/release.yml:372 runs a bare `npx electron-builder
// --"$TARGET" --publish never` and never executes `dist:win`. Anything hung off
// package.json is absent from the only lane that publishes.
//
// ---------------------------------------------------------------------------
// macOS AND LINUX ARE DELIBERATELY NOT ASSESSED HERE
//
// This must not become something that can block a release. P0-119 removed the
// macOS leg from the release matrix precisely because a correct fail-closed mac
// gate would have blocked Windows and Linux too — `publish` needs `desktop` —
// and under P0-117's $0 constraint no Apple credentials exist. The restore
// recipe is in .github/workflows/release.yml at the matrix, and every mac gate
// 33D built is still armed for the moment the leg comes back:
// scripts/notarize.js refuses without credentials, mac.binaries names the
// nested Mach-O, .github/scripts/check-mac-signing.mjs holds the three files
// together, and release.yml's GATE 2b runs codesign/spctl/stapler AFTER
// notarization. Adding a fourth opinion here would add no signal and one more
// way to stop a release.
//
// Linux AppImage/deb signing is not configured, claimed, or logged, so there is
// no claim to check.
//
// So: Windows only, and every other platform gets a printed line saying it was
// not assessed and pointing at what does assess it. Silence is what this item
// is about.

/* eslint-disable @typescript-eslint/no-require-imports --
 * electron-builder loads hook files through app-builder-lib's resolveFunction,
 * which calls require() (helpers/dynamic-import.js). Every other hook in this
 * repo — scripts/before-pack.js, scripts/after-pack.js, scripts/notarize.js —
 * is CommonJS; keeping this one CommonJS keeps the loading path identical to
 * the one already proven on the release runner.
 */
const fs = require('node:fs');
const path = require('node:path');

const {
  windowsSigningIntent,
  windowsArtefactExpectation,
  assessSigningState,
  windowsArtefacts,
} = require('./signing-state');

/**
 * The fewest Windows files this gate must find before it is entitled to say
 * anything at all.
 *
 * THREE, and they are named: the app exe, the bundled backend exe, and at least
 * one installer. Not derived from what the walk happened to return — a census
 * that equals itself is the vacuous gate this project has shipped three times
 * (an off-by-one ROOT that walked zero files; a mutation harness matching `\n`
 * against a CRLF file; a lookbehind that excluded its own subject). Every one
 * was caught by falsification, never by running the gate.
 *
 * THREE IS NOW THE INSTALLER-RUN NUMBER ONLY (FINISH.md P0-243). A `--dir`
 * build produces two by design, and demanding three of it was a "could not
 * check" printed as "your code is wrong". `windowsArtefactExpectation` decides
 * from the run's real target list; this constant stays as the named value it
 * returns for an installer run, and the test asserts they agree.
 */
const MIN_WINDOWS_ARTEFACTS = 3;

/**
 * Where the hook leaves its verdict for `.github/scripts/check-signing.mjs`.
 *
 * A build hook has two outcomes — throw or do not — and the doctrine needs
 * three. So the hook throws only on a contradiction (exit 1) and writes the
 * full verdict here; the standalone gate reads it and is the thing that can
 * exit 2. Without this file the standalone gate exits 2 as well, which is what
 * makes "the hook never ran" visible instead of silent.
 */
const VERDICT_FILENAME = 'signing-verdict.json';

/** Find the single `win*-unpacked` directory electron-builder just wrote. */
function findWindowsUnpackedDir(outDir) {
  let entries;
  try {
    entries = fs.readdirSync(outDir, { withFileTypes: true });
  } catch (e) {
    throw new Error(
      `[signing] the output directory could not be listed, so no artefact could be inspected.\n` +
        `  ${outDir}\n  ${e && e.message ? e.message : String(e)}`,
    );
  }
  const candidates = entries
    .filter((d) => d.isDirectory() && /^win.*unpacked$/i.test(d.name))
    .map((d) => d.name);

  if (candidates.length !== 1) {
    throw new Error(
      `[signing] expected exactly one win*-unpacked directory in ${outDir}, found ` +
        `${candidates.length}${candidates.length ? ` (${candidates.join(', ')})` : ''}.\n` +
        '  This gate inspects the packed app and the bundled backend by path, and it is not\n' +
        '  allowed to guess which of several packs is the one being shipped. If the Windows\n' +
        '  arch list in electron-builder.yml grew, teach this hook about it on purpose.',
    );
  }
  return candidates[0];
}

/** Which electron-builder platforms this run actually produced. */
function platformNames(platformToTargets) {
  const names = [];
  if (!platformToTargets || typeof platformToTargets.forEach !== 'function') return names;
  platformToTargets.forEach((_targets, platform) => {
    const name =
      (platform && (platform.buildConfigurationKey || platform.name)) || String(platform);
    names.push(String(name).toLowerCase());
  });
  return names;
}

/**
 * The Windows targets this run actually built (FINISH.md P0-243).
 *
 * Read from the RUN, never from the config: `electron-builder.yml` still says
 * `win.target: nsis` during a `--dir` build, so the config cannot tell the two
 * apart and anything that consults it will demand an installer that was never
 * asked for. `platformToTargets` is `Map<Platform, Map<targetName, Target>>`
 * (packager.js:365-420).
 *
 * AN EMPTY MAP IS THE `--dir` SIGNAL, AND I GOT THIS WRONG FROM THE SOURCE.
 * targetFactory.js:80 builds a `NoOpTarget('dir')`, so I expected the inner map
 * to read `{'dir' => NoOpTarget}`. A real `npx electron-builder --win --dir`
 * pack on 2026-09-13 reported NO target names at all, and winPackager.js:64-66
 * says why:
 *
 *     for (const name of targets) {
 *       if (name === core_1.DIR_TARGET) { continue; }   // mapper never called
 *
 * Windows never reaches `createCommonTarget`, so `dir` produces no entry. The
 * inner map is EMPTY. That is not an absence of information — the platform key
 * is there, so Windows WAS packed and created zero installer targets, which is
 * exactly what `--dir` means.
 *
 * The distinction the caller needs is therefore between an empty inner map
 * (`--dir`, 2 artefacts owed) and no Windows entry at all (shape unknown, no
 * expectation at all, exit 2). `windowsPacked` carries it; the array alone
 * cannot.
 *
 * @returns {{windowsPacked: boolean, targetNames: string[]}}
 */
function windowsTargetNames(platformToTargets) {
  if (!platformToTargets || typeof platformToTargets.forEach !== 'function') {
    return { windowsPacked: false, targetNames: [] };
  }
  let windowsPacked = false;
  const names = [];
  platformToTargets.forEach((nameToTarget, platform) => {
    const platformName = String(
      (platform && (platform.buildConfigurationKey || platform.name)) || platform,
    ).toLowerCase();
    if (platformName !== 'win' && platformName !== 'windows') return;
    windowsPacked = true;
    if (!nameToTarget || typeof nameToTarget.forEach !== 'function') return;
    nameToTarget.forEach((target, targetName) => {
      const resolved =
        targetName != null ? targetName : target && target.name ? target.name : undefined;
      if (resolved != null && String(resolved).trim() !== '') {
        names.push(String(resolved).toLowerCase().trim());
      }
    });
  });
  return { windowsPacked, targetNames: names };
}

/**
 * Write the verdict where `.github/scripts/check-signing.mjs` will find it.
 *
 * Fail-closed by omission: if this cannot be written, no verdict file exists,
 * and the standalone gate exits 2 rather than reading a stale one from a
 * previous pack. The write is therefore never allowed to take the build down
 * with it, but it is never allowed to leave a lie behind either — the previous
 * file is removed FIRST.
 */
function writeVerdict(outDir, verdict) {
  const file = path.join(outDir, VERDICT_FILENAME);
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* nothing to remove, or it is already gone */
  }
  try {
    fs.writeFileSync(file, `${JSON.stringify(verdict, null, 2)}\n`, 'utf8');
    return file;
  } catch (e) {
    console.log(
      `[signing] the verdict file could not be written (${e && e.message ? e.message : String(e)}). ` +
        'node .github/scripts/check-signing.mjs will exit 2, which is correct: nothing recorded ' +
        'what this pack found.',
    );
    return null;
  }
}

async function afterAllArtifactBuild(buildResult) {
  const outDir = buildResult && buildResult.outDir;
  const artifactPaths = (buildResult && buildResult.artifactPaths) || [];
  const configuration = (buildResult && buildResult.configuration) || {};

  if (!outDir) {
    throw new Error(
      '[signing] electron-builder gave no outDir, so nothing could be inspected. Refusing to\n' +
        '  report a signature state for a build this hook never looked at.',
    );
  }

  const platforms = platformNames(buildResult && buildResult.platformToTargets);
  const builtWindows = platforms.some((p) => p === 'win' || p === 'windows');

  if (!builtWindows) {
    console.log(
      `[signing] signature state NOT assessed — this run packaged ${platforms.join(', ') || '(nothing identifiable)'}, not Windows.`,
    );
    console.log(
      '[signing] macOS is assessed by scripts/notarize.js, electron-builder.yml mac.binaries, ' +
        '.github/scripts/check-mac-signing.mjs and release.yml GATE 2b. Linux artefacts are ' +
        'not signed and make no signing claim.',
    );
    return;
  }

  const unpackedDirName = findWindowsUnpackedDir(outDir);
  const artefacts = windowsArtefacts({ outDir, artifactPaths, unpackedDirName });

  const { windowsPacked, targetNames } = windowsTargetNames(
    buildResult && buildResult.platformToTargets,
  );
  const expectation = windowsArtefactExpectation({ windowsPacked, targetNames });

  const intent = windowsSigningIntent(process.env, configuration.win);
  const verdict = assessSigningState({
    intent,
    artefacts,
    expectedCount: artefacts.length,
    expectation,
  });

  console.log(
    `[signing] targets: ${targetNames.length ? targetNames.join(', ') : windowsPacked ? '(none — dir-only pack)' : '(no Windows platform reported)'} — ${expectation.reason}.`,
  );
  for (const line of verdict.lines) console.log(line);

  // THE SHORTFALL CHECK, NOW EXPECTATION-AWARE (FINISH.md P0-243). Short of what
  // an INSTALLER run owes is a real finding about the build. Short of what a
  // `--dir` run owes is a real finding too — but a `--dir` run owes two, not
  // three, and demanding three of it accused every local pack of a defect it did
  // not have.
  if (expectation.minimum > 0 && artefacts.length < expectation.minimum) {
    verdict.failures.push(
      `found only ${artefacts.length} Windows artefact(s) to inspect; ${expectation.minimum} are ` +
        `expected — ${expectation.reason}.\n` +
        `      outDir: ${outDir}\n` +
        `      unpacked: ${unpackedDirName}\n` +
        `      artifactPaths: ${artifactPaths.length ? artifactPaths.join(', ') : '(none)'}\n` +
        '      A gate that looked at fewer things than the build produced has not checked the build.',
    );
    verdict.exitCode = 1;
    verdict.ok = false;
  }

  // The installer is the file a stranger downloads, and a `--dir` run does not
  // produce one. Saying so is the difference between this gate and the one it
  // replaces: silence here would let `npx electron-builder --win --dir` look
  // like a verified release.
  //
  // ref-absent: npm run pack -- named on the next line ONLY to record what this
  // comment used to say; it is not an instruction and never resolved.
  //
  // 66A: that sentence said `npm run pack`. No package.json in this repository
  // has ever defined a `pack` script -- `git log --all -S '"pack"'` on
  // package.json returns nothing -- so the one command this comment named was
  // the one command a reader could not run. Fixed by naming the real one rather
  // than by adding a script: a script invented to satisfy a comment is a second
  // untested path, and `--dir` is already spelled out five lines below.
  if (!expectation.expectInstaller && expectation.minimum > 0) {
    verdict.blockers.push(
      'NO INSTALLER was produced by this run, so the file a stranger actually downloads is\n' +
        '      unchecked. ' +
        `${expectation.reason}.\n` +
        '      This is not a defect in the build and it is not a pass. Run a full pack\n' +
        '      (`npx electron-builder --win --publish never`) to put the installer in scope.',
    );
    if (verdict.exitCode === 0) verdict.exitCode = 2;
    verdict.ok = false;
  }

  const verdictFile = writeVerdict(outDir, {
    schema: 'rigrun.signing-verdict/1',
    writtenAt: new Date().toISOString(),
    exitCode: verdict.exitCode,
    intent,
    windowsPacked,
    targetNames,
    expectation,
    inspected: verdict.inspected,
    artefacts: artefacts.map((a) => ({ path: a.path, label: a.label })),
    lines: verdict.lines,
    failures: verdict.failures,
    blockers: verdict.blockers,
  });

  if (verdict.exitCode === 1) {
    throw new Error(
      `[signing] FAILED — ${verdict.failures.length} finding(s) contradict what this build said.\n\n` +
        verdict.failures.map((f) => `  - ${f}`).join('\n\n') +
        '\n\n  FINISH.md P0-187. The defect is not that artefacts are unsigned; it is a build\n' +
        '  that states the opposite of what it produced.',
    );
  }

  // EXIT 2 DOES NOT THROW HERE, ON PURPOSE. A hook that throws stops the pack,
  // and "could not check" must never stop a pack — that is how the $0 release
  // lane (P0-117/P0-119) stays possible and how `--dir` stays usable. It must
  // also never look like a pass, so it prints as a block and is recorded in the
  // verdict file, where `node .github/scripts/check-signing.mjs` turns it into a
  // real exit 2 for CI and for anyone who asks.
  if (verdict.exitCode === 2) {
    console.log('');
    console.log(`[signing] COULD NOT CHECK — ${verdict.blockers.length} item(s):`);
    for (const b of verdict.blockers) console.log(`  - ${b}`);
    console.log('');
    console.log(
      '[signing] This is exit 2, not exit 0: nothing above is a clean bill of health, and\n' +
        '  nothing above is an accusation. Run `node .github/scripts/check-signing.mjs` for the\n' +
        '  exit code. FINISH.md P0-243.',
    );
  }

  if (verdictFile) console.log(`[signing] verdict written to ${verdictFile}`);
}

// `exports.default`, matching scripts/after-pack.js, because that is the shape
// app-builder-lib's resolveFunction() reaches: it looks for a named export
// called after the hook, finds none, and falls back to `m.default || m`
// (app-builder-lib/out/util/resolve.js:34-40), with `m` coming from a plain
// require() (helpers/dynamic-import.js).
exports.default = afterAllArtifactBuild;
// Exported so the hook's own decisions can be exercised without a packaged
// build. Packaged builds on this project are serialised and this hook only runs
// at the very end of one, so a gate testable ONLY by a real pack is a gate
// nobody can afford to falsify.
exports.MIN_WINDOWS_ARTEFACTS = MIN_WINDOWS_ARTEFACTS;
exports.VERDICT_FILENAME = VERDICT_FILENAME;
exports.findWindowsUnpackedDir = findWindowsUnpackedDir;
exports.platformNames = platformNames;
exports.windowsTargetNames = windowsTargetNames;
