// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// WHAT THE BUILD CLAIMS ABOUT SIGNING, AND WHAT THE FILES SAY (FINISH.md P0-187)
// ---------------------------------------------------------------------------
//
// WHY THE FOUR LINES PRINT. They are electron-builder's, and they are printed
// BEFORE it looks for a certificate:
//
//   node_modules/app-builder-lib/out/codeSign/windowsCodeSign.js:13
//     log.info({ path: ... }, "signing with signtool.exe")
//   node_modules/app-builder-lib/out/codeSign/windowsSignToolManager.js:156
//     log.debug({ signHook, cscInfo }, "no signing info identified, signing is skipped")
//
// signWindows() announces the intent at INFO; signFile() then resolves cscInfo,
// finds nothing, and says so at DEBUG — which is suppressed at the default log
// level. `forceCodeSigning` is false, so `_sign` discards the `false` return and
// carries on (winPackager.js:115-124). The result is a log that states the work
// four times and never states that it did not happen.
//
// Four, exactly, and they are not arbitrary. With this configuration
// electron-builder submits precisely four files:
//
//   RigRun.exe                       winPackager.signApp -> signAndEditResources
//   resources/backend/rigrun-server.exe
//                                    the extraResources copy transformer
//                                    (winPackager.js:215-226 — signIf for any
//                                    .exe whose parent is not appOutDir)
//   Uninstall RigRun.exe             NsisTarget.js:372
//   RigRun-<version>-win-x64.exe     NsisTarget.js:301
//
// So the log is an accurate list of what WOULD have been signed, presented as a
// list of what WAS. That is the P0-163 pattern in the build system: a confident
// statement standing in for an unknown, in the one artefact anyone would check.
//
// WHAT THIS FILE DOES ABOUT IT. Not "make it sign" — code signing is a real open
// item (P5-16), SignPath is the plan and the $0 constraint stands. It makes the
// build STATE ITS OWN RESULT, and refuses when the statement and the files
// disagree in either direction:
//
//   claimed signed, artefact unsigned   FAIL. The build believed it had a
//                                       certificate and produced files nothing
//                                       will trust. This is the case that
//                                       matters when signing is finally wired
//                                       up, and today there is no signal that
//                                       could tell it from the case below.
//   claimed unsigned, artefact unsigned OK, and SAID — one line per file, with
//                                       the reason, so "unsigned" is a finding
//                                       in the log rather than an absence.
//   claimed unsigned, artefact signed   FAIL. Somebody signed these and the
//                                       build does not know who. An unexplained
//                                       signature is not a bonus.
//
// WHY IT READS THE PE AND NOT `Get-AuthenticodeSignature`. Three reasons, and
// the first is decisive: electron-builder can package Windows targets from a
// non-Windows host, and this must not become a check that silently does nothing
// there. Second, it is one file read with no subprocess, so it cannot time out
// or be defeated by an execution policy. Third, it is exactly the right
// question: signtool's output IS a WIN_CERTIFICATE blob written into the PE
// security directory, so "is there one" is "did signtool write to this file".
//
// AND WHAT IT THEREFORE DOES NOT ANSWER. Presence is not validity. A blob can be
// present and expired, revoked, or from the wrong publisher. Cross-checked on
// this workstation, 2026-09-11:
//
//   release/win-unpacked/RigRun.exe        dir 0/0     Get-AuthenticodeSignature: NotSigned / None
//   release/RigRun-0.2.0-win-x64.exe       dir 0/0     NotSigned / None
//   C:\Program Files\nodejs\node.exe       dir 15872   Valid / Authenticode
//   C:\Windows\System32\notepad.exe        dir 0/0     Valid / CATALOG
//
// The last row is the limit, written down rather than discovered later: a
// catalog-signed file is trusted by Windows and carries no embedded blob. It is
// not a shape RigRun's artefacts can take — Electron apps and NSIS installers
// are embedded-signed or not signed — but a reader must not generalise this
// function into "is this file trusted". The full assessment is
// `signtool verify /pa`, and .github/workflows/release.yml runs it on the
// artefacts WHEN a certificate was supplied, which is the only moment it can
// mean anything.

