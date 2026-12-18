#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOES THE CHAIN VALIDATE? (FINISH.md P0-253)
// ---------------------------------------------------------------------------
//
// `check-signing.mjs` answers ONE question, from any host, with one file read:
// *is there a certificate blob in this PE's security directory.* That is the
// right question for a hook that must run on a Linux packer, and it is what
// P0-243 was about. It is NOT the question a stranger's machine asks.
//
// The two answers differ exactly where it matters. A signature from a revoked,
// expired, self-signed or untrusted certificate carries a blob — `check-signing`
// says SIGNED — and SmartScreen still blocks the download, and Smart App Control
// still refuses to run it with no "Run anyway". *Presence is not validity*, and
// until this file existed nobody on this project had ever run `signtool verify
// /pa`, or asked for `Status -eq 'Valid'`, on a RigRun artefact.
//
// THREE EXIT CODES, AND 2 IS THE HONEST LOCAL ANSWER:
//
//   0  every artefact carries an EMBEDDED Authenticode signature that VALIDATES
//      against a trusted chain on this machine.
//   1  checked, and wrong: an artefact carries a blob that does not validate, or
//      a certificate was supplied to the build and an artefact carries nothing.
//   2  COULD NOT CHECK: not on Windows; no verifier available; no artefacts; or
//      — the normal state of the $0 lane — nothing carries an embedded signature
//      at all, so there is no chain to validate.
//
// WHY IT DOES NOT TRY TO MANUFACTURE A LOCAL PASS. Getting `Valid` on a
// self-signed test certificate requires installing a root, which pops an
// interactive modal on the owner's desktop; 46H tried it, it blocked 120 s, and
// killing it was the correct call. **Never add anything to a certificate store
// from an agent.** So on the $0 workstation this gate exits 2 and says why,
// rather than inventing a certificate in order to have something to pass.
//
// WHY IT TESTS ITSELF FIRST. A gate whose only observed output is "everything is
// unsigned" is indistinguishable from a gate that cannot see signatures at all —
// the vacuous-gate class this project has shipped three times. So before it
// reports anything about RigRun it validates a POSITIVE CONTROL: `node.exe`,
// which is the interpreter already running this file, is signed by the OpenJS
// Foundation and chains to a root Windows already trusts. If the control does
// not come back Valid, this gate has no demonstrated ability to recognise a good
// signature and says so (2) instead of reporting a clean sweep of negatives.
//
// THE CATALOG TRAP, written down because it is counter-intuitive and was
// measured: `C:\Windows\System32\notepad.exe` is `Valid` with an EMPTY security
// directory, because Windows trusts it through a catalog file rather than an
// embedded blob. `Status -eq 'Valid'` alone is therefore NOT the test — a
// downloaded installer is never catalog-signed, so a `Valid`/`Catalog` result on
// a RigRun artefact would mean the wrong file was inspected. Both the status and
// the SignatureType are asserted.
//
// THE UNINSTALLER (FINISH.md P0-253, the "related gap"). `Uninstall RigRun.exe`
// is the fourth file electron-builder submits to signtool and the only one that
// does not exist on disk after a pack: NSIS compiles it INTO the installer. It
// is therefore the one artefact nobody had ever looked at, while being the one
// Smart App Control blocks when a user tries to remove the app. This gate
// extracts it from the NSIS archive with 7-Zip (preinstalled on the GitHub
// Windows runners; `C:\Program Files\7-Zip\7z.exe` locally) and inspects it with
// everything else. No 7-Zip is a BLOCKER, not a pass.
//
// Usage:
//   node .github/scripts/check-signature-chain.mjs
//   node .github/scripts/check-signature-chain.mjs --release-dir <path>

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const require_ = createRequire(import.meta.url);
const SIGNING_STATE = join(repoRoot, 'rigrun-desktop', 'scripts', 'signing-state.js');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const releaseDir = resolve(arg('--release-dir', join(repoRoot, 'rigrun-desktop', 'release')));

const out = (s = '') => console.log(s);

