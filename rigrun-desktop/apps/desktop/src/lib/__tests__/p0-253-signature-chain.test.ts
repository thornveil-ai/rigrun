// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-253 — blob-exists is not chain-validates.
 * FINISH.md P0-252 — a signing gate that can degrade into a permanently-green
 *                    step that checks nothing.
 *
 * WHY THE EXPENSIVE FIXTURES ARE WORTH IT. `signing-state-gate.test.ts` proves
 * the PE reader tells a certificate table from an empty one, mostly against
 * headers it wrote itself. That is the right test for that reader and it cannot
 * reach the question this file is about, because the answer to "does Windows
 * trust this" lives in the local trust store and nothing synthetic can stand in
 * for it.
 *
 * So these fixtures are REAL signed binaries: copies of `node.exe`, which
 * carries an Authenticode signature from the OpenJS Foundation chaining to a
 * root Windows already trusts. That is what makes the clean branch executable at
 * all — and the clean branch of a signing gate had never once executed on this
 * project. Getting there any other way means installing a test root, which pops
 * an interactive modal on the owner's desktop; 46H tried and correctly killed
 * it. **Nothing here adds anything to a certificate store.**
 *
 * THE MEASUREMENT THAT SETTLES THE ROW, taken 2026-09-13 before any of this was
 * written. One byte flipped deep inside a copy of node.exe, certificate table
 * untouched:
 *
 *   scripts/signing-state.js   signed, 15872-byte certificate table   -> exit 0
 *   Get-AuthenticodeSignature  HashMismatch / Authenticode            -> refused
 *   signtool verify /pa        exit 1
 *
 * The existing gate calls that artefact CLEAN. That is P0-253 stated as a
 * reproduction rather than as a worry.
 *
 * The copies are made ONCE and hard-linked into each fixture, because node.exe
 * is 91 MB and the signature covers every byte of it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  readSync,
  writeSync,
  copyFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../../../..');
const REPO_ROOT = path.resolve(REPO, '..');
const CHAIN_GATE = path.join(REPO_ROOT, '.github', 'scripts', 'check-signature-chain.mjs');
const SIGNING_GATE = path.join(REPO_ROOT, '.github', 'scripts', 'check-signing.mjs');
const RELEASE_YML = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const onWindows = process.platform === 'win32';

