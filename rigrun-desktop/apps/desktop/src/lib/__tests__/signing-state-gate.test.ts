// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-187 — the build said it signed four files and signed none.
 *
 * WHY THESE EXIST, AND WHY THEY DO NOT PACKAGE ANYTHING.
 * The hook under test runs at the very end of an electron-builder run, and
 * packaged builds on this project are serialised and expensive. A gate whose
 * only exercise is a real pack is a gate nobody falsifies, which is how three
 * vacuous gates shipped in three waves here — an off-by-one ROOT that walked
 * zero files, a mutation harness matching `\n` against a CRLF file, and a
 * lookbehind that excluded its own subject. Every one passed. None of them
 * looked at anything.
 *
 * So the decision is driven directly, with synthetic PE headers for the shapes
 * that must be distinguished, and with a REAL file as a positive control, which
 * is the part a synthetic fixture cannot supply: a parser that only ever sees
 * headers this file wrote is a parser agreeing with itself.
 *
 * The cross-check that anchors the whole approach, run on the authoring
 * workstation 2026-09-11 with `Get-AuthenticodeSignature`:
 *
 *   release/win-unpacked/RigRun.exe      security dir 0/0      NotSigned / None
 *   release/RigRun-0.2.0-win-x64.exe     security dir 0/0      NotSigned / None
 *   C:\Program Files\nodejs\node.exe     security dir 15872    Valid / Authenticode
 *   C:\Windows\System32\notepad.exe      security dir 0/0      Valid / CATALOG
 *
 * The last row is the documented limit and is asserted below as a limit, not as
 * a bug: embedded-signature presence is not "Windows trusts this file".
 */

import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  peSignatureState,
  windowsSigningIntent,
  windowsArtefactExpectation,
  assessSigningState,
  windowsArtefacts,
} from '../../../../../scripts/signing-state.js';
import {
  MIN_WINDOWS_ARTEFACTS,
  windowsTargetNames,
} from '../../../../../scripts/after-all-artifact-build.js';

const REPO = path.resolve(__dirname, '../../../../..');

// ---------------------------------------------------------------------------
// A synthetic PE, just large enough for the only part this parser reads.
// ---------------------------------------------------------------------------
const PE_OFFSET = 0x80;

function makePe({
  certificateBytes = 0,
  plus = true,
  directories = 16,
}: {
  certificateBytes?: number;
  plus?: boolean;
  directories?: number;
} = {}): Buffer {
  const buf = Buffer.alloc(4096);
  buf.writeUInt16LE(0x5a4d, 0); // MZ
  buf.writeUInt32LE(PE_OFFSET, 0x3c);
  buf.writeUInt32LE(0x00004550, PE_OFFSET); // PE\0\0
  const optionalHeader = PE_OFFSET + 24;
  buf.writeUInt16LE(plus ? 0x20b : 0x10b, optionalHeader);
  const numberOfRvaAndSizesOffset = plus ? optionalHeader + 108 : optionalHeader + 92;
  buf.writeUInt32LE(directories, numberOfRvaAndSizesOffset);
  const securityDir = numberOfRvaAndSizesOffset + 4 + 4 * 8;
  if (directories > 4) {
    buf.writeUInt32LE(certificateBytes > 0 ? 0x0100_0000 : 0, securityDir);
    buf.writeUInt32LE(certificateBytes, securityDir + 4);
  }
  return buf;
}

function writeTemp(name: string, bytes: Buffer): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-signing-'));
  const p = path.join(dir, name);
  writeFileSync(p, bytes);
  return p;
}

const UNSIGNED_CONFIG = { signtoolOptions: { signingHashAlgorithms: ['sha256'] } };