// ---------------------------------------------------------------------------
// FINISH.md P0-258 — A GATE'S GREEN STATES WHICH QUESTION IT ANSWERED
// ---------------------------------------------------------------------------
//
// The sibling of the banner in check-signing.mjs, and it needs one for the same
// reason from the opposite side. This gate asks Windows whether it accepts a
// signature — which is the stronger question, and precisely because of that a
// reader can take its green as "signing is fine, end to end". It is not:
//
//   - it says nothing about whether the pack INTENDED to sign, so a lane that
//     silently stopped passing a certificate and then produced no artefacts at
//     all does not fail here;
//   - it only ever sees the files that exist. check-signing.mjs is the one that
//     re-reads the pack's own recorded verdict and catches the disagreement.
//
// Two gates, one fact, and only one of them can answer each half. Both now say
// which half, on every exit path.
const ANSWERS = 'does Windows ACCEPT each artefact\'s Authenticode signature (chain, trust, revocation, tamper)';
const DOES_NOT_ANSWER =
  'whether the pack intended to sign, or whether the artefacts present are the ones it built. ' +
  'A lane that produced no artefact at all is exit 2 here, not exit 1.';
const OTHER_GATE =
  '.github/scripts/check-signing.mjs (release.yml GATE 2d) answers that one, from the pack\'s recorded verdict.';

out(`[chain-gate] answers:      ${ANSWERS}`);
out(`[chain-gate] not answered: ${DOES_NOT_ANSWER}`);
out(`[chain-gate]               ${OTHER_GATE}`);

/** exit 2 — could not check. Never collapses into 0 and never into 1. */
function cannotCheck(lines) {
  out('[chain-gate] COULD NOT CHECK — exit 2.');
  for (const l of lines) out(`  ${l}`);
  out('');
  out('  Exit 2 is not a pass and not an accusation: this gate has no verdict to give.');
  out('  FINISH.md P0-253.');
  out(`  Unanswered either way: ${DOES_NOT_ANSWER}`);
  process.exit(2);
}

/** exit 1 — checked, and the artefacts are wrong. */
function wrong(lines) {
  out('[chain-gate] FAILED — exit 1.');
  for (const l of lines) out(`  ${l}`);
  out('');
  out(`  Still unanswered: ${DOES_NOT_ANSWER}`);
  out(`  ${OTHER_GATE}`);
  process.exit(1);
}

// --------------------------------------------------------------- the verifier
// Windows only, and said rather than skipped. A check that silently does
// nothing on Linux is the shape of every gate this project has had to re-audit.
if (process.platform !== 'win32') {
  cannotCheck([
    `chain validation asks Windows whether it trusts a certificate, and this is ${process.platform}.`,
    'Get-AuthenticodeSignature and signtool.exe do not exist here, and no cross-platform',
    'library can answer the question, because the answer IS the local trust store.',
    'Run this step on a windows runner; .github/workflows/release.yml GATE 2c does.',
  ]);
}

// THE PE READER, BORROWED NOT REIMPLEMENTED (FINISH.md P0-228). This gate needs
// to know whether its subject is even a PE image before it reports what Windows
// thinks of it, and a second parser is a second answer. Using the same one also
// makes this a DIFFERENTIAL on `check-signing.mjs`: two independent readers over
// the same file, and a disagreement between them is a finding about the gates.
if (!existsSync(SIGNING_STATE)) {
  cannotCheck([
    `the PE reader was not found at ${SIGNING_STATE}.`,
    'This gate does not carry its own copy on purpose — a second parser is a second answer.',
  ]);
}
const { peSignatureState } = require_(SIGNING_STATE);