// ---------------------------------------------------------------------------
// P0-252 — the release lane cannot render a broken gate as a tick.
//
// These read source and cost nothing, so they run everywhere.
// ---------------------------------------------------------------------------
describe('P0-252 a gate that cannot run does not read as green', () => {
  const yml = readFileSync(RELEASE_YML, 'utf8');

  it('the signing steps do NOT use continue-on-error', () => {
    // continue-on-error is ONE BOOLEAN over THREE outcomes. It was correct for
    // exit 2 — the normal state of the $0 lane — and it rendered exit 1 green by
    // the same stroke. `release/signing-verdict.json` is gitignored, so the gate
    // depends on the pack hook having run in the same job; an ordinary
    // artefact-upload refactor that splits packing from verification makes it
    // exit 2 forever, reported as a pass.
    const block = yml.slice(yml.indexOf('GATE 2c.'), yml.indexOf('GATE 3.'));
    expect(block.length, 'GATE 2c/2d not found in release.yml').toBeGreaterThan(200);
    // The KEY, not the word: the block explains at length why the key was
    // removed, and a prose match would fail on its own rationale.
    expect(
      block,
      'continue-on-error is back on a signing step: exit 1 and exit 2 are green again (P0-252)',
    ).not.toMatch(/^\s*continue-on-error\s*:/m);
  });

  it('both signing steps map exit 2 to a warning and everything else to a job failure', () => {
    const block = yml.slice(yml.indexOf('GATE 2c.'), yml.indexOf('GATE 3.'));
    // Two `case` statements, one per gate, each with a soft 2 and a hard default.
    expect(block.match(/2\) echo "::warning::/g) ?? []).toHaveLength(2);
    expect(block.match(/\*\) echo "::error::[^"]*"; exit 1 ;;/g) ?? []).toHaveLength(2);
  });

  it('the release lane asserts a verdict is owed', () => {
    expect(
      yml,
      'RIGRUN_REQUIRE_SIGNING_VERDICT is what turns "the hook never ran" into a failure',
    ).toMatch(/RIGRUN_REQUIRE_SIGNING_VERDICT:\s*'1'/);
  });

  it('GATE 2c no longer exits 0 over an artefact it has not checked', () => {
    // THE RECONCILIATION. 2c used to print what the build produced and `exit 0`
    // whenever CSC_LINK was empty — a green tick over files it had just watched
    // come back NotSigned — while 2d stated the same fact beside it as exit 2.
    // Two gates, one fact, two voices, and the reassuring one had checked less.
    const block = yml.slice(yml.indexOf('GATE 2c.'), yml.indexOf('GATE 2d.'));
    expect(block).not.toMatch(/IsNullOrWhiteSpace\(\$env:CSC_LINK\)/);
    expect(block).toMatch(/check-signature-chain\.mjs/);
  });
});

// ---------------------------------------------------------------------------
// P0-252 — "no certificate" and "no verdict" are different unknowns.
// ---------------------------------------------------------------------------
describe('P0-252 a missing verdict is not the same unknown as a missing certificate', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function scratch(): string {
    const d = mkdtempSync(path.join(tmpdir(), 'rigrun-p0252-'));
    dirs.push(d);
    return d;
  }

  /** A verdict describing an honest unsigned build, with real files behind it. */
  function unsignedVerdict(): string {
    const dir = scratch();
    const unpacked = path.join(dir, 'win-unpacked');
    mkdirSync(unpacked, { recursive: true });
    const notAPe = path.join(unpacked, 'RigRun.exe');
    // A minimal PE with an empty certificate table, so the gate re-reads a real
    // file and finds it unsigned rather than unreadable.
    const buf = Buffer.alloc(4096);
    buf.writeUInt16LE(0x5a4d, 0);
    buf.writeUInt32LE(0x80, 0x3c);
    buf.writeUInt32LE(0x00004550, 0x80);
    buf.writeUInt16LE(0x20b, 0x80 + 24);
    buf.writeUInt32LE(16, 0x80 + 24 + 108);
    writeFileSync(notAPe, buf);
    writeFileSync(
      path.join(dir, 'signing-verdict.json'),
      JSON.stringify({
        schema: 'rigrun.signing-verdict/1',
        writtenAt: new Date().toISOString(),
        exitCode: 2,
        intent: { signing: false, reason: 'no certificate is configured' },
        windowsPacked: true,
        targetNames: ['nsis'],
        expectation: { expectInstaller: true, minimum: 3, reason: 'fixture' },
        inspected: 1,
        artefacts: [{ path: notAPe, label: 'RigRun.exe (the app)' }],
        lines: [],
        failures: [],
        blockers: ['NO CERTIFICATE was available to this build'],
      }),
    );
    return dir;
  }

  function run(dir: string, require: boolean) {
    return spawnSync(process.execPath, [SIGNING_GATE, '--release-dir', dir], {
      encoding: 'utf8',
      env: require
        ? { ...process.env, RIGRUN_REQUIRE_SIGNING_VERDICT: '1' }
        : { ...process.env, RIGRUN_REQUIRE_SIGNING_VERDICT: '' },
    });
  }

  it('without the assertion, a missing verdict is exit 2 — unchanged', () => {
    const r = run(scratch(), false);
    expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
    expect(r.status).toBe(2);
  });

  it('WITH the assertion, a missing verdict is exit 1 — the P0-252 defect', () => {
    // This is the split-jobs refactor: `release/` never crossed the boundary, so
    // the gate has nothing to read. Under `continue-on-error` that was a tick.
    const r = run(scratch(), true);
    expect(r.stdout, r.stdout).toMatch(/FAILED — exit 1/);
    expect(r.stdout).toMatch(/RIGRUN_REQUIRE_SIGNING_VERDICT is set/);
    expect(r.status).toBe(1);
  });

  it('WITH the assertion, a no-certificate verdict is STILL exit 2 — the $0 lane is not a failure', () => {
    // The whole point of the switch: it must separate "nothing to check" from
    // "nothing to read", and never make the settled unsigned posture fatal.
    const r = run(unsignedVerdict(), true);
    expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
    expect(r.stdout).toMatch(/NO CERTIFICATE was available/);
    expect(r.status).toBe(2);
  });

  it('WITH the assertion, a verdict describing files that are gone is exit 1', () => {
    // Same class as a missing verdict, and the same cause: the verdict and the
    // artefacts did not travel together.
    const dir = unsignedVerdict();
    rmSync(path.join(dir, 'win-unpacked', 'RigRun.exe'));
    const r = run(dir, true);
    expect(r.stdout, r.stdout).toMatch(/FAILED — exit 1/);
    expect(r.status).toBe(1);
  });

  it('the same drifted verdict is exit 2 without the assertion', () => {
    const dir = unsignedVerdict();
    rmSync(path.join(dir, 'win-unpacked', 'RigRun.exe'));
    const r = run(dir, false);
    expect(r.status, r.stdout).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// P0-253 — the chain gate, against real Windows trust decisions.
// ---------------------------------------------------------------------------
describe('P0-253 a signature that validates is a different claim from one that exists', () => {
  it('exists as a script at the path release.yml names', () => {
    expect(existsSync(CHAIN_GATE), `${CHAIN_GATE} is missing`).toBe(true);
  });

  it.skipIf(onWindows)('says COULD NOT CHECK rather than nothing when it is not on Windows', () => {
    const r = spawnSync(process.execPath, [CHAIN_GATE], { encoding: 'utf8' });
    expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
    expect(r.status, 'a check that silently does nothing off-Windows is the vacuous class').toBe(2);
  });
});

describe.skipIf(!onWindows)('P0-253 the three exit codes, against a real trust store', () => {
  const dirs: string[] = [];
  let pristine = '';
  let tampered = '';
  let appended = '';
  let stripped = '';

  beforeAll(() => {
    const base = mkdtempSync(path.join(tmpdir(), 'rigrun-p0253-src-'));
    dirs.push(base);
    pristine = path.join(base, 'signed.exe');
    tampered = path.join(base, 'hash-mismatch.exe');
    appended = path.join(base, 'appended.exe');
    stripped = path.join(base, 'unsigned.exe');
    copyFileSync(process.execPath, pristine);
    copyFileSync(process.execPath, tampered);
    copyFileSync(process.execPath, appended);
    copyFileSync(process.execPath, stripped);

    // Zero the security data directory: a real PE that both readers call
    // unsigned, without needing an unsigned binary to be lying around.
    const head = Buffer.alloc(4096);
    const rfd = openSync(stripped, 'r+');
    readSync(rfd, head, 0, 4096, 0);
    const peOffset = head.readUInt32LE(0x3c);
    const optionalHeader = peOffset + 24;
    const magic = head.readUInt16LE(optionalHeader);
    const nRvaOffset = magic === 0x20b ? optionalHeader + 108 : optionalHeader + 92;
    const dirOffset = nRvaOffset + 4 + 4 * 8; // IMAGE_DIRECTORY_ENTRY_SECURITY
    writeSync(rfd, Buffer.alloc(8), 0, 8, dirOffset);
    closeSync(rfd);

    // ONE byte, deep inside the image, leaving the certificate table intact.
    // Authenticode hashes the image; the blob stays present and stops matching.
    const fd = openSync(tampered, 'r+');
    writeSync(fd, Buffer.from('X'), 0, 1, 1_048_576);
    closeSync(fd);

    // Bytes appended AFTER the certificate table. Measured, and not what you
    // would guess: Windows reports NotSigned rather than a hash failure, because
    // the certificate table no longer runs to the end of the file — while the PE
    // reader still sees the table and reports SIGNED.
    const fd2 = openSync(appended, 'a');
    writeSync(fd2, Buffer.from('RIGRUN-TAMPER'));
    closeSync(fd2);
  }, 120_000);

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /**
   * A `--dir`-shaped release directory. Hard links, not copies: the fixture
   * binaries are 91 MB each and the content is what is being verified.
   */
  function releaseDir(app: string, backend: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-p0253-'));
    dirs.push(dir);
    const backendDir = path.join(dir, 'release', 'win-unpacked', 'resources', 'backend');
    mkdirSync(backendDir, { recursive: true });
    linkSync(app, path.join(dir, 'release', 'win-unpacked', 'RigRun.exe'));
    linkSync(backend, path.join(backendDir, 'rigrun-server.exe'));
    writeFileSync(
      path.join(dir, 'release', 'signing-verdict.json'),
      JSON.stringify({
        schema: 'rigrun.signing-verdict/1',
        expectation: {
          expectInstaller: false,
          minimum: 2,
          reason: 'this run built no Windows installer target, which is what `--dir` looks like',
        },
      }),
    );
    return path.join(dir, 'release');
  }

  function run(dir: string) {
    return spawnSync(process.execPath, [CHAIN_GATE, '--release-dir', dir], {
      encoding: 'utf8',
      timeout: 300_000,
    });
  }

  it(
    'exits 0 on artefacts whose signatures actually VALIDATE — the branch that had never run',
    () => {
      const r = run(releaseDir(pristine, pristine));
      expect(r.stdout, r.stdout).toMatch(/CLEAN — exit 0/);
      expect(r.stdout, 'the positive control must be reported, not assumed').toMatch(
        /control:\s+Valid\/Authenticode/,
      );
      expect(r.stdout).toMatch(/Valid\s+Authenticode/);
      expect(r.status).toBe(0);
    },
    300_000,
  );

  it(
    'exits 1 on a blob that does not validate — what check-signing.mjs calls CLEAN',
    () => {
      const r = run(releaseDir(pristine, tampered));
      expect(r.stdout, r.stdout).toMatch(/FAILED — exit 1/);
      expect(r.stdout).toMatch(/HashMismatch/);
      expect(r.stdout).toMatch(/A blob is not a chain/);
      expect(r.status).toBe(1);
    },
    300_000,
  );

  it(
    'and the PE reader calls that same file SIGNED — P0-253 as a reproduction, not a worry',
    async () => {
      const { peSignatureState } = await import('../../../../../scripts/signing-state.js');
      const seen = peSignatureState(tampered);
      expect(
        seen.state,
        'if this ever stops saying "signed", the two gates have converged and this row is closed',
      ).toBe('signed');
      expect(seen.certificateBytes).toBeGreaterThan(0);
    },
    120_000,
  );

  it(
    'reports the two readers DISAGREEING as could-not-check, not as a verdict',
    () => {
      // Appended bytes: PE reader says signed, Windows says NotSigned. Neither
      // answer may be published as if it settled the question.
      const r = run(releaseDir(pristine, appended));
      expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
      expect(r.stdout).toMatch(/certificate table and Windows says NotSigned/);
      expect(r.status).toBe(2);
    },
    300_000,
  );

  it(
    'REFUSES a catalog-signed artefact even though Windows calls it Valid',
    () => {
      // THE CATALOG TRAP, and the fixture found it rather than the prose. The
      // first draft of the unsigned-lane test below copied `notepad.exe` into a
      // temp directory expecting an unsigned file, and got `Valid`/`Catalog`:
      // a catalog signs the HASH, so a byte-identical copy is trusted anywhere
      // on the disk. `Status -eq 'Valid'` alone is therefore NOT the test —
      // a downloaded installer is never catalog-trusted on a stranger's machine,
      // so a Valid/Catalog RigRun artefact means the wrong file was inspected.
      const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-p0253-'));
      dirs.push(dir);
      const backendDir = path.join(dir, 'release', 'win-unpacked', 'resources', 'backend');
      mkdirSync(backendDir, { recursive: true });
      const notepad = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'notepad.exe');
      copyFileSync(notepad, path.join(dir, 'release', 'win-unpacked', 'RigRun.exe'));
      copyFileSync(notepad, path.join(backendDir, 'rigrun-server.exe'));
      writeFileSync(
        path.join(dir, 'release', 'signing-verdict.json'),
        JSON.stringify({
          schema: 'rigrun.signing-verdict/1',
          expectation: { expectInstaller: false, minimum: 2, reason: 'dir pack' },
        }),
      );
      const r = run(path.join(dir, 'release'));
      expect(r.stdout, r.stdout).toMatch(/Valid\s+Catalog/);
      expect(r.stdout).toMatch(/A catalog signature is not an embedded one/);
      expect(r.status, 'Valid alone must never be enough').toBe(1);
    },
    300_000,
  );

  it(
    'exits 2, not 1, when its subject is not a PE image at all',
    () => {
      // Get-AuthenticodeSignature answers `UnknownError` here, which reads
      // exactly like a bad signature and is not one. Calling it exit 1 would
      // tell a release its artefact was untrusted when the gate was pointed at
      // the wrong file.
      const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-p0253-'));
      dirs.push(dir);
      const unpacked = path.join(dir, 'release', 'win-unpacked');
      mkdirSync(unpacked, { recursive: true });
      writeFileSync(path.join(unpacked, 'RigRun.exe'), 'this is not an executable');
      writeFileSync(
        path.join(dir, 'release', 'signing-verdict.json'),
        JSON.stringify({
          schema: 'rigrun.signing-verdict/1',
          expectation: { expectInstaller: false, minimum: 2, reason: 'dir pack' },
        }),
      );
      const r = run(path.join(dir, 'release'));
      expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
      expect(r.stdout).toMatch(/is not a readable PE image/);
      expect(r.status).toBe(2);
    },
    300_000,
  );

  it(
    'exits 2 over an unsigned build, and names every file — the $0 lane',
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-p0253-'));
      dirs.push(dir);
      const backendDir = path.join(dir, 'release', 'win-unpacked', 'resources', 'backend');
      mkdirSync(backendDir, { recursive: true });
      // A REAL, GENUINELY UNSIGNED PE, made by stripping the certificate table
      // out of a copy of node.exe.
      //
      // The first draft copied `notepad.exe` and the test failed, which was the
      // fixture teaching the lesson the gate is about: a byte-identical copy of
      // a catalog-signed file is STILL `Valid` to Windows anywhere on the disk,
      // because a catalog signs the hash, not the location. Stripping the
      // security directory is the only way to get a file both readers agree is
      // unsigned without shipping one.
      linkSync(stripped, path.join(dir, 'release', 'win-unpacked', 'RigRun.exe'));
      linkSync(stripped, path.join(backendDir, 'rigrun-server.exe'));
      writeFileSync(
        path.join(dir, 'release', 'signing-verdict.json'),
        JSON.stringify({
          schema: 'rigrun.signing-verdict/1',
          expectation: { expectInstaller: false, minimum: 2, reason: 'dir pack' },
        }),
      );
      const r = run(path.join(dir, 'release'));
      expect(r.stdout, r.stdout).toMatch(/COULD NOT CHECK — exit 2/);
      expect(r.stdout).toMatch(/no chain to validate/);
      expect(r.status).toBe(2);
    },
    300_000,
  );
});

// ---------------------------------------------------------------------------
// P0-253 — the uninstaller, which nothing had ever looked at.
// ---------------------------------------------------------------------------
describe('P0-253 the uninstaller is reachable, and the comment that said otherwise was wrong', () => {
  const pkgVersion = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
  const installer = path.join(REPO, 'release', `RigRun-${pkgVersion}-win-x64.exe`);

  it('signing-state.js no longer claims the uninstaller cannot be inspected', () => {
    const src = readFileSync(path.join(REPO, 'scripts', 'signing-state.js'), 'utf8');
    expect(
      src,
      'the uninstaller IS extractable — `7z e <installer> -r "Uninstall*.exe"`, measured 2026-09-13',
    ).not.toMatch(/The uninstaller is NOT here and cannot be/);
    expect(src).toMatch(/check-signature-chain\.mjs/);
  });

  it.skipIf(!onWindows || !existsSync(installer))(
    'extracts `Uninstall RigRun.exe` out of a real installer and inspects it',
    async () => {
      // The fourth "signing with signtool.exe" line, and the file Smart App
      // Control blocks when a user tries to REMOVE the app. Measured here at
      // 535,536 bytes, NotSigned, security directory 0/0 — consistent with the
      // rest of the $0 posture, and now stated rather than unexamined.
      const r = spawnSync(process.execPath, [CHAIN_GATE, '--release-dir', path.join(REPO, 'release')], {
        encoding: 'utf8',
        timeout: 600_000,
      });
      const sawUninstaller = /Uninstall[^\n]*extracted from/.test(r.stdout ?? '');
      const sawNo7z = /7-Zip was not found/.test(r.stdout ?? '');
      expect(
        sawUninstaller || sawNo7z,
        `the gate neither inspected an uninstaller nor said why it could not:\n${r.stdout}`,
      ).toBe(true);
      // Whatever happened, it is never reported as a clean sweep.
      expect(r.status, r.stdout).not.toBe(0);
    },
    600_000,
  );
});

// ---------------------------------------------------------------------------
// FINISH.md P0-258 — two gates, one fact, and only one of them can answer it
// ---------------------------------------------------------------------------
//
// P0-253 established that blob-exists is not chain-validates, and closed the
// hole in CI. P0-258 is the part a CI fix cannot reach: a person reading the
// log. `check-signing` exiting 0 CLEAN over a HashMismatch artefact is CORRECT
// — it answers "is there a certificate blob" — but nothing in its output said
// so loudly enough that its green could not be read as "the signature is good".
//
// These are assertions about WORDS, and that is deliberate. The division of
// labour between the two gates is now stated by each of them, on every exit
// path, naming the sibling that answers the other half. Delete the statement
// and this goes red — which is the only way a documentation fix can be held.
describe('P0-258 each signing gate states which question it answered', () => {
  function runGate(gate: string) {
    return spawnSync(process.execPath, [gate, '--release-dir', mkdtempSync(path.join(tmpdir(), 'rigrun-p0258-'))], {
      encoding: 'utf8',
      timeout: 600_000,
    });
  }

  it('check-signing says it answers PRESENCE and does not answer VALIDITY', () => {
    const r = runGate(SIGNING_GATE);
    const outText = r.stdout ?? '';
    expect(outText, outText).toMatch(/\[signing-gate\] answers:/);
    expect(outText, outText).toMatch(/certificate blob/i);
    expect(outText, outText).toMatch(/\[signing-gate\] not answered:/);
    // The exact misreading the row exists to stop.
    expect(outText, outText).toMatch(/HashMismatch artefact passes this gate by design/);
    // And it names the gate that CAN answer it, so a reader is not left to infer one.
    expect(outText, outText).toMatch(/check-signature-chain\.mjs/);
  });

  it('check-signature-chain says it answers VALIDITY and does not answer INTENT', () => {
    const r = runGate(CHAIN_GATE);
    const outText = r.stdout ?? '';
    expect(outText, outText).toMatch(/\[chain-gate\] answers:/);
    expect(outText, outText).toMatch(/does Windows ACCEPT/);
    expect(outText, outText).toMatch(/\[chain-gate\] not answered:/);
    expect(outText, outText).toMatch(/whether the pack intended to sign/);
    expect(outText, outText).toMatch(/check-signing\.mjs/);
  });

  it('the boundary is repeated on the exit path the run actually took', () => {
    // Not only on the happy path. The $0 lane's normal answer is exit 2, and an
    // exit-2 reader is exactly the one at risk of concluding "signing is fine,
    // it just could not check this time".
    for (const gate of [SIGNING_GATE, CHAIN_GATE]) {
      const r = runGate(gate);
      expect(r.status, `${gate}\n${r.stdout}`).toBe(2);
      expect(r.stdout ?? '', r.stdout).toMatch(/Unanswered either way:/);
    }
  });

  it('the release lane prints both answers side by side in its job summary', () => {
    // The log states each half; the summary is where a release reader looks
    // first, and it used to say nothing about the split at all.
    const yml = readFileSync(RELEASE_YML, 'utf8');
    expect(yml).toMatch(/Signing summary/);
    expect(yml).toMatch(/GITHUB_STEP_SUMMARY/);
    // Both verdicts have to reach it, which means both steps have to record one.
    expect(yml).toMatch(/RIGRUN_CHAIN_GATE_CODE/);
    expect(yml).toMatch(/RIGRUN_SIGNING_GATE_CODE/);
  });
});
