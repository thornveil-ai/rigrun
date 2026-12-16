// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1761 -- a credential RigRun cannot parse gets re-issued IN THE
 * APP, and a credential it CAN parse is never touched.
 *
 * WHAT THIS IS ABOUT. `localowner.Ensure` refuses to re-mint over a credential
 * file it cannot parse, which is correct: a phone may already be paired with
 * the old secret and silently rotating it would break that pairing with no
 * explanation. `cmd/serve/main.go:1409` then log.Fatalf()s, the desktop's
 * supervisor restarts three times and gives up, and the user reads "RigRun's
 * server is not running ... RigRun keeps watching, and this screen clears by
 * itself the moment it comes up" beside an inert Check again -- a promise the
 * product has already abandoned.
 *
 * The server's own line names the cure: "exists but could not be read (delete
 * it to reissue)". RigRun does its own setup, so it performs the cure.
 *
 * THE LOAD-BEARING HALF IS THE REFUSAL, not the rename. Moving a WORKING
 * credential aside destroys a secret and breaks a pairing, so this must not be
 * a button that fires on a stale classification. Every refusal arm below is a
 * case where the file must survive.
 *
 * SAFETY: USERPROFILE, HOME and RIGRUN_DATA_DIR are redirected into a scratch
 * directory for every case in this file, for the reason local-credential.test.ts
 * records -- while proving the reverted code fails, a resolver fallback read
 * the developer's REAL ~/.rigrun/local-credential.json and the live admin
 * password appeared in an assertion diff. This file RENAMES files, so the cost
 * of reaching the real profile is higher still.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DATA_DIR_ENV_VAR } from '../data-dir';
import {
  isReissuable,
  loadLocalCredential,
  localCredentialPath,
  quarantinePath,
  quarantineUnusableCredential,
} from '../local-credential';

let savedDataDir: string | undefined;
let savedProfile: string | undefined;
let savedHome: string | undefined;
let scratch = '';
let fakeHome = '';

const GOOD_CREDENTIAL = JSON.stringify(
  {
    user_id: '6c2f0a9e-0000-4000-8000-000000000001',
    username: 'local-owner',
    password: 'x'.repeat(47),
    note: 'RigRun created this so the desktop app can sign in to the server.',
  },
  null,
  2,
);