/** The newest signtool.exe in any installed Windows SDK, or null. */
function findSigntool() {
  const fromEnv = process.env.SIGNTOOL_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const roots = [
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
    'C:\\Program Files\\Windows Kits\\10\\bin',
  ];
  const found = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let versions;
    try {
      versions = readdirSync(root);
    } catch {
      continue;
    }
    for (const v of versions) {
      // ARCH ORDER IS LOAD-BEARING, and it was measured. The first draft listed
      // x64 before arm64 but sorted only on version, so on this x64 workstation
      // it selected `...\arm64\signtool.exe`, which cannot execute — and
      // spawnSync's `error` came back as a silent `null`, i.e. the gate quietly
      // dropped `signtool verify /pa` and reported on the cmdlet alone. A
      // verifier that fails to start must never look like a verifier that had
      // nothing to say, so the host architecture is ranked explicitly.
      for (const [rank, arch] of archPreference().entries()) {
        const p = join(root, v, arch, 'signtool.exe');
        if (existsSync(p)) found.push({ version: v, arch, rank, path: p });
      }
    }
  }
  if (found.length === 0) return null;
  found.sort((a, b) => (a.version === b.version ? a.rank - b.rank : a.version < b.version ? 1 : -1));
  return found[0].path;
}

/** Signtool architectures this host can actually execute, best first. */
function archPreference() {
  if (process.arch === 'arm64') return ['arm64', 'x64', 'x86'];
  if (process.arch === 'ia32') return ['x86', 'x64'];
  return ['x64', 'x86'];
}

const signtool = findSigntool();
/** Reported once, not once per artefact. */
let signtoolBroken = false;

/**
 * What Windows itself says about a file.
 * @returns {{status: string, signatureType: string, subject: string, message: string} | null}
 *   null when the cmdlet could not be run at all.
 */
function authenticode(file) {
  const ps = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      // ConvertTo-Json on the whole object drags in the certificate chain and
      // can exceed the command buffer; four named fields is all that is used.
      // Written as statements, not one expression: Windows PowerShell 5.1 has no
      // `if` EXPRESSION, so an inline conditional inside a concatenation is a
      // parser error rather than an empty string.
      // The path arrives through the ENVIRONMENT, not through the command line.
      // `powershell.exe -Command` does not populate `$args` — anything after the
      // script is concatenated onto it — so a path with a space or a quote in it
      // would be a parse error or worse. $env: sidesteps quoting entirely.
      "$ErrorActionPreference='Stop';" +
        '$s = Get-AuthenticodeSignature -LiteralPath $env:RIGRUN_CHAIN_TARGET;' +
        "$subject = '';" +
        'if ($null -ne $s.SignerCertificate) { $subject = $s.SignerCertificate.Subject };' +
        "[Console]::Out.Write(\"$($s.Status)|$($s.SignatureType)|$subject|$($s.StatusMessage)\")",
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
      env: { ...process.env, RIGRUN_CHAIN_TARGET: file },
    },
  );
  if (ps.error || typeof ps.stdout !== 'string' || !ps.stdout.includes('|')) return null;
  const [status, signatureType, subject, message] = ps.stdout.split('|');
  return {
    status: (status || '').trim(),
    signatureType: (signatureType || '').trim(),
    subject: (subject || '').trim(),
    message: (message || '').trim(),
  };
}

/**
 * `signtool verify /pa` — the full policy assessment. null when unavailable.
 * A signtool that is present but will not START is recorded as a blocker, never
 * swallowed: that is the difference between "signtool says no" and "signtool
 * never ran", and collapsing them is this project's most-repeated gate defect.
 */