/* eslint-disable @typescript-eslint/no-require-imports --
 * electron-builder loads hook files through app-builder-lib's resolveFunction,
 * which calls require() (helpers/dynamic-import.js). Every other hook in this
 * repo — scripts/before-pack.js, scripts/after-pack.js, scripts/notarize.js —
 * is CommonJS; keeping this one CommonJS keeps the loading path identical to
 * the one already proven on the release runner.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Number of bytes of the file head that must contain the whole PE header. */
const HEAD_BYTES = 4096;

const MZ = 0x5a4d;
const PE_SIGNATURE = 0x00004550; // "PE\0\0"
const PE32 = 0x10b;
const PE32_PLUS = 0x20b;
/** IMAGE_DIRECTORY_ENTRY_SECURITY — the Authenticode certificate table. */
const SECURITY_DIRECTORY_INDEX = 4;

/**
 * @typedef {Object} PeSignatureState
 * @property {'signed'|'unsigned'|'unreadable'} state
 * @property {number} certificateBytes  size of the embedded certificate table
 * @property {string} why               a complete sentence, always
 */

/**
 * Does this PE file carry an embedded Authenticode certificate table?
 *
 * 'unreadable' is a THIRD state and never collapses into 'unsigned'. A file this
 * cannot parse is a file about which nothing is known, and reporting an unknown
 * as a negative is the exact move that produced the defect this gate exists for.
 *
 * @param {string} filePath
 * @returns {PeSignatureState}
 */
function peSignatureState(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (e) {
    return {
      state: 'unreadable',
      certificateBytes: 0,
      why: `could not be opened (${e && e.message ? e.message : String(e)})`,
    };
  }

  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const read = fs.readSync(fd, head, 0, HEAD_BYTES, 0);
    if (read < 64) {
      return { state: 'unreadable', certificateBytes: 0, why: `is only ${read} bytes long` };
    }
    if (head.readUInt16LE(0) !== MZ) {
      return { state: 'unreadable', certificateBytes: 0, why: 'does not begin with MZ, so it is not a PE image' };
    }
    const peOffset = head.readUInt32LE(0x3c);
    // 24 bytes of COFF header + the optional header's data directories have to
    // be inside what was read.
    if (peOffset <= 0 || peOffset + 0x78 > read) {
      return {
        state: 'unreadable',
        certificateBytes: 0,
        why: `has its PE header at offset ${peOffset}, outside the first ${HEAD_BYTES} bytes`,
      };
    }
    if (head.readUInt32LE(peOffset) !== PE_SIGNATURE) {
      return { state: 'unreadable', certificateBytes: 0, why: 'has no PE\\0\\0 signature where its MZ header points' };
    }

    const optionalHeader = peOffset + 24;
    const magic = head.readUInt16LE(optionalHeader);
    if (magic !== PE32 && magic !== PE32_PLUS) {
      return {
        state: 'unreadable',
        certificateBytes: 0,
        why: `has optional-header magic 0x${magic.toString(16)}, which is neither PE32 nor PE32+`,
      };
    }
    // NumberOfRvaAndSizes sits at a different offset in the two layouts because
    // PE32+ widens four fields to 64 bits.
    const numberOfRvaAndSizesOffset = magic === PE32_PLUS ? optionalHeader + 108 : optionalHeader + 92;
    // Bounds-checked explicitly rather than left to readUInt32LE's throw, so a
    // header that runs off the end is reported as the UNKNOWN it is and not as
    // an unlabelled parse error.
    if (numberOfRvaAndSizesOffset + 4 > read) {
      return {
        state: 'unreadable',
        certificateBytes: 0,
        why: `has an optional header running past the first ${HEAD_BYTES} bytes`,
      };
    }
    const numberOfRvaAndSizes = head.readUInt32LE(numberOfRvaAndSizesOffset);
    if (numberOfRvaAndSizes <= SECURITY_DIRECTORY_INDEX) {
      // A legal image with no security directory at all. Unsigned, and
      // definitively so.
      return {
        state: 'unsigned',
        certificateBytes: 0,
        why: `declares only ${numberOfRvaAndSizes} data directories, so it has no certificate table`,
      };
    }

    const dirOffset = numberOfRvaAndSizesOffset + 4 + SECURITY_DIRECTORY_INDEX * 8;
    if (dirOffset + 8 > read) {
      return {
        state: 'unreadable',
        certificateBytes: 0,
        why: `has its certificate-table entry past the first ${HEAD_BYTES} bytes`,
      };
    }
    const address = head.readUInt32LE(dirOffset);
    const size = head.readUInt32LE(dirOffset + 4);

    if (address === 0 || size === 0) {
      return {
        state: 'unsigned',
        certificateBytes: 0,
        why: 'has an empty certificate table (security directory 0/0)',
      };
    }
    return {
      state: 'signed',
      certificateBytes: size,
      why: `carries a ${size}-byte embedded certificate table at file offset ${address}`,
    };
  } catch (e) {
    return {
      state: 'unreadable',
      certificateBytes: 0,
      why: `could not be parsed (${e && e.message ? e.message : String(e)})`,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* the read already happened; a failed close tells us nothing about signing */
    }
  }
}

