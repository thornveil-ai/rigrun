// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-160 — one resolver for the credential path, honoured by both
 * processes; and P0-112 — every way of failing to load it is loud.
 *
 * The server writes the local-owner credential into `envutil.DataDir()`, which
 * honours `RIGRUN_DATA_DIR`. `ipc/auth.ts` hardcoded
 * `join(homedir(), '.rigrun', 'local-credential.json')`. Any install that set
 * the variable therefore provisioned a credential at one path and looked for it
 * at another, and the miss was reported as a quiet "no local credential" —
 * indistinguishable from "this server does not use authentication". That is
 * P0-70 (the desktop running with no authority) reached through a different
 * door, and P0-112 is what makes it load-bearing.
 *
 * The Go side of this contract is asserted in
 * `go-server/internal/envutil/datadir_test.go`; these are its mirror. If the
 * two ever disagree about trimming, or about which variable wins, the desktop
 * and its own server go looking in different directories again.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

import { DATA_DIR_ENV_VAR, resolveDataDir } from '../data-dir';
import {
  describeLocalCredentialFailure,
  loadLocalCredential,
  localCredentialPath,
} from '../local-credential';

let saved: string | undefined;
let savedProfile: string | undefined;
let savedHome: string | undefined;
/** Stands in for RIGRUN_DATA_DIR. */
let scratch = '';
/** Stands in for the home directory, and is deliberately NOT `scratch`. */
let fakeHome = '';