beforeEach(() => {
  savedDataDir = process.env[DATA_DIR_ENV_VAR];
  savedProfile = process.env.USERPROFILE;
  savedHome = process.env.HOME;
  scratch = mkdtempSync(join(tmpdir(), 'rigrun-64a-datadir-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'rigrun-64a-home-'));
  process.env[DATA_DIR_ENV_VAR] = scratch;
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env[DATA_DIR_ENV_VAR];
  else process.env[DATA_DIR_ENV_VAR] = savedDataDir;
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('reissue is offered only where it is the cure (P0-1761)', () => {
  it('the scratch profile really is where the credential resolves', () => {
    // The whole file depends on this. A redirect that silently did not take
    // would make every case below operate on the developer's real profile.
    expect(localCredentialPath()).toBe(join(scratch, 'local-credential.json'));
  });

  it('classifies the two unusable states as re-issuable and the other two as not', () => {
    expect(isReissuable('malformed')).toBe(true);
    expect(isReissuable('incomplete')).toBe(true);
    // `missing`: there is nothing to move aside, and waiting IS the cure.
    expect(isReissuable('missing')).toBe(false);
    // `unreadable`: the read failed, so NOTHING is known about the contents.
    // The file may be perfectly valid and merely locked. Quarantining here
    // would destroy a working pairing on the strength of a transient error.
    expect(isReissuable('unreadable')).toBe(false);
  });

  it('moves a MALFORMED credential aside and leaves its bytes on disk', () => {
    const path = localCredentialPath();
    writeFileSync(path, '{ this is not json', 'utf8');

    const before = loadLocalCredential();
    expect(before.ok).toBe(false);
    if (!before.ok) expect(before.reason).toBe('malformed');

    const outcome = quarantineUnusableCredential();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error(outcome.error);

    // The wall is gone: `Ensure` now sees ENOENT and mints a fresh credential.
    expect(existsSync(path)).toBe(false);
    expect(loadLocalCredential().ok).toBe(false);
    const after = loadLocalCredential();
    if (!after.ok) expect(after.reason).toBe('missing');

    // RENAMED, NOT DELETED. It is a secret the user may have copied, and
    // go-server's own note warns a device may be paired with it.
    expect(outcome.quarantinedTo).toBe(quarantinePath());
    expect(readFileSync(outcome.quarantinedTo, 'utf8')).toBe('{ this is not json');
  });

  it('moves an INCOMPLETE credential aside', () => {
    const path = localCredentialPath();
    writeFileSync(path, JSON.stringify({ username: 'local-owner' }), 'utf8');

    const outcome = quarantineUnusableCredential();
    expect(outcome.ok).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // THE REFUSALS. Each of these is a file that must still be there afterwards.
  // -------------------------------------------------------------------------

  it('REFUSES to move a credential that reads correctly, and says why', () => {
    const path = localCredentialPath();
    writeFileSync(path, GOOD_CREDENTIAL, 'utf8');

    const outcome = quarantineUnusableCredential();
    expect(
      outcome.ok,
      'a working credential was moved aside. A phone paired with it has just ' +
        'lost its pairing, for nothing.',
    ).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect(outcome.error).toMatch(/reads correctly/i);

    // Untouched, byte for byte.
    expect(readFileSync(path, 'utf8')).toBe(GOOD_CREDENTIAL);
    expect(existsSync(quarantinePath())).toBe(false);
  });

  it('REFUSES when there is no credential at all', () => {
    const outcome = quarantineUnusableCredential();
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect(outcome.error).toMatch(/missing/);
    expect(existsSync(quarantinePath())).toBe(false);
  });

  it('a second reissue replaces the previous quarantine rather than failing', () => {
    const path = localCredentialPath();

    writeFileSync(path, 'first corruption', 'utf8');
    expect(quarantineUnusableCredential().ok).toBe(true);

    writeFileSync(path, 'second corruption', 'utf8');
    const second = quarantineUnusableCredential();
    expect(
      second.ok,
      'the second reissue failed because the first quarantine file was in the ' +
        'way. A user who hits this twice is back at the permanent wall.',
    ).toBe(true);
    expect(readFileSync(quarantinePath(), 'utf8')).toBe('second corruption');
  });

  // -------------------------------------------------------------------------
  // FALSIFICATION, the other direction: the fix must FAIL on a planted defect.
  //
  // The defect this whole item guards against is a quarantine that does not
  // check what it is destroying. It is planted here as a deliberate re-
  // implementation that trusts a classification instead of re-reading, which is
  // exactly the shape a "simplification" of the real function would take.
  // -------------------------------------------------------------------------

  it('a quarantine that trusts a stale classification destroys a good credential', () => {
    const path = localCredentialPath();
    writeFileSync(path, GOOD_CREDENTIAL, 'utf8');

    // The renderer read the file a moment ago and it was malformed; the server
    // has since written a good one. This is the stale classification.
    const staleReason = 'malformed' as const;

    function naiveQuarantine(reason: typeof staleReason): void {
      if (isReissuable(reason)) {
        writeFileSync(quarantinePath(), readFileSync(path, 'utf8'), 'utf8');
        rmSync(path, { force: true });
      }
    }

    naiveQuarantine(staleReason);
    expect(
      existsSync(path),
      'the planted defect did not destroy the credential, so this experiment ' +
        'proves nothing about the real function refusing to',
    ).toBe(false);

    // Restore the situation and show the shipped function surviving it.
    writeFileSync(path, GOOD_CREDENTIAL, 'utf8');
    rmSync(quarantinePath(), { force: true });
    expect(quarantineUnusableCredential().ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(GOOD_CREDENTIAL);
  });
});