/**
 * Every environment variable and config key that, if present, means this build
 * INTENDED to sign on Windows.
 *
 * CSC_LINK / CSC_KEY_PASSWORD are what electron-builder actually reads, and
 * .github/workflows/release.yml forwards exactly those two as optional secrets.
 * WIN_CSC_* are their Windows-specific equivalents.
 *
 * NOT in this list, deliberately: `win.signtoolOptions.signingHashAlgorithms`.
 * That selects a digest IF signing happens and does not cause it, and treating
 * it as intent is the precise error that put "Signed Windows installer / LIVE"
 * into docs/compliance/CLAIMS-EVIDENCE.md and COMPLIANT on STIG APSC-DV-000650. Both were
 * corrected on 2026-08-25; this is the mechanism that stops it recurring.
 */
const WINDOWS_SIGNING_ENV = [
  'CSC_LINK',
  'WIN_CSC_LINK',
  'CSC_KEY_PASSWORD',
  'WIN_CSC_KEY_PASSWORD',
];

/**
 * Config keys under `win.signtoolOptions` (or `win.azureSignOptions`) that name
 * a real credential.
 */
const WINDOWS_SIGNING_CONFIG_KEYS = [
  'certificateFile',
  'certificateSubjectName',
  'certificateSha1',
  'sign',
];

/**
 * @typedef {Object} SigningIntent
 * @property {boolean} signing  true when this build expected to produce signed files
 * @property {string} reason    a complete sentence naming what decided it
 */

/**
 * Did this build intend to sign on Windows?
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, unknown> | undefined} winConfig  the resolved `win` config
 * @returns {SigningIntent}
 */
function windowsSigningIntent(env, winConfig) {
  const fromEnv = WINDOWS_SIGNING_ENV.filter(
    (k) => typeof env[k] === 'string' && env[k].trim() !== '',
  );
  if (fromEnv.length > 0) {
    return {
      signing: true,
      reason: `${fromEnv.join(', ')} ${fromEnv.length === 1 ? 'is' : 'are'} set, so electron-builder was given a certificate`,
    };
  }

  const signtool = (winConfig && winConfig.signtoolOptions) || {};
  const azure = (winConfig && winConfig.azureSignOptions) || {};
  const fromConfig = WINDOWS_SIGNING_CONFIG_KEYS.filter((k) => {
    const v = signtool[k];
    return v !== undefined && v !== null && String(v).trim() !== '';
  });
  if (Object.keys(azure).length > 0) {
    return { signing: true, reason: 'win.azureSignOptions names Azure Trusted Signing' };
  }
  if (fromConfig.length > 0) {
    return {
      signing: true,
      reason: `win.signtoolOptions.${fromConfig.join(', win.signtoolOptions.')} names a credential`,
    };
  }

  return {
    signing: false,
    reason:
      'no certificate is configured — none of ' +
      WINDOWS_SIGNING_ENV.join(', ') +
      ' is set, and win.signtoolOptions names no certificateFile, certificateSubjectName, ' +
      'certificateSha1 or sign hook',
  };
}