// THE HOME DIRECTORY IS MOVED FOR EVERY TEST IN THIS FILE, not just the ones
// that need it. Same rule as `go-server/internal/testhome`, and for the same
// reason it exists there: while proving the reverted code fails, the reverted
// resolver fell back to `homedir()` and these tests read the DEVELOPER'S REAL
// `~/.rigrun/local-credential.json` — the actual admin password for the live
// server on this machine appeared in an assertion diff. A test that reaches the
// real profile is not a test, and "this one obviously does not touch home" is
// exactly the judgement that turns out to be wrong.
//
// `os.homedir()` reads USERPROFILE (Windows) / HOME (POSIX) on every call, so
// moving the environment is sufficient and needs no module mock.
beforeEach(() => {
  saved = process.env[DATA_DIR_ENV_VAR];
  savedProfile = process.env.USERPROFILE;
  savedHome = process.env.HOME;
  delete process.env[DATA_DIR_ENV_VAR];
  scratch = mkdtempSync(join(tmpdir(), 'rigrun-datadir-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'rigrun-fakehome-'));
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
});

afterEach(() => {
  if (saved === undefined) delete process.env[DATA_DIR_ENV_VAR];
  else process.env[DATA_DIR_ENV_VAR] = saved;
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('P3-160: the data directory resolver', () => {
  it('defaults to ~/.rigrun when the variable is not set', () => {
    expect(resolveDataDir()).toBe(join(fakeHome, '.rigrun'));
    expect(homedir()).toBe(fakeHome); // the isolation above is in force
  });

  it('honours RIGRUN_DATA_DIR', () => {
    process.env[DATA_DIR_ENV_VAR] = scratch;
    expect(resolveDataDir()).toBe(scratch);
  });

  it('trims surrounding whitespace, as envutil.resolveDataDir does', () => {
    // A compose file or a shell script routinely leaves a trailing space. Go
    // does strings.TrimSpace; if this side did not, " /data" and "/data" would
    // be two different directories to two processes sharing one profile.
    process.env[DATA_DIR_ENV_VAR] = '  ' + scratch + '  ';
    expect(resolveDataDir()).toBe(scratch);
  });

  it('treats an all-whitespace value as unset, as Go does', () => {
    process.env[DATA_DIR_ENV_VAR] = '   ';
    expect(resolveDataDir()).toBe(join(fakeHome, '.rigrun'));
  });

  it('puts the credential where localowner.Path() writes it', () => {
    process.env[DATA_DIR_ENV_VAR] = scratch;
    // go-server/internal/server/localowner: Path(home) =
    // filepath.Join(home, "local-credential.json"), home = envutil.DataDir().
    expect(localCredentialPath()).toBe(join(scratch, 'local-credential.json'));
  });

  it('is re-read on every call, not frozen at import', () => {
    // The value is handed to the spawned server in its environment. A captured
    // copy would be a second source of truth, which is the defect itself.
    process.env[DATA_DIR_ENV_VAR] = scratch;
    const first = resolveDataDir();
    const other = mkdtempSync(join(tmpdir(), 'rigrun-datadir-b-'));
    try {
      process.env[DATA_DIR_ENV_VAR] = other;
      expect(resolveDataDir()).toBe(other);
      expect(first).toBe(scratch);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('P0-112: loading the credential never fails quietly', () => {
  function write(contents: string) {
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, 'local-credential.json'), contents, 'utf8');
  }

  beforeEach(() => {
    process.env[DATA_DIR_ENV_VAR] = scratch;
  });

  it('reads a credential written to RIGRUN_DATA_DIR', () => {
    write(JSON.stringify({ user_id: 'u1', username: 'local-owner', password: 'sekret' }));
    const result = loadLocalCredential();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.username).toBe('local-owner');
    expect(result.password).toBe('sekret');
    expect(result.path).toBe(join(scratch, 'local-credential.json'));
  });

  it('does NOT find a credential in ~/.rigrun when RIGRUN_DATA_DIR points elsewhere', () => {
    // The exact shape of P3-160: the server provisioned into the redirected
    // directory, and the old code looked in the home directory regardless. A
    // credential is planted in the home directory so that looking in the wrong
    // place SUCCEEDS -- a test where both places are empty cannot tell the two
    // apart.
    mkdirSync(join(fakeHome, '.rigrun'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.rigrun', 'local-credential.json'),
      JSON.stringify({ username: 'local-owner', password: 'wrong-place' }),
      'utf8',
    );
    const result = loadLocalCredential();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing');
    expect(result.path.startsWith(scratch), 'looked in ' + result.path).toBe(true);
  });

  it('names the path AND the variable that chose it when it cannot find one', () => {
    const result = loadLocalCredential();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const message = describeLocalCredentialFailure(result);
    expect(message).toContain(scratch);
    expect(message).toContain(DATA_DIR_ENV_VAR);
  });

  it('does not mention the variable when it is not set', () => {
    // Telling someone about an environment variable they never touched sends
    // them looking in the wrong direction.
    delete process.env[DATA_DIR_ENV_VAR];
    const result = loadLocalCredential();
    expect(result.ok, 'a credential was found in what should be an empty home').toBe(false);
    if (result.ok) return;
    expect(result.path).toBe(join(fakeHome, '.rigrun', 'local-credential.json'));
    expect(describeLocalCredentialFailure(result)).not.toContain(DATA_DIR_ENV_VAR);
  });

  it('distinguishes malformed from missing', () => {
    write('{ not json at all');
    const result = loadLocalCredential();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('malformed');
    expect(describeLocalCredentialFailure(result)).toContain('Delete it and restart');
  });

  it('distinguishes incomplete from missing', () => {
    write(JSON.stringify({ username: 'local-owner' }));
    const result = loadLocalCredential();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('incomplete');
  });

  it('refuses an empty username or password rather than posting it', () => {
    write(JSON.stringify({ username: 'local-owner', password: '' }));
    const result = loadLocalCredential();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('incomplete');
  });

  it('reports a directory in place of the file as unreadable, not missing', () => {
    // A restore or a bad install can leave one. It is emphatically not "the
    // server has not run yet", and must not be reported as such.
    mkdirSync(join(scratch, 'local-credential.json'), { recursive: true });
    const result = loadLocalCredential();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unreadable');
    expect(describeLocalCredentialFailure(result)).toContain('could not read');
  });
});