function signtoolVerify(file) {
  if (!signtool) return null;
  const r = spawnSync(signtool, ['verify', '/pa', file], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  if (r.error) {
    if (!signtoolBroken) {
      signtoolBroken = true;
      blockers.push(
        `${signtool} could not be executed (${r.error.message}), so \`signtool verify /pa\` did not run.`,
      );
    }
    return null;
  }
  return {
    ok: r.status === 0,
    status: r.status,
    output: `${r.stdout || ''}${r.stderr || ''}`.trim().split(/\r?\n/).filter(Boolean).join(' / '),
  };
}

// --------------------------------------------------------- the positive control
// Before a single negative is reported, prove this gate can see a real one.
const controlFile = process.execPath; // node.exe, signed by the OpenJS Foundation
const control = authenticode(controlFile);
if (control === null) {
  cannotCheck([
    'Get-AuthenticodeSignature could not be run at all (powershell.exe did not answer).',
    `control file: ${controlFile}`,
    'Without a verifier this gate cannot distinguish "unsigned" from "unchecked", which is',
    'the whole reason it exists.',
  ]);
}
out(`[chain-gate] verifier:  Get-AuthenticodeSignature${signtool ? ` + ${signtool}` : ' (no signtool.exe found)'}`);
out(
  `[chain-gate] control:   ${control.status}/${control.signatureType} — ${basename(controlFile)}`,
);
const controlValid = control.status === 'Valid' && control.signatureType === 'Authenticode';

// ------------------------------------------------------------- the artefacts
if (!existsSync(releaseDir)) {
  cannotCheck([
    `no release directory at ${releaseDir}.`,
    'Nothing has been packed in this tree, so there is no chain to validate.',
    'Run: cd rigrun-desktop && npx electron-builder --win --publish never',
  ]);
}

/** @type {{path: string, label: string}[]} */
const artefacts = [];
const blockers = [];
const cleanup = [];

const unpacked = join(releaseDir, 'win-unpacked');
for (const [p, label] of [
  [join(unpacked, 'RigRun.exe'), 'RigRun.exe (the app)'],
  [join(unpacked, 'resources', 'backend', 'rigrun-server.exe'), 'rigrun-server.exe (the backend)'],
]) {
  if (existsSync(p)) artefacts.push({ path: p, label });
}

/** Installers: top-level .exe in release/, newest first. */
const installers = [];
for (const name of existsSync(releaseDir) ? readdirSync(releaseDir) : []) {
  const p = join(releaseDir, name);
  if (!name.toLowerCase().endsWith('.exe')) continue;
  try {
    if (!statSync(p).isFile()) continue;
  } catch {
    continue;
  }
  installers.push(p);
}
installers.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
for (const p of installers) artefacts.push({ path: p, label: `${basename(p)} (the installer)` });

// ------------------------------------------------- the uninstaller, extracted
function find7z() {
  for (const c of [
    process.env.SEVENZIP_PATH,
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ]) {
    if (c && existsSync(c)) return c;
  }
  const probe = spawnSync('7z', ['i'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return !probe.error && probe.status === 0 ? '7z' : null;
}

// IS AN INSTALLER EVEN OWED? A `--dir` pack builds none by definition, and
// P0-243 is the row about a gate that accused every `--dir` build of producing
// too few artefacts. This gate cannot tell a dir pack from a broken one by
// looking at `release/` — but `signing-verdict.json`, written by the pack hook
// in the same run, already records exactly that from `buildResult.platformToTargets`.
// Read it rather than guessing, and when it is absent assume an installer IS
// owed, because that is the release lane's shape and the unsafe direction is to
// let a missing installer pass unremarked.
let expectInstaller = true;
let expectationSource = 'no signing-verdict.json, so a release-shaped pack is assumed';
try {
  const vp = join(releaseDir, 'signing-verdict.json');
  if (existsSync(vp)) {
    const v = JSON.parse(readFileSync(vp, 'utf8'));
    if (v && v.expectation && typeof v.expectation.expectInstaller === 'boolean') {
      expectInstaller = v.expectation.expectInstaller;
      expectationSource = `signing-verdict.json: ${v.expectation.reason}`;
    }
  }
} catch (e) {
  blockers.push(`signing-verdict.json could not be read (${e.message}), so the run's shape is unknown.`);
}
out(`[chain-gate] shape:     ${expectInstaller ? 'installer expected' : 'no installer expected'} — ${expectationSource}`);

if (installers.length === 0) {
  if (expectInstaller) {
    blockers.push(
      'no installer in release/, so the uninstaller could not be extracted or inspected.',
      `  ${expectationSource}`,
    );
  }
} else {
  const sevenZip = find7z();
  if (!sevenZip) {
    blockers.push(
      '7-Zip was not found, so `Uninstall RigRun.exe` could not be extracted from the NSIS',
      'archive and its signature is UNKNOWN. It is the fourth file electron-builder submits',
      'to signtool and the one Smart App Control blocks when a user removes the app.',
      'Set SEVENZIP_PATH, or install 7-Zip; the GitHub windows runners ship it on PATH.',
    );
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'rigrun-uninstaller-'));
    cleanup.push(dir);
    const r = spawnSync(sevenZip, ['e', `-o${dir}`, installers[0], '-r', 'Uninstall*.exe', '-y'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 300_000,
    });
    const extracted = existsSync(dir) ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.exe')) : [];
    if (r.error || extracted.length === 0) {
      blockers.push(
        `the uninstaller could not be extracted from ${basename(installers[0])}, so its signature is UNKNOWN.`,
        `  ${sevenZip} exited ${r.status}: ${(r.stdout || r.stderr || String(r.error)).trim().split(/\r?\n/).slice(-3).join(' / ')}`,
      );
    } else {
      for (const f of extracted) {
        artefacts.push({
          path: join(dir, f),
          label: `${f} (extracted from ${basename(installers[0])})`,
        });
      }
    }
  }
}

function done(fn, lines) {
  for (const d of cleanup) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* a temp directory that outlives the run tells us nothing about signing */
    }
  }
  fn(lines);
}

