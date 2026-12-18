// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P4-30 — desktop tests must not be able to reach the real home
 * directory.
 *
 * ---------------------------------------------------------------------------
 * WHY
 * ---------------------------------------------------------------------------
 * While wave 32 was proving its reverted code failed, `local-credential.test.ts`
 * fell back to `homedir()` and read the developer's actual
 * `~/.rigrun/local-credential.json`. His live local admin password appeared in
 * an assertion diff. No harm was done — local machine, agent transcript — and
 * 32D fixed its own two files. The gap is that it fixed TWO FILES.
 *
 * `go-server` has an enforced rule for exactly this (`internal/testhome`, filed
 * as P1-26 after a test run locked Jesse out of his own account by writing real
 * lockout counters). Its package comment states the lesson that matters here:
 * deciding per test which ones "touch the home directory" is the reasoning that
 * failed, because the package that did it never mentioned `~/.rigrun` in its own
 * source — it reached the home three call levels down. The desktop side had no
 * rule at all.
 *
 * So this is applied to EVERY test file, whether or not anyone believes it is
 * needed, from `vitest.setup.ts`, which vitest runs before each test file.
 * There is no opt-out and no way to ask this module for the real home: there is
 * no legitimate reason for a test to want one.
 *
 * ---------------------------------------------------------------------------
 * WHY PER FILE, AND NOT ONE DIRECTORY FOR THE WHOLE RUN
 * ---------------------------------------------------------------------------
 * `testhome.Isolate()` redirects HOME once per test BINARY — per package, not
 * per test — and 32A hit what that costs: one test writing to `~/.rigrun` took
 * EIGHTEEN unrelated tests in the same package down with it, because they were
 * all looking at the same directory. Isolation from the developer's home is not
 * the same property as isolation from each other, and the coarse version buys
 * the first at the price of the second.
 *
 * Here the unit is the test FILE. `vitest.setup.ts` runs once per file, so every
 * file gets a directory nothing else can see, and `afterAll` removes it.
 *
 * A file whose own tests interfere with each other can go finer with
 * `isolateHomeForEachTest()` below. That is opt-in rather than the default
 * because a `beforeEach` installed here would run AFTER a test file's own
 * `beforeAll` and silently undo any file that points HOME somewhere on purpose
 * — which is precisely what `local-credential.test.ts` and
 * `auth-login-local.test.ts` do.
 */

import { afterAll, afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Everything this module creates lives under here, so it is one thing to find. */
export const TEST_HOME_ROOT = path.join(tmpdir(), 'rigrun-desktop-test-home');

/**
 * How long a run directory is left alone before another run may delete it.
 * Only ever applied to directories a crashed run left behind — the normal path
 * removes its own directory in `afterAll`.
 */
const STALE_AGE_MS = 2 * 60 * 60 * 1000;

interface SavedEnv {
  HOME: string | undefined;
  USERPROFILE: string | undefined;
  HOMEDRIVE: string | undefined;
  HOMEPATH: string | undefined;
}

function saveEnv(): SavedEnv {
  return {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    HOMEDRIVE: process.env.HOMEDRIVE,
    HOMEPATH: process.env.HOMEPATH,
  };
}

function restoreEnv(saved: SavedEnv): void {
  for (const key of ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH'] as const) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/**
 * Point HOME at `dir`.
 *
 * HOME for POSIX, USERPROFILE for Windows (`os.homedir()` reads USERPROFILE
 * there). HOMEDRIVE/HOMEPATH are cleared for the same reason `internal/testhome`
 * clears them: some libraries reassemble the real profile path out of the pair
 * when USERPROFILE looks unfamiliar.
 */
function pointHomeAt(dir: string): void {
  mkdirSync(path.join(dir, '.rigrun'), { recursive: true });
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  delete process.env.HOMEDRIVE;
  delete process.env.HOMEPATH;
}

/** Best effort: clear out directories a crashed run could not remove itself. */
function pruneStaleRuns(): void {
  let entries: string[];
  try {
    entries = readdirSync(TEST_HOME_ROOT);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_AGE_MS;
  for (const name of entries) {
    const full = path.join(TEST_HOME_ROOT, name);
    try {
      if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
    } catch {
      /* a directory another process owns, or one that vanished. Leave it. */
    }
  }
}

/**
 * Create a private home directory and redirect the process at it for the rest
 * of this test file. Called by `vitest.setup.ts`; not intended to be called
 * from a test.
 *
 * Returns the directory, so a caller that wants to inspect what the tests wrote
 * can.
 */
export function isolateHomeForThisFile(): string {
  mkdirSync(TEST_HOME_ROOT, { recursive: true });
  pruneStaleRuns();

  const saved = saveEnv();
  const home = mkdtempSync(path.join(TEST_HOME_ROOT, `${process.pid}-`));
  pointHomeAt(home);

  afterAll(() => {
    restoreEnv(saved);
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      /* Failing to tidy up is not a reason to fail a test run. */
    }
  });

  return home;
}

/**
 * Opt in to a FRESH home directory per test, for a file whose tests would
 * otherwise see each other's `~/.rigrun`.
 *
 * Call it at the top level of a `describe`, or at module scope. It layers on
 * top of the per-file isolation rather than replacing it, so a file that
 * forgets to call it is still isolated from the developer's home.
 */
export function isolateHomeForEachTest(): void {
  let saved: SavedEnv | null = null;
  let home: string | null = null;

  beforeEach(() => {
    mkdirSync(TEST_HOME_ROOT, { recursive: true });
    saved = saveEnv();
    home = mkdtempSync(path.join(TEST_HOME_ROOT, `${process.pid}-t-`));
    pointHomeAt(home);
  });

  afterEach(() => {
    if (saved) restoreEnv(saved);
    if (home) {
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        /* see above */
      }
    }
    saved = null;
    home = null;
  });
}
