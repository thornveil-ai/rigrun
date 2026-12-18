// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P4-30 — the desktop suite cannot reach the real home directory.
 *
 * A desktop test read the developer's actual `~/.rigrun/local-credential.json`
 * and printed his live local admin password in an assertion diff. Wave 32 fixed
 * the two files that were known to do it. This asserts the property for the
 * whole suite instead, because the go-server incident this mirrors (P1-26, a
 * test run that locked Jesse out of his own account) was caused by a package
 * that never mentioned `~/.rigrun` in its own source and reached it three call
 * levels down.
 *
 * It is a BEHAVIOURAL check on `os.homedir()`, not a check that
 * `vitest.setup.ts` contains a particular line, so deleting the isolation fails
 * here rather than being reworded around.
 *
 * Note what it does NOT do: it never learns the real home, and neither does any
 * other test. There is no assertion of the form "homedir() !== <the real one>"
 * because writing one would require putting the real path somewhere a test can
 * read it, which is the thing being prevented.
 */

import { describe, it, expect } from 'vitest';
import { homedir, tmpdir } from 'node:os';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { TEST_HOME_ROOT, isolateHomeForEachTest } from '../../../../../test-home';

function resolved(p: string): string {
  try {
    return realpathSync(p).split(path.sep).join('/').toLowerCase();
  } catch {
    return p.split(path.sep).join('/').toLowerCase();
  }
}

describe('P4-30 desktop tests run against an isolated home directory', () => {
  it('os.homedir() points inside the temp directory, not a real profile', () => {
    const home = resolved(homedir());
    expect(home.startsWith(resolved(tmpdir()))).toBe(true);
  });

  it('and specifically inside the directory this suite owns', () => {
    expect(resolved(homedir()).startsWith(resolved(TEST_HOME_ROOT))).toBe(true);
  });

  it('the isolated home already has a .rigrun, so nothing falls back on creating one elsewhere', () => {
    const dotRigrun = path.join(homedir(), '.rigrun');
    expect(existsSync(dotRigrun)).toBe(true);
    // Without the second half this assertion passes against the REAL home,
    // which also has a .rigrun — that is exactly the state it is guarding
    // against.
    expect(resolved(dotRigrun).startsWith(resolved(TEST_HOME_ROOT))).toBe(true);
  });

  it('writing to ~/.rigrun lands in the isolated home', () => {
    const target = path.join(homedir(), '.rigrun', 'p4-30-probe.json');
    writeFileSync(target, '{"probe":true}');
    expect(readFileSync(target, 'utf8')).toBe('{"probe":true}');
    expect(resolved(target).startsWith(resolved(TEST_HOME_ROOT))).toBe(true);
  });

  it('HOMEDRIVE/HOMEPATH cannot be reassembled into the real profile', () => {
    expect(process.env.HOMEDRIVE).toBeUndefined();
    expect(process.env.HOMEPATH).toBeUndefined();
  });
});

describe('P4-30 the per-test escalation gives each test its own home', () => {
  // This is the half that `internal/testhome` does NOT provide, and the reason
  // 32A watched one test writing to ~/.rigrun take eighteen unrelated tests
  // down: Isolate() redirects per package, so everything in a package shares
  // one directory.
  isolateHomeForEachTest();

  const seen: string[] = [];

  it('first test writes a marker', () => {
    seen.push(homedir());
    mkdirSync(path.join(homedir(), '.rigrun'), { recursive: true });
    writeFileSync(path.join(homedir(), '.rigrun', 'marker'), 'from the first test');
  });

  it('second test cannot see it', () => {
    seen.push(homedir());
    expect(seen[0]).not.toBe(seen[1]);
    expect(existsSync(path.join(homedir(), '.rigrun', 'marker'))).toBe(false);
  });
});