if (artefacts.length === 0) {
  done(cannotCheck, [
    `${releaseDir} holds no Windows executables to validate.`,
    ...blockers,
  ]);
}

// ------------------------------------------------------------------ the check
const notValid = [];
const unsignedFiles = [];
let validated = 0;

for (const a of artefacts) {
  const s = authenticode(a.path);
  if (s === null) {
    blockers.push(`${a.label}: Get-AuthenticodeSignature did not answer, so its state is UNKNOWN.`);
    continue;
  }
  const pe = peSignatureState(a.path);
  const st = signtoolVerify(a.path);
  const stSuffix = st === null ? '' : st.ok ? '  signtool:OK' : `  signtool:exit ${st.status}`;
  out(`[chain-gate]   ${s.status.padEnd(12)} ${s.signatureType.padEnd(13)} ${a.label}${stSuffix}`);

  // NOT A PE AT ALL = COULD NOT CHECK, never "wrong". Measured on 2026-09-13
  // against a deliberately non-PE file: Get-AuthenticodeSignature returns
  // `UnknownError` with "The form specified for the subject is not one supported
  // or known by the specified trust provider", which reads exactly like a bad
  // signature and is not one. Treating it as exit 1 would tell a release its
  // artefact was untrusted when what actually happened is that this gate was
  // pointed at something that is not an executable.
  if (pe.state === 'unreadable') {
    blockers.push(
      `${a.label} is not a readable PE image, so nothing can be said about its signature.\n` +
        `      ${a.path}\n` +
        `      PE reader: ${pe.why}\n` +
        `      Windows:   Status=${s.status}${s.message ? ` — ${s.message}` : ''}`,
    );
    continue;
  }

  // The two readers disagreeing is a finding about the GATES, not the artefact.
  if (pe.state === 'signed' && s.status === 'NotSigned') {
    blockers.push(
      `${a.label}: the PE reader sees a ${pe.certificateBytes}-byte certificate table and Windows says NotSigned.\n` +
        '      One of the two readers is wrong and this gate cannot tell which.',
    );
    continue;
  }
  if (pe.state === 'unsigned' && s.status === 'Valid' && s.signatureType === 'Authenticode') {
    blockers.push(
      `${a.label}: Windows reports a Valid Authenticode signature and the PE security directory is empty.\n` +
        '      That combination should be impossible; scripts/signing-state.js needs a look.',
    );
    continue;
  }

  if (s.status === 'NotSigned') {
    unsignedFiles.push(a.label);
    continue;
  }
  if (s.status === 'Valid' && s.signatureType === 'Authenticode' && (st === null || st.ok)) {
    validated += 1;
    out(`[chain-gate]                  signer: ${s.subject}`);
    continue;
  }
  // A blob is present and Windows will not accept it. This is the launch-
  // blocking direction and the one no gate on this project has ever been able
  // to reach: revoked, expired, untrusted, or catalog-only.
  notValid.push(
    `${a.label}: Status=${s.status}, SignatureType=${s.signatureType}` +
      (st && !st.ok ? `, signtool verify /pa exited ${st.status}` : '') +
      (s.message ? `\n      ${s.message}` : '') +
      (s.signatureType === 'Catalog'
        ? '\n      A catalog signature is not an embedded one. A downloaded installer is never\n' +
          '      catalog-signed, so this is the wrong file or the wrong machine.'
        : ''),
  );
}