describe('P0-187 the PE reader tells the three states apart', () => {
  it('calls an empty certificate table unsigned', () => {
    const r = peSignatureState(writeTemp('a.exe', makePe()));
    expect(r.state).toBe('unsigned');
    expect(r.certificateBytes).toBe(0);
  });

  it('calls a populated certificate table signed, and reports its size', () => {
    const r = peSignatureState(writeTemp('b.exe', makePe({ certificateBytes: 15872 })));
    expect(r.state).toBe('signed');
    expect(r.certificateBytes).toBe(15872);
  });

  it('handles PE32 as well as PE32+ — the installer is 32-bit', () => {
    // RigRun-0.2.0-win-x64.exe really is optional-header magic 0x10b while
    // RigRun.exe is 0x20b. A reader that only understood one of them would call
    // the installer unreadable and, before the census check below existed, would
    // have said nothing at all about it.
    expect(peSignatureState(writeTemp('c.exe', makePe({ plus: false }))).state).toBe('unsigned');
    expect(
      peSignatureState(writeTemp('d.exe', makePe({ plus: false, certificateBytes: 4096 }))).state,
    ).toBe('signed');
  });

  it('reports a file it cannot parse as UNREADABLE, never as unsigned', () => {
    // The distinction this item is about. An unknown reported as a negative is
    // the move that produced the defect.
    const notAPe = writeTemp('e.exe', Buffer.alloc(4096, 0x41));
    expect(peSignatureState(notAPe).state).toBe('unreadable');

    const missing = peSignatureState(path.join(tmpdir(), 'rigrun-no-such-file-987.exe'));
    expect(missing.state).toBe('unreadable');
    expect(missing.why).toMatch(/could not be opened/i);
  });

  it('treats an image with no security directory at all as unsigned', () => {
    const r = peSignatureState(writeTemp('f.exe', makePe({ directories: 2 })));
    expect(r.state).toBe('unsigned');
    expect(r.why).toMatch(/data directories/);
  });

  // ---------------------------------------------------------------- controls
  //
  // These two run only where their subject exists, and they SKIP rather than
  // pass — a control that quietly turns into a no-op on a runner is the vacuous
  // gate in miniature, and vitest reporting `skipped` is the difference between
  // "not applicable here" and "checked and fine".
  //
  // `release/` is a build product absent from a fresh clone, and process.execPath
  // is a PE only on Windows. The Windows release leg runs on windows-latest with
  // a real pack, which is where both controls have a subject.

  const realArtefact = path.join(REPO, 'release', 'win-unpacked', 'RigRun.exe');

  it.skipIf(!existsSync(realArtefact))(
    'agrees with Get-AuthenticodeSignature on a REAL unsigned artefact',
    () => {
      const r = peSignatureState(realArtefact);
      expect(r.state, 'the exact file P0-187 reports as NotSigned').toBe('unsigned');
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'agrees with Get-AuthenticodeSignature on a REAL embedded-signed binary',
    () => {
      // THE POSITIVE CONTROL, and the reason it is worth having: every other
      // case in this file is a header this file wrote, so the parser would
      // otherwise only ever be agreeing with itself. node.exe carries a real
      // Authenticode blob from the OpenJS Foundation.
      const node = process.execPath;
      const r = peSignatureState(node);
      expect(
        r.state,
        `${node} is an embedded-signed binary and the reader called it ${r.state}. ` +
          'Every "unsigned" this gate reports is therefore worthless.',
      ).toBe('signed');
      expect(r.certificateBytes).toBeGreaterThan(0);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'does NOT claim a catalog-signed file is signed — the documented limit',
    () => {
      // notepad.exe is Valid/Catalog to Get-AuthenticodeSignature and carries no
      // embedded blob. Written down as a LIMIT rather than found later: this
      // reader answers "did signtool write into this file", not "does Windows
      // trust it". RigRun's artefacts are embedded-signed or unsigned, so the
      // distinction never bites here — but nobody may generalise the function.
      // Built with path.join from %SystemRoot%, not written as a literal. A
      // backslash path inside a JS string is a minefield, and this line proved it:
      // the first draft read 'C:\Windows\System32\notepad.exe', in which \W, \S and
      // \n are escape sequences — the last one a REAL NEWLINE. The early `return`
      // that used to sit under it turned that into a silent PASS, which is the
      // vacuous gate this file is written against, inside this file.
      const notepad = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'notepad.exe');
      expect(
        existsSync(notepad),
        `no notepad.exe at ${notepad} to use as the catalog control`,
      ).toBe(true);
      expect(peSignatureState(notepad).state).toBe('unsigned');
    },
  );
});

describe('P0-187 intent is read from a credential, never from a hash algorithm', () => {
  it('an unconfigured build claims UNSIGNED', () => {
    const intent = windowsSigningIntent({}, UNSIGNED_CONFIG);
    expect(intent.signing).toBe(false);
    expect(intent.reason).toMatch(/no certificate is configured/i);
  });

  it('signingHashAlgorithms alone is NOT a claim to have signed', () => {
    // This is the precise error that put "Signed Windows installer / LIVE" into
    // docs/compliance/CLAIMS-EVIDENCE.md and COMPLIANT on STIG APSC-DV-000650.
    // `signingHashAlgorithms` selects a digest IF signing happens; it does not
    // cause signing. Both grades were corrected on 2026-08-25 and this is the
    // mechanism that stops the reasoning returning.
    expect(windowsSigningIntent({}, UNSIGNED_CONFIG).signing).toBe(false);
  });

  it('CSC_LINK is a claim to have signed', () => {
    expect(windowsSigningIntent({ CSC_LINK: 'base64pfx' }, UNSIGNED_CONFIG).signing).toBe(true);
    expect(windowsSigningIntent({ WIN_CSC_LINK: 'base64pfx' }, UNSIGNED_CONFIG).signing).toBe(true);
  });

  it('an empty or whitespace secret is not a certificate', () => {
    // release.yml forwards `CSC_LINK: ${{ secrets.CSC_LINK }}`, which resolves
    // to the EMPTY STRING when the secret does not exist. If that counted as
    // intent, every unsigned $0 release would fail this gate and the item would
    // have traded one false statement for a blocked pipeline.
    expect(windowsSigningIntent({ CSC_LINK: '' }, UNSIGNED_CONFIG).signing).toBe(false);
    expect(windowsSigningIntent({ CSC_LINK: '   ' }, UNSIGNED_CONFIG).signing).toBe(false);
  });

  it('a certificateFile or a custom sign hook in the config is a claim too', () => {
    expect(
      windowsSigningIntent({}, { signtoolOptions: { certificateFile: 'cert.pfx' } }).signing,
    ).toBe(true);
    expect(
      windowsSigningIntent({}, { signtoolOptions: { sign: './scripts/sign-windows.js' } }).signing,
    ).toBe(true);
    expect(windowsSigningIntent({}, { azureSignOptions: { endpoint: 'x' } }).signing).toBe(true);
  });
});

describe('P0-187 the verdict fails when the claim and the files disagree', () => {
  const unsignedFile = () => writeTemp('app.exe', makePe());
  const signedFile = () => writeTemp('app.exe', makePe({ certificateBytes: 9000 }));

  function assess(intentSigning: boolean, files: string[]) {
    return assessSigningState({
      intent: intentSigning
        ? { signing: true, reason: 'CSC_LINK is set' }
        : { signing: false, reason: 'no certificate is configured' },
      artefacts: files.map((p, i) => ({ path: p, label: `artefact-${i}` })),
      expectedCount: files.length,
    });
  }

  // CONTRACT CHANGED ON PURPOSE — FINISH.md P0-243. This case used to be
  // `ok: true`. An honest unsigned build is honest, but it is not CHECKED: no
  // certificate existed, so the signed branch of this gate never ran and it has
  // no evidence that signing works. `Get-AuthenticodeSignature` returns
  // NotSigned for every artefact this project has ever produced, and answering
  // "clean" to that is the rounded truth the row is about. Exit 2.
  it('reports an honest unsigned build as COULD NOT CHECK, not as clean', () => {
    const v = assess(false, [unsignedFile(), unsignedFile(), unsignedFile()]);
    expect(v.exitCode, 'an unsigned build must never come back 0 or 1').toBe(2);
    expect(v.ok).toBe(false);
    expect(v.failures, 'unsigned is not an accusation — it must not be a failure').toHaveLength(0);
    expect(v.blockers.join('\n')).toMatch(/NO CERTIFICATE was available to this build/);
    const said = v.lines.join('\n');
    expect(said, 'the build did not state that it produced unsigned artefacts').toMatch(
      /producing UNSIGNED artefacts/,
    );
    expect(said, 'the reason is missing, so "unsigned" reads as a fault rather than a decision')
      .toMatch(/no certificate is configured/);
    expect(said).toMatch(/SmartScreen/);
    expect(said, 'an unsigned build must not print the signed build"s reassurance').not.toMatch(
      /all carry an embedded certificate/,
    );
  });

  it('FAILS a build that claims it signed and did not — the reported defect', () => {
    const v = assess(true, [unsignedFile(), unsignedFile(), unsignedFile()]);
    expect(v.ok).toBe(false);
    expect(v.failures).toHaveLength(3);
    expect(v.failures.join('\n')).toMatch(/UNSIGNED and this build said it was signing it/);
  });

  it('FAILS a build whose artefacts are signed and that never asked for it', () => {
    // The other direction, and not hypothetical: a stale artefact from another
    // run, or something outside the build touching the files. An unexplained
    // signature is an artefact whose provenance the build cannot account for.
    const v = assess(false, [signedFile()]);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toMatch(/IS SIGNED and this build did not ask for that/);
  });

  it('PASSES a build that claimed to sign and did', () => {
    const v = assess(true, [signedFile(), signedFile()]);
    expect(v.ok).toBe(true);
    expect(v.lines.join('\n')).toMatch(/signtool verify \/pa/);
  });

  // CONTRACT CHANGED ON PURPOSE — FINISH.md P0-243. An unreadable file is the
  // literal definition of exit 2: the gate's input did not resolve to something
  // it could read, so it has no opinion. Calling it a failure told the build its
  // artefact was bad when what was actually bad was the gate's reach — the
  // spec-gate mistake of Wave 37, in a smaller place.
  it('reports a file it could not read as COULD NOT CHECK, in either intent', () => {
    const junk = writeTemp('junk.exe', Buffer.alloc(4096, 0x41));
    for (const claim of [true, false]) {
      const v = assess(claim, [junk]);
      expect(v.ok, `intent=${claim} accepted an unreadable artefact`).toBe(false);
      expect(v.exitCode, `intent=${claim} called an unknown a defect in the build`).toBe(2);
      expect(v.failures).toHaveLength(0);
      expect(v.blockers.join('\n')).toMatch(/signature state is UNKNOWN/);
    }
  });

  it('reports an unexpected file count as COULD NOT CHECK', () => {
    // THE ANTI-VACUOUS CLAUSE. A gate that examined nothing must not be able to
    // look the same as a clean build. It is exit 2 rather than 1 because the
    // gate is the thing that miscounted.
    const v = assessSigningState({
      intent: { signing: false, reason: 'no certificate is configured' },
      artefacts: [],
      expectedCount: 3,
    });
    expect(v.ok).toBe(false);
    expect(v.exitCode).toBe(2);
    expect(v.inspected).toBe(0);
    expect(v.blockers.join('\n')).toMatch(/inspected 0 file\(s\) and expected 3/);
  });

  // ------------------------------------------------------------------------
  // P0-243: A CONTRADICTION OUTRANKS AN UNKNOWN.
  // ------------------------------------------------------------------------
  it('reports a claim/artefact contradiction as 1 even when a blocker is also present', () => {
    // intent says signed; one artefact is signed, one is unreadable. The
    // unreadable one is a blocker, but the build ALSO contradicted itself, and
    // softening that into "could not check" is how a real break hides behind an
    // unknown.
    const junk = writeTemp('junk.exe', Buffer.alloc(4096, 0x41));
    const v = assess(true, [unsignedFile(), junk]);
    expect(v.exitCode).toBe(1);
    expect(v.failures.join('\n')).toMatch(/UNSIGNED and this build said it was signing it/);
    expect(v.blockers.join('\n')).toMatch(/signature state is UNKNOWN/);
  });

  it('is the ONLY shape that returns 0: a certificate, and every artefact signed', () => {
    const v = assess(true, [signedFile(), signedFile(), signedFile()]);
    expect(v.exitCode).toBe(0);
    expect(v.ok).toBe(true);
    expect(v.blockers).toHaveLength(0);
    expect(v.failures).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P0-243 — `--dir` HAS NO INSTALLER, AND THAT IS NOT A DEFECT
// ---------------------------------------------------------------------------
describe('P0-243 the expectation comes from the run, not from the config', () => {
  it('an installer run owes three artefacts', () => {
    const e = windowsArtefactExpectation({ windowsPacked: true, targetNames: ['nsis'] });
    expect(e.expectInstaller).toBe(true);
    expect(e.minimum).toBe(3);
    expect(e.minimum, 'MIN_WINDOWS_ARTEFACTS and this must not drift apart').toBe(
      MIN_WINDOWS_ARTEFACTS,
    );
  });

  it('a dir-only run owes TWO, because --dir builds no installer by definition', () => {
    // THE DEFECT. The hook demanded three unconditionally and threw on two,
    // which accused every local `--dir` pack of a shortfall it did not have.
    const e = windowsArtefactExpectation({ windowsPacked: true, targetNames: [] });
    expect(e.expectInstaller).toBe(false);
    expect(e.minimum).toBe(2);
  });

  it('an EMPTY target list is dir, not unknown — a real pack proved it', () => {
    // I read targetFactory.js:80 (`new NoOpTarget('dir')`) and expected the
    // inner map to read {'dir' => NoOpTarget}. A real
    // `npx electron-builder --win --dir` on 2026-09-13 reported NO target names
    // at all, because winPackager.js:64-66 `continue`s past DIR_TARGET without
    // calling the mapper. Windows never reaches createCommonTarget.
    const explicitDir = windowsArtefactExpectation({ windowsPacked: true, targetNames: ['dir'] });
    const emptyFromRealPack = windowsArtefactExpectation({ windowsPacked: true, targetNames: [] });
    expect(emptyFromRealPack.minimum).toBe(explicitDir.minimum);
    expect(emptyFromRealPack.expectInstaller).toBe(explicitDir.expectInstaller);
  });

  it('NO Windows platform at all is an UNKNOWN, and licenses no count', () => {
    // The distinction empty-vs-absent is the whole reason windowsPacked exists.
    // "Assume dir" here would let a malformed build result look like a tidy
    // two-artefact pack.
    const e = windowsArtefactExpectation({ windowsPacked: false, targetNames: [] });
    expect(e.minimum).toBe(0);
    expect(e.reason).toMatch(/unknown/);
  });

  it('reads win from the run even when other platforms are present', () => {
    const map = new Map<{ buildConfigurationKey: string }, Map<string, unknown>>([
      [{ buildConfigurationKey: 'linux' }, new Map([['appimage', {}]])],
      [{ buildConfigurationKey: 'win' }, new Map([['nsis', {}]])],
    ]);
    const r = windowsTargetNames(map);
    expect(r.windowsPacked).toBe(true);
    expect(r.targetNames).toEqual(['nsis']);
  });

  it('does not invent a Windows pack from a run that had none', () => {
    const map = new Map<{ buildConfigurationKey: string }, Map<string, unknown>>([
      [{ buildConfigurationKey: 'linux' }, new Map([['appimage', {}]])],
    ]);
    expect(windowsTargetNames(map).windowsPacked).toBe(false);
    expect(windowsTargetNames(undefined).windowsPacked).toBe(false);
  });
});

describe('P0-187 the artefact list covers what the four log lines name', () => {
  it('names the app exe, the bundled backend and the installer', () => {
    const list = windowsArtefacts({
      outDir: path.join('X:', 'out'),
      artifactPaths: [
        path.join('X:', 'out', 'RigRun-0.2.0-win-x64.exe'),
        path.join('X:', 'out', 'RigRun-0.2.0-win-x64.exe.blockmap'),
        path.join('X:', 'out', 'latest.yml'),
      ],
    });
    const joined = list.map((a) => a.path).join('|');
    expect(list).toHaveLength(3);
    expect(joined).toMatch(/win-unpacked[\\/]RigRun\.exe/);
    expect(joined).toMatch(/win-unpacked[\\/]resources[\\/]backend[\\/]rigrun-server\.exe/);
    expect(joined).toMatch(/RigRun-0\.2\.0-win-x64\.exe$/m);
    // .blockmap and latest.yml are not executables and must not be counted as
    // artefacts to inspect; counting them would make the census pass while the
    // installer went unchecked.
    expect(joined).not.toMatch(/blockmap/);
    expect(joined).not.toMatch(/latest\.yml/);
  });

  it('falls SHORT of the minimum when no installer was produced', () => {
    const list = windowsArtefacts({ outDir: path.join('X:', 'out'), artifactPaths: [] });
    expect(list).toHaveLength(2);
    // The hook refuses below MIN_WINDOWS_ARTEFACTS; this is the input that trips
    // it, and the case where a Windows pack produced no installer at all.
  });
});

describe('P0-187 the gate is actually wired into the build', () => {
  // THE HALF THAT IS NOT ABOUT LOGIC. This repository's dominant defect is a
  // fully-built feature whose halves were never joined, and a signing gate that
  // electron-builder never calls is exactly that shape — it would pass every
  // test above for the life of the product.
  //
  // What can be established from here, and what cannot, stated plainly:
  //   CAN   electron-builder.yml declares the hook, at the hook key that runs
  //         unconditionally after signing;
  //   CAN   the declared path resolves to a FUNCTION through the same steps
  //         app-builder-lib uses (resolve.js: named export, else `default`,
  //         else the module), so a wrong export shape is caught here and not in
  //         a 20-minute release job;
  //   CANNOT that electron-builder invokes it on a real pack. Only a packaged
  //         run settles that, and packaged runs on this project are serialised.

  const ymlPath = path.join(REPO, 'electron-builder.yml');
  const yml = readFileSync(ymlPath, 'utf8');

  it('declares afterAllArtifactBuild, not afterPack or afterSign', () => {
    expect(
      yml,
      'electron-builder.yml does not declare the signing-state hook, so nothing runs it',
    ).toMatch(/^afterAllArtifactBuild:\s*scripts\/after-all-artifact-build\.js\s*$/m);

    // Placement is load-bearing and the two alternatives are BOTH broken:
    // afterPack runs before signing (platformPackager.js:246 vs :256) and
    // afterSign runs only when signing happened (platformPackager.js:333), i.e.
    // never on the unsigned build this gate exists to describe.
    expect(yml).not.toMatch(/^afterPack:\s*scripts\/after-all-artifact-build\.js/m);
    expect(yml).not.toMatch(/^afterSign:\s*scripts\/after-all-artifact-build\.js/m);
  });

  it('is NOT hung off an npm script, which the release lane never runs', () => {
    // .github/workflows/release.yml:372 packages with a bare
    // `npx electron-builder --"$TARGET" --publish never` and never executes
    // dist:win, so a package.json guard is invisible to the only lane that
    // builds what users download. Same reasoning as beforePack/afterPack above
    // it in the same file.
    const pkg = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const scripts = Object.values(pkg.scripts ?? {}).join(' ');
    expect(
      scripts,
      'the signing gate is reachable only through an npm script, which release.yml bypasses',
    ).not.toContain('after-all-artifact-build');
  });

  it('resolves to a function the way app-builder-lib resolves it', () => {
    // app-builder-lib/out/util/resolve.js:34-40 — named export, else
    // `m.default || m`, with `m` from a plain require().
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const m = require(path.join(REPO, 'scripts', 'after-all-artifact-build.js'));
    const resolved = m.afterAllArtifactBuild ?? m.default ?? m;
    expect(typeof resolved, 'the hook module does not resolve to a callable').toBe('function');
    expect(m.MIN_WINDOWS_ARTEFACTS).toBe(3);
  });

  it('does nothing on a non-Windows pack, so it can never block a $0 release', async () => {
    // P0-119 removed the macOS leg precisely because a fail-closed mac gate
    // would have blocked Windows and Linux too. This hook must not reintroduce
    // that, so a mac or linux pack is reported-and-returned, never judged.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const hook = require(path.join(REPO, 'scripts', 'after-all-artifact-build.js')).default;
    for (const key of ['mac', 'linux']) {
      await expect(
        hook({
          outDir: path.join(REPO, 'release'),
          artifactPaths: [],
          configuration: {},
          platformToTargets: new Map([[{ buildConfigurationKey: key }, new Map()]]),
        }),
      ).resolves.toBeUndefined();
    }
  });

  // skipIf, not an early return: a bare `return` inside a test body reports as a
  // PASS, and "passed because it found nothing to look at" is the failure this
  // whole file is written against.
  // THIS TEST USED TO ASSERT THE DEFECT — FINISH.md P0-243.
  //
  // Verbatim, it demanded `.rejects.toThrow(/at least 3 are expected/)` against
  // a build result with an EMPTY Windows target map and no artifactPaths, which
  // is precisely the shape a real `npx electron-builder --win --dir` produces.
  // So the suite certified that a legitimate `--dir` pack must fail. The row is
  // right: a `--dir` build has no installer, and "there is nothing here to
  // check" is exit 2, not "your code is wrong".
  // HERMETIC, AND THAT IS A CORRECTION TO MY OWN FIRST DRAFT. These two drove
  // the hook against the REAL `release/` directory, which meant a plain
  // `vitest run` OVERWROTE `release/signing-verdict.json` with a verdict about a
  // build that never happened — and `node .github/scripts/check-signing.mjs`
  // then reported exit 1 on an artefact nothing was wrong with. A test that
  // rewrites the production artefact it is auditing is the same class of defect
  // as the row itself: a confident statement standing in for an unknown.
  //
  // They now build a throwaway release tree with synthetic PE headers, so they
  // also stop being skipped in a fresh clone, which is the other half of the
  // trade the old `skipIf` was making.
  function fakeReleaseDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-pack-'));
    const backend = path.join(dir, 'win-unpacked', 'resources', 'backend');
    mkdirSync(backend, { recursive: true });
    writeFileSync(path.join(dir, 'win-unpacked', 'RigRun.exe'), makePe());
    writeFileSync(path.join(backend, 'rigrun-server.exe'), makePe());
    return dir;
  }

  it(
    'a --dir pack is COULD NOT CHECK, not a failure — and it writes a verdict saying so',
    async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const hook = require(path.join(REPO, 'scripts', 'after-all-artifact-build.js')).default;
      const outDir = fakeReleaseDir();
      const verdictPath = path.join(outDir, 'signing-verdict.json');

      await expect(
        hook({
          outDir,
          artifactPaths: [], // --dir: no installer, and that is correct
          configuration: { win: UNSIGNED_CONFIG },
          platformToTargets: new Map([[{ buildConfigurationKey: 'win' }, new Map()]]),
        }),
        'a --dir pack must not be stopped by a gate that wanted an installer it never asked for',
      ).resolves.toBeUndefined();

      const verdict = JSON.parse(readFileSync(verdictPath, 'utf8'));
      expect(verdict.exitCode, 'a --dir pack must not report itself clean either').toBe(2);
      expect(verdict.failures).toHaveLength(0);
      expect(verdict.blockers.join('\n')).toMatch(/NO INSTALLER was produced by this run/);
      expect(verdict.expectation.minimum).toBe(2);
    },
  );

  it(
    'an INSTALLER pack that produced no installer is still a failure',
    async () => {
      // The other side of the same edit. `--dir` is excused because it asked for
      // no installer; a run that DID ask and produced none is a real shortfall
      // and must stay exit 1. Removing the shortfall check entirely would have
      // been the easy fix and the wrong one.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const hook = require(path.join(REPO, 'scripts', 'after-all-artifact-build.js')).default;
      await expect(
        hook({
          outDir: fakeReleaseDir(),
          artifactPaths: [],
          configuration: { win: UNSIGNED_CONFIG },
          platformToTargets: new Map([
            [{ buildConfigurationKey: 'win' }, new Map([['nsis', {}]])],
          ]),
        }),
      ).rejects.toThrow(/3 are expected/);
    },
  );
});

// ---------------------------------------------------------------------------
// FINISH.md P0-243 — THREE EXIT CODES, AND THEY ARE REAL EXIT CODES
// ---------------------------------------------------------------------------
//
// The hook can only throw or not throw. `.github/scripts/check-signing.mjs` is
// the half that turns its verdict into 0 / 1 / 2, so these spawn it for real and
// read `status`. A gate whose exit code is only ever asserted from its own
// source is the thing this row exists about.
//
// The signatures here are synthetic PE headers, and that is sound BECAUSE the
// parser they exercise is pinned against reality elsewhere in this file: three
// positive-control tests read `node.exe`, a real RigRun artefact and
// `notepad.exe` and agree with `Get-AuthenticodeSignature` on all three.
// Separately, on 2026-09-13 the whole chain was driven end to end against a
// genuinely Authenticode-signed copy of `rigrun-server.exe` (self-signed
// throwaway certificate, `Set-AuthenticodeSignature`, confirmed
// `SignatureType: Authenticode` by the cmdlet): the gate exited 0 on it, exited
// 1 when one artefact was replaced with its unsigned original, and exited 0
// again when the signed copy was restored.
describe('P0-243 the standalone gate exits 0, 1 and 2 for real', () => {
  const GATE = path.resolve(REPO, '..', '.github', 'scripts', 'check-signing.mjs');

  function fixture(opts: {
    signed: boolean;
    intentSigning: boolean;
    exitCode: 0 | 1 | 2;
    blockers?: string[];
    failures?: string[];
  }): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-signing-gate-'));
    const unpacked = path.join(dir, 'win-unpacked');
    const backend = path.join(unpacked, 'resources', 'backend');
    mkdirSync(backend, { recursive: true });
    const bytes = makePe(opts.signed ? { certificateBytes: 4096 } : {});
    const artefacts = [
      { path: path.join(unpacked, 'RigRun.exe'), label: 'RigRun.exe (the app)' },
      { path: path.join(backend, 'rigrun-server.exe'), label: 'rigrun-server.exe (the backend)' },
    ];
    for (const a of artefacts) writeFileSync(a.path, bytes);
    writeFileSync(
      path.join(dir, 'signing-verdict.json'),
      JSON.stringify({
        schema: 'rigrun.signing-verdict/1',
        writtenAt: new Date().toISOString(),
        exitCode: opts.exitCode,
        intent: { signing: opts.intentSigning, reason: 'fixture' },
        windowsPacked: true,
        targetNames: ['nsis'],
        expectation: { expectInstaller: true, minimum: 3, reason: 'fixture' },
        inspected: artefacts.length,
        artefacts,
        lines: [],
        failures: opts.failures ?? [],
        blockers: opts.blockers ?? [],
      }),
    );
    return dir;
  }

  function runGate(dir: string) {
    return spawnSync(process.execPath, [GATE, '--release-dir', dir], { encoding: 'utf8' });
  }

  it('exits 0 only when a certificate was supplied AND every artefact is signed', () => {
    const r = runGate(fixture({ signed: true, intentSigning: true, exitCode: 0 }));
    expect(r.stdout, r.stdout).toMatch(/CLEAN — exit 0/);
    expect(r.status).toBe(0);
  });

  it('exits 1 when the build supplied a certificate and an artefact carries none', () => {
    // THE LAUNCH-BLOCKING DIRECTION. electron-builder logs "signing with
    // signtool.exe" before it looks for a certificate, so the log cannot tell
    // these apart and the file must.
    const r = runGate(fixture({ signed: false, intentSigning: true, exitCode: 0 }));
    expect(r.stdout, r.stdout).toMatch(/FAILED — exit 1/);
    expect(r.stdout).toMatch(/A log line saying it signed is not a signature/);
    expect(r.status).toBe(1);
  });

  it('exits 2 when no certificate existed — never 0', () => {
    const r = runGate(
      fixture({
        signed: false,
        intentSigning: false,
        exitCode: 2,
        blockers: ['NO CERTIFICATE was available to this build'],
      }),
    );
    expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
    expect(r.status).toBe(2);
  });

  it('exits 2 when there is no verdict at all — the hook never ran', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-signing-gate-'));
    const r = runGate(dir);
    expect(r.stdout, r.stdout).toMatch(/no signing verdict at/);
    expect(r.status, 'a missing input is not a clean build and not a broken one').toBe(2);
  });

  it('exits 2 when an artefact named in the verdict is gone', () => {
    const dir = fixture({ signed: true, intentSigning: true, exitCode: 0 });
    rmSync(path.join(dir, 'win-unpacked', 'RigRun.exe'));
    const r = runGate(dir);
    expect(r.stdout, r.stdout).toMatch(/is named in the verdict and is not on disk/);
    expect(r.status).toBe(2);
  });

  it('re-reads the artefacts rather than believing the verdict', () => {
    // The verdict claims exit 0 and a signed build. The files say otherwise.
    // A gate that trusted the JSON would print a tick over unsigned artefacts,
    // which is the same mistake as trusting electron-builder's log.
    const dir = fixture({ signed: false, intentSigning: true, exitCode: 0 });
    const r = runGate(dir);
    expect(r.status, 'the gate believed a verdict instead of reading the files').toBe(1);
  });

  it('refuses a verdict whose schema it does not recognise', () => {
    const dir = fixture({ signed: true, intentSigning: true, exitCode: 0 });
    const p = path.join(dir, 'signing-verdict.json');
    const v = JSON.parse(readFileSync(p, 'utf8'));
    v.schema = 'something.else/9';
    writeFileSync(p, JSON.stringify(v));
    const r = runGate(dir);
    expect(r.stdout, r.stdout).toMatch(/does not declare schema rigrun\.signing-verdict\/1/);
    expect(r.status).toBe(2);
  });
});