/**
 * What a Windows run of this shape is entitled to find on disk (FINISH.md P0-243).
 *
 * THE DEFECT THIS EXISTS FOR. `after-all-artifact-build.js` demanded three
 * artefacts unconditionally — app exe, backend exe, installer — and threw when
 * it found two. A `--dir` build produces exactly two, because `--dir` means "do
 * not build an installer". So the gate accused every local `--dir` pack of
 * having produced fewer artefacts than it should have, which is a **could not
 * check** dressed up as **your code is wrong**. Reproduced verbatim on
 * 2026-09-13 before this was written:
 *
 *   [signing] found only 2 Windows artefact(s) to inspect; at least 3 are expected
 *
 * The run's own target list settles it and nothing else can: `electron-builder.yml`
 * still says `win.target: nsis` during a `--dir` build, so the CONFIG cannot tell
 * the two apart. `buildResult.platformToTargets` is the runtime truth —
 * packager.js:365-420 fills it from `createTargets`.
 *
 * `windowsPacked` IS NOT REDUNDANT WITH AN EMPTY `targetNames`, and a real pack
 * is what proved it. winPackager.js:64-66 `continue`s past DIR_TARGET without
 * ever calling the mapper, so a `--dir` run leaves the inner target map EMPTY
 * rather than holding `{'dir' => NoOpTarget}` as targetFactory.js:80 suggested.
 * Empty-but-present therefore means "Windows was packed and built no installer
 * target" — a `--dir` build, and a shape with a definite expectation of two.
 * Absent means the build result said nothing about Windows at all, which is a
 * genuine unknown and gets no expectation.
 *
 * @param {{windowsPacked: boolean, targetNames: string[]}} args
 * @returns {{expectInstaller: boolean, minimum: number, reason: string}}
 */
function windowsArtefactExpectation({ windowsPacked, targetNames }) {
  const names = (targetNames || []).map((n) => String(n).toLowerCase().trim()).filter(Boolean);
  const installerTargets = names.filter((n) => n !== 'dir');

  if (!windowsPacked) {
    // Not "assume dir". A run that named no Windows platform at all is a run
    // about which the expectation is unknown, and an unknown expectation cannot
    // license a count. The caller turns this into exit 2.
    return {
      expectInstaller: false,
      minimum: 0,
      reason:
        'this run reported no Windows platform at all, so what it was supposed to produce is unknown',
    };
  }

  if (installerTargets.length === 0) {
    return {
      expectInstaller: false,
      minimum: 2,
      reason:
        'this run built no Windows installer target' +
        (names.length ? ` (only ${names.join(', ')})` : ', which is what `--dir` looks like') +
        ' — the packed app exe and the bundled backend exe are everything there is to inspect',
    };
  }

  return {
    expectInstaller: true,
    minimum: 3,
    reason: `this run built ${installerTargets.join(', ')}, so an installer must exist alongside the packed app exe and the bundled backend exe`,
  };
}

/**
 * @typedef {Object} Verdict
 * @property {boolean} ok
 * @property {0|1|2} exitCode     0 checked-clean, 1 checked-and-wrong, 2 COULD NOT CHECK
 * @property {string[]} lines     what to print, in order, whatever the outcome
 * @property {string[]} failures  empty unless exitCode is 1
 * @property {string[]} blockers  empty unless exitCode is 2 — things this could not check
 * @property {number} inspected   how many files were actually read
 */

/**
 * Compare what the build claims with what the files say.
 *
 * `expectedCount` is not decoration and not defensive programming. Three gates
 * in three waves on this project passed by examining NOTHING — an off-by-one
 * ROOT that walked zero files, a mutation harness matching `\n` against a CRLF
 * file, a lookbehind that excluded its own subject — and every one was caught by
 * falsification rather than by running the gate. A signing gate that finds no
 * artefacts is indistinguishable from a clean build unless it says how many it
 * looked at and refuses a number it did not expect.
 *
 * THREE EXIT CODES, NOT TWO (FINISH.md P0-243). The three answers are kept in
 * separate buckets because collapsing them is how a gate keeps shipping verdicts
 * it has not earned:
 *
 *   failures -> 1  the artefacts CONTRADICT what this build said. Somebody's
 *                  configuration or output is wrong and a human must look.
 *   blockers -> 2  this could not check. A file it could not parse; a run whose
 *                  targets it could not read; and — the case that matters for
 *                  launch — a build with NO CERTIFICATE AT ALL, where the signed
 *                  branch of this gate was never exercised and therefore proves
 *                  nothing about whether signing works.
 *   neither  -> 0  checked, and the artefacts carry signatures.
 *
 * The unsigned-and-said-so case used to be 0. It is now 2, and the distinction
 * is the whole point: `release/win-unpacked/RigRun.exe` has come back
 * `NotSigned` from `Get-AuthenticodeSignature` on every build this project has
 * ever made, and a gate that answers "clean" to that is telling a stranger's
 * SmartScreen dialog it is fine. 2 says what is true — the artefact is unsigned
 * and the signing path has not been tested once. It is not an accusation and it
 * must not block the $0 release lane (P0-117/P0-119); it must also never render
 * as a tick.
 *
 * @param {{intent: SigningIntent, artefacts: {path: string, label: string}[], expectedCount: number, expectation?: {expectInstaller: boolean, minimum: number, reason: string}}} args
 * @returns {Verdict}
 */