const intentSigning = ['CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD']
  .filter((k) => typeof process.env[k] === 'string' && process.env[k].trim() !== '');

// 1 first: a contradiction outranks an unknown.
if (notValid.length > 0) {
  done(wrong, [
    `${notValid.length} artefact(s) carry a signature that Windows will NOT accept:`,
    ...notValid.map((n) => `  - ${n}`),
    '',
    'A blob is not a chain. SmartScreen blocks the download and Smart App Control refuses',
    'to run it. FINISH.md P0-253.',
  ]);
}

if (intentSigning.length > 0 && unsignedFiles.length > 0) {
  done(wrong, [
    `${intentSigning.join(', ')} ${intentSigning.length === 1 ? 'is' : 'are'} set, so this build had a certificate — and ${unsignedFiles.length} artefact(s) carry no signature:`,
    ...unsignedFiles.map((u) => `  - ${u}`),
    '',
    'electron-builder prints "signing with signtool.exe" BEFORE it looks for a certificate.',
    'FINISH.md P0-243.',
  ]);
}

if (!controlValid) {
  done(cannotCheck, [
    `the positive control did not validate: ${basename(controlFile)} came back ${control.status}/${control.signatureType}.`,
    `  ${controlFile}`,
    'This gate has therefore not demonstrated that it can recognise a GOOD signature, and a',
    'sweep of negatives from a verifier that may see nothing is worth nothing.',
    ...blockers,
  ]);
}

if (validated === 0) {
  done(cannotCheck, [
    `none of the ${artefacts.length} artefact(s) carries an embedded signature, so there is no chain to validate.`,
    ...unsignedFiles.map((u) => `  - ${u} — NotSigned`),
    '',
    'This is the EXPECTED $0 posture (FINISH.md P5-16), not a break: no certificate has ever',
    'been supplied to this lane. It is recorded as COULD NOT CHECK rather than as a tick,',
    'because the validating branch of this gate has never once executed against a real chain.',
    ...blockers,
  ]);
}

if (unsignedFiles.length > 0) {
  done(cannotCheck, [
    `${validated} artefact(s) validate and ${unsignedFiles.length} carry no signature at all:`,
    ...unsignedFiles.map((u) => `  - ${u} — NotSigned`),
    '',
    'A partially signed release is not a signed release: the unsigned files are exactly the',
    'ones Smart App Control blocks. Nothing supplied a certificate to this build, so this is',
    'reported as an unknown rather than as an accusation — set CSC_LINK and it becomes exit 1.',
    ...blockers,
  ]);
}

if (blockers.length > 0) done(cannotCheck, blockers);

for (const d of cleanup) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* see above */
  }
}
out('');
out(
  `[chain-gate] CLEAN — exit 0. ${validated} artefact(s) carry an EMBEDDED Authenticode signature that`,
);
out(
  `  validates against a trusted chain on this machine${installers.length > 0 ? ', the extracted uninstaller included' : ' (this pack built no installer, so there was no uninstaller to extract)'}.`,
);
// P0-258.
out(`  ANSWERED: ${ANSWERS} — yes, for all ${validated}.`);
out(`  NOT ANSWERED: ${DOES_NOT_ANSWER}`);
out(`  ${OTHER_GATE}`);
process.exit(0);
