// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-110 — the macOS notarization hook must refuse, not skip.
 *
 * `rigrun-desktop/scripts/notarize.js` used to end its missing-credentials
 * branch with a `console.log` and a bare `return`. Combined with
 * `hardenedRuntime: true` and a nested Mach-O at
 * Contents/Resources/backend/rigrun-server, that produces a signed-but-
 * unnotarized bundle — which macOS will not open at all, because it blocks the
 * Electron Framework on a Team ID mismatch and "Open Anyway" does not apply to
 * it. open-webui/desktop#127 shipped precisely that, from precisely this
 * configuration.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS CAN AND CANNOT PROVE
 * ---------------------------------------------------------------------------
 * It proves the DECISION: which environments produce an artifact and which
 * produce an exception. That is the half that was wrong, and it is testable on
 * any platform because `decide()` is a pure function of the environment.
 *
 * It proves nothing about notarization itself. No machine in this project has
 * ever run the macOS packaging leg (FINISH.md P5-7), and this suite runs on
 * Windows, where `codesign` does not exist. A successful notarization is not
 * demonstrable here and is not claimed. What IS demonstrable here is the
 * failure direction, and the failure direction is the whole point of the item:
 * a pipeline that cannot notarize must stop, not publish.
 */

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const hook = require_(
  path.resolve(__dirname, '../../../../../scripts/notarize.js')
) as {
  decide: (
    env: Record<string, string | undefined>,
    platform: string
  ) => { action: 'skip' | 'notarize' | 'refuse'; reason: string };
  default: (context: unknown) => Promise<void>;
  REQUIRED: string[];
  ESCAPE: string;
};

const FULL = {
  APPLE_ID: 'jesse@example.com',
  APPLE_APP_SPECIFIC_PASSWORD: 'abcd-efgh-ijkl-mnop',
  APPLE_TEAM_ID: 'TEAM123456',
};

describe('P0-110 notarize.js fails closed', () => {
  it('notarizes when all three credentials are present', () => {
    expect(hook.decide({ ...FULL }, 'darwin').action).toBe('notarize');
  });

  it('REFUSES on macOS when no credentials are set', () => {
    const v = hook.decide({}, 'darwin');
    expect(v.action).toBe('refuse');
    expect(v.reason).toContain('cannot be notarized');
  });

  // The single most valuable case: one mistyped secret name. The old code
  // treated it identically to "developer on a laptop" and shipped.
  it.each(hook.REQUIRED)('REFUSES when only %s is missing', (missing) => {
    const env: Record<string, string | undefined> = { ...FULL };
    delete env[missing];
    const v = hook.decide(env, 'darwin');
    expect(v.action).toBe('refuse');
    expect(v.reason).toContain('PARTIAL');
  });

  it('treats an empty-string secret as missing, because that is what an unset GitHub secret expands to', () => {
    const v = hook.decide({ ...FULL, APPLE_TEAM_ID: '' }, 'darwin');
    expect(v.action).toBe('refuse');
  });

  it('the escape hatch cannot rescue a PARTIALLY configured release', () => {
    const env: Record<string, string | undefined> = { ...FULL, [hook.ESCAPE]: '1' };
    delete env.APPLE_TEAM_ID;
    const v = hook.decide(env, 'darwin');
    expect(v.action).toBe('refuse');
  });

  it('allows a deliberately unsigned local build, loudly', () => {
    const v = hook.decide({ [hook.ESCAPE]: '1' }, 'darwin');
    expect(v.action).toBe('skip');
    expect(v.reason).toContain('must not be distributed');
  });

  it('the escape hatch is exact-valued, so a stray truthy string does not disable the gate', () => {
    for (const value of ['true', 'yes', '0', 'on', ' 1']) {
      expect(hook.decide({ [hook.ESCAPE]: value }, 'darwin').action).toBe('refuse');
    }
  });

  it('is inert on every non-macOS platform', () => {
    for (const platform of ['win32', 'linux', 'mas']) {
      expect(hook.decide({}, platform).action).toBe('skip');
    }
  });

  it('the exported hook THROWS, rather than resolving, when the decision is refuse', async () => {
    const context = {
      electronPlatformName: 'darwin',
      appOutDir: '/tmp/nope',
      packager: { appInfo: { productFilename: 'RigRun' } },
    };
    const saved = { ...process.env };
    for (const k of [...hook.REQUIRED, hook.ESCAPE]) delete process.env[k];
    try {
      await expect(hook.default(context)).rejects.toThrow(/REFUSING to produce a macOS artifact/);
    } finally {
      Object.assign(process.env, saved);
    }
  });
});