function assessSigningState({ intent, artefacts, expectedCount, expectation }) {
  const lines = [];
  const failures = [];
  const blockers = [];

  lines.push(
    intent.signing
      ? `[signing] this build CLAIMS SIGNED artefacts: ${intent.reason}.`
      : `[signing] this build is producing UNSIGNED artefacts: ${intent.reason}.`,
  );

  let inspected = 0;
  for (const artefact of artefacts) {
    const observed = peSignatureState(artefact.path);
    inspected += 1;
    lines.push(
      `[signing]   ${observed.state.toUpperCase().padEnd(10)} ${artefact.label} — ${observed.why}`,
    );

    if (observed.state === 'unreadable') {
      // A BLOCKER, not a failure. This is the literal definition of exit 2: the
      // gate's input did not resolve to something it could read, so it has no
      // opinion about the artefact and must not manufacture one in either
      // direction. Reporting it as a failure told everyone their artefact was
      // bad when what was actually bad was the gate's reach.
      blockers.push(
        `${artefact.label} could not be inspected, so its signature state is UNKNOWN.\n` +
          `      ${artefact.path}\n` +
          `      ${observed.why}\n` +
          '      An unknown reported as a negative is how this defect started. Fix the path\n' +
          '      or fix the file; do not let the build decide on its behalf.',
      );
      continue;
    }

    if (intent.signing && observed.state === 'unsigned') {
      failures.push(
        `${artefact.label} is UNSIGNED and this build said it was signing it.\n` +
          `      ${artefact.path}\n` +
          `      ${intent.reason}, and electron-builder printed "signing with signtool.exe"\n` +
          '      for this file — but nothing wrote a certificate into it. The certificate is\n' +
          '      missing, malformed, password-wrong, or the file was rebuilt after signing.\n' +
          '      FINISH.md P0-187: a build that did not sign does not say it signed.',
      );
    }

    if (!intent.signing && observed.state === 'signed') {
      failures.push(
        `${artefact.label} IS SIGNED and this build did not ask for that.\n` +
          `      ${artefact.path}\n` +
          `      ${observed.why}\n` +
          '      Nothing in this build supplied a certificate, so either a stale artefact from\n' +
          '      a different run is being shipped, or something outside the build signed it.\n' +
          '      An unexplained signature is not a bonus — it is an artefact whose provenance\n' +
          '      the build cannot account for.',
      );
    }
  }

  if (inspected !== expectedCount) {
    blockers.push(
      `this gate inspected ${inspected} file(s) and expected ${expectedCount}.\n` +
        '      A signature gate that examined the wrong number of things has not checked the\n' +
        '      build; it has produced a green line about whatever it happened to find. Three\n' +
        '      gates on this project have passed while examining nothing.',
    );
  }

  if (expectation && expectation.minimum === 0) {
    blockers.push(
      `the shape of this run could not be established: ${expectation.reason}.\n` +
        '      Without it there is no number of artefacts this gate is entitled to demand, so\n' +
        '      it is not entitled to a verdict either.',
    );
  }

  // NO CERTIFICATE = THE SIGNED PATH WAS NEVER EXERCISED. This is the launch
  // question (FINISH.md P0-243) and it is deliberately NOT a failure: the $0
  // posture is settled (P5-16) and an unsigned release is a decision, not a bug.
  // It is also not a pass. `Get-AuthenticodeSignature` says NotSigned; the gate
  // says so too, in the one channel that cannot be mistaken for a tick.
  if (!intent.signing) {
    blockers.push(
      'NO CERTIFICATE was available to this build, so whether signing WORKS is unchecked.\n' +
        `      ${intent.reason}.\n` +
        `      The ${inspected} artefact(s) above carry no signature and Windows will treat them\n` +
        '      accordingly: SmartScreen warns on download, and Smart App Control hard-blocks\n' +
        '      unsigned code with no "Run anyway".\n' +
        '      This gate has therefore never once run its signed branch against a real\n' +
        '      certificate on this lane. It is reporting COULD NOT CHECK, not CLEAN.\n' +
        '      FINISH.md P5-16 owns getting a certificate; P0-243 owns not pretending.',
    );
  }

  if (!intent.signing) {
    lines.push(
      `[signing] ${inspected} artefact(s) inspected, all unsigned, as this build stated.`,
    );
    lines.push(
      '[signing] SmartScreen will warn on download. Code signing is FINISH.md P5-16 ' +
        '(SignPath); nothing here is claiming otherwise.',
    );
  } else if (failures.length === 0 && blockers.length === 0) {
    lines.push(
      `[signing] ${inspected} artefact(s) inspected, all carry an embedded certificate.`,
    );
    lines.push(
      '[signing] Presence is not validity. `signtool verify /pa` is the full assessment ' +
        'and release.yml runs it when a certificate was supplied.',
    );
  }

  // A contradiction outranks an unknown: if the build says it signed and the
  // files say otherwise, that is a finding about the BUILD and must not be
  // softened into "could not check" by an unrelated blocker.
  const exitCode = failures.length > 0 ? 1 : blockers.length > 0 ? 2 : 0;

  return { ok: exitCode === 0, exitCode, lines, failures, blockers, inspected };
}

