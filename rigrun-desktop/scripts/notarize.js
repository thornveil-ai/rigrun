// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// macOS notarization hook for electron-builder. Wired as `afterSign` in
// electron-builder.yml.
//
// ---------------------------------------------------------------------------
// WHY THIS REFUSES INSTEAD OF SKIPPING (FINISH.md P0-110)
// ---------------------------------------------------------------------------
// This file used to end a missing-credentials branch with
//
//     console.log('Skipping notarization: APPLE_ID ... not set');
//     return;
//
// which is a fail-open guard on the release path, and the failure it opens onto
// is worse than the one it avoids.
//
// `electron-builder.yml` sets `hardenedRuntime: true` and ships a nested Mach-O
// (`Contents/Resources/backend/rigrun-server`, built as a universal binary by
// .github/workflows/release.yml). If CSC_LINK is present but the Apple
// credentials are not — a single mistyped secret name — electron-builder signs
// the bundle and this hook then waves the build through unnotarized. The result
// is a PARTIALLY SIGNED app, and a partially signed app is strictly worse than
// an honestly unsigned one: macOS refuses to load an Electron Framework whose
// Team ID does not match the outer bundle, and the user's "Open Anyway" escape
// does not work, so the app cannot be opened at all.
//
// That is not a hypothesis. open-webui/desktop#127 (2026-04-22) is the same
// configuration — `continue-on-error: true` on the signing step — and it
// shipped broken builds behind a run of "app is damaged" reports. RigRun had
// the identical guard, and RigRun's macOS leg has NEVER ONCE been executed
// (FINISH.md P5-7), so nobody has ever seen what it produces.
//
// So: no credentials, no macOS artifact. A release that cannot be notarized
// fails; it does not quietly become a download that bricks on first launch.
//
// The one deliberate escape is RIGRUN_UNSIGNED_MAC_BUILD=1, for a developer
// building a throwaway .app on their own machine. It is not reachable from a
// tag release — .github/workflows/release.yml only forwards it from a manual
// workflow_dispatch, and that path never publishes.
//
// PARTIAL credentials are fatal even under that escape, because "two of the
// three secrets are set" is never a developer building locally; it is a
// misconfigured release, which is exactly the case the old code handled by
// carrying on.

const path = require('node:path');

const REQUIRED = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
const ESCAPE = 'RIGRUN_UNSIGNED_MAC_BUILD';

/**
 * The whole decision, as a pure function of the environment, so it can be
 * tested somewhere that is not macOS. Every branch this hook can take is a
 * return value here.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} platform electronPlatformName, e.g. 'darwin' or 'win32'
 * @returns {{ action: 'skip' | 'notarize' | 'refuse', reason: string }}
 */
function decide(env, platform) {
  if (platform !== 'darwin') {
    return { action: 'skip', reason: `not macOS (electronPlatformName=${platform})` };
  }

  const present = REQUIRED.filter((k) => typeof env[k] === 'string' && env[k].trim() !== '');
  const missing = REQUIRED.filter((k) => !present.includes(k));

  if (missing.length === 0) {
    return { action: 'notarize', reason: 'all Apple credentials present' };
  }

  if (present.length > 0) {
    return {
      action: 'refuse',
      reason:
        `PARTIAL Apple credentials: ${present.join(', ')} set, ${missing.join(', ')} missing.\n` +
        `    This is a misconfigured release, not a local build, so ${ESCAPE} does not ` +
        `apply. Fix the secret names.`,
    };
  }

  if (env[ESCAPE] === '1') {
    return {
      action: 'skip',
      reason:
        `${ESCAPE}=1 — building an UNSIGNED, UNNOTARIZED .app on purpose.\n` +
        `    This artifact must not be distributed, and it cannot be published: the ` +
        `release workflow never sets this on a tag build.`,
    };
  }

  return {
    action: 'refuse',
    reason:
      `none of ${REQUIRED.join(', ')} are set, so this .app cannot be notarized.\n` +
      `    Refusing rather than skipping. electron-builder.yml sets hardenedRuntime ` +
      `and ships a nested Mach-O; a signed-but-unnotarized bundle is one macOS will ` +
      `not let a user open at all, and "Open Anyway" does not rescue it.\n` +
      `    Set ${REQUIRED.join(', ')} to notarize, or ${ESCAPE}=1 to build a ` +
      `deliberately unsigned local .app that must never be shipped.`,
  };
}

/**
 * @param {import('electron-builder').AfterPackContext} context
 */
async function notarizing(context) {
  const { electronPlatformName, appOutDir } = context;
  const verdict = decide(process.env, electronPlatformName);

  if (verdict.action === 'refuse') {
    throw new Error(`[notarize] REFUSING to produce a macOS artifact: ${verdict.reason}`);
  }
  if (verdict.action === 'skip') {
    console.log(`[notarize] skipped: ${verdict.reason}`);
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(appOutDir, `${appName}.app`);

  console.log(`[notarize] notarizing ${appPath} ...`);

  // Required lazily so that a checkout without @electron/notarize installed
  // still loads this file — the decision logic above is what the tests read,
  // and it must not depend on an optional macOS-only dependency.
  const { notarize } = require('@electron/notarize');
  await notarize({
    appPath,
    appleId: process.env.APPLE_ID,
    appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD,
    teamId: process.env.APPLE_TEAM_ID,
  });

  console.log(`[notarize] notarization complete for ${appPath}`);
}

exports.default = notarizing;
// Exported for apps/desktop/src/lib/__tests__/notarize-fails-closed.test.ts.
exports.decide = decide;
exports.REQUIRED = REQUIRED;
exports.ESCAPE = ESCAPE;