/**
 * The artefacts a Windows pack produces that this can look at, given the
 * electron-builder outDir and the list of artifact paths it reported.
 *
 * The uninstaller is NOT here: `Uninstall RigRun.exe` is compiled into the
 * installer and does not exist on disk after packaging. It is the fourth
 * "signing with signtool.exe" line.
 *
 * "and cannot be" is what this comment used to say, and it was wrong — measured
 * 2026-09-13 (FINISH.md P0-253). `7z e <installer> -r "Uninstall*.exe"` extracts
 * it in about two seconds; it is a real 535,536-byte PE at `$R0\Uninstall
 * RigRun.exe` inside `RigRun-0.2.0-win-x64.exe`, and it came back `NotSigned`,
 * `security directory 0/0`, consistent with the rest of the $0 posture.
 *
 * It stays out of THIS list on purpose, and the reason is the one this whole
 * file is about: this function feeds a build hook that must run on a Linux
 * packer, and it must not acquire a dependency on an external archiver that may
 * not be there. `.github/scripts/check-signature-chain.mjs` does the extraction,
 * on Windows, where it can also ask whether the signature VALIDATES — and it
 * reports a missing 7-Zip as a blocker rather than as a pass.
 *
 * @param {{outDir: string, artifactPaths: string[], unpackedDirName?: string}} args
 */
function windowsArtefacts({ outDir, artifactPaths, unpackedDirName = 'win-unpacked' }) {
  const unpacked = path.join(outDir, unpackedDirName);
  const out = [
    { path: path.join(unpacked, 'RigRun.exe'), label: 'RigRun.exe (the app)' },
    {
      path: path.join(unpacked, 'resources', 'backend', 'rigrun-server.exe'),
      label: 'rigrun-server.exe (the bundled backend)',
    },
  ];
  for (const p of artifactPaths) {
    if (p.toLowerCase().endsWith('.exe')) {
      out.push({ path: p, label: `${path.basename(p)} (the installer)` });
    }
  }
  return out;
}

module.exports = {
  peSignatureState,
  windowsSigningIntent,
  windowsArtefactExpectation,
  assessSigningState,
  windowsArtefacts,
  WINDOWS_SIGNING_ENV,
};
