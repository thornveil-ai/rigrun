// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-175 — proved by running the real bootstrap, not by reading it.
 *
 * `backend-not-started-readiness.test.ts` proves what `declareBackendNotStarted`
 * does. It cannot prove that index.ts calls it, and the tempting way to close
 * that gap — `expect(source).toContain(...)` — is the exact anti-pattern that
 * kept P0-161's broken guard alive for a wave: its only test asserted that the
 * source contained the condition, so when the condition was wrong the test
 * defended the bug. See the block in local-credential-startup.test.ts that had
 * to be deleted for that reason.
 *
 * So this spawns the real `electron` binary on the compiled bootstrap with
 * `RIGRUN_BACKEND_PORT` set to a value that is not a port number.
 * resolveBackendPort() rejects that from a pure parse, before it binds
 * anything, so `startBackend()` returns 'port-unavailable' having spawned no
 * process and touched no address — which is the exact branch that used to leave
 * the renderer on a startup screen with no end and nothing to press.
 *
 * SAFETY. That branch's `healthUrl` is the DEFAULT port, which on this
 * workstation may be a live backend. The harness counts every call through the
 * app's own `pinnedFetch` and the case below asserts the count is zero — so
 * this file proves the safety property as well as the repair, rather than
 * relying on a reading of the code.
 *
 * Honest limit: this is not an installed, signed, asar-packed app.
 * `app.isPackaged` is false, so the renderer loads the dev URL and does not
 * paint. The subject is the main process's state, which does not depend on it.
 *
 * THE FIXTURE, AND WHY THIS FILE MATERIALISES IT -- FINISH.md P0-2361.
 * -------------------------------------------------------------------
 * This file used to depend, silently, on a build output that no clone has.
 * `startBackend()` checks `existsSync(getBackendPath())` BEFORE it resolves
 * the port, so with no binary on disk it returns 'binary-missing' and
 * `RIGRUN_BACKEND_PORT=not-a-port` is never parsed. The app then runs in
 * external-backend mode: readiness carries no detail, no offending port, and
 * the health probe DOES open a socket to the default port. Three of the cases
 * below then failed -- in product language, about a product that was fine.
 * Measured by lane 65C: materialise the tree, 3 failed; copy
 * `resources/backend/rigrun-server.exe` in and change nothing else, 8 passed.
 *
 * Two things are done about it, and the first is not a skip.
 *
 *  1. THE FIXTURE IS MADE, because this branch never runs it. Every outcome
 *     of `resolveBackendPort('not-a-port')` returns before a single spawn,
 *     so what the guard needs is a FILE at that path, not a server. When no
 *     real binary is anywhere `getBackendPath()` looks, a marked placeholder
 *     is written there and removed afterwards; a real binary is never
 *     touched, and the placeholder is deleted only if its marker is still in
 *     it. The assertions keep every bit of their force: the branch reached is
 *     the same branch the real binary reaches, which is why 65C's swap
 *     produced 8 passes without changing a line of this file.
 *  2. IT IS STILL DETECTED. The harness reports the path `getBackendPath()`
 *     returned and whether it resolved, and `requireHarness()` turns a
 *     'binary-missing' run into COULD NOT CHECK -- naming the instrument
 *     fault -- rather than letting six assertions about port resolution fire
 *     against a run in which no port was ever resolved. If step 1 ever fails
 *     (a read-only tree, a path change), this is what says so.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');
const HARNESS = path.join(__dirname, 'backend-not-started-startup.electron.cjs');

function electronBinary(): string | null {
  try {
    const pkgDir = path.join(REPO, 'node_modules', 'electron');
    const rel = readFileSync(path.join(pkgDir, 'path.txt'), 'utf8').trim();
    const bin = path.join(pkgDir, 'dist', rel);
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

function canRunElectron(): boolean {
  if (electronBinary() === null) return false;
  if (process.platform === 'linux') {
    return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  }
  return true;
}

/**
 * The candidates `getBackendPath()` walks in dev, in its order. Mirrored
 * rather than imported because importing it would pull in `electron`'s `app`,
 * which does not exist in the vitest process -- and a mock of it would make
 * this a test of the mock. Drift is caught by the harness, which asks the
 * real function and reports what it got: if these two ever disagree,
 * `backendBinaryPresent` comes back false and the run says COULD NOT CHECK.
 */
const BACKEND_EXT = process.platform === 'win32' ? '.exe' : '';
const BACKEND_DEV_PATH = path.join(REPO, 'resources', 'backend', `rigrun-server${BACKEND_EXT}`);
const GO_SERVER_DIR = path.join(REPO, '..', 'go-server');
const BACKEND_CANDIDATES = [
  BACKEND_DEV_PATH,
  path.join(GO_SERVER_DIR, 'cmd', 'serve', `serve${BACKEND_EXT}`),
  path.join(GO_SERVER_DIR, `rigrun-server${BACKEND_EXT}`),
  path.join(GO_SERVER_DIR, `serve${BACKEND_EXT}`),
];

/**
 * Written into the placeholder and required to still be there before it is
 * deleted. A developer's real binary is a build output that takes minutes to
 * reproduce; an unconditional `rm` of that path on the way out is a worse
 * defect than the one this fixes.
 */
const PLACEHOLDER_MARKER = 'RIGRUN-TEST-PLACEHOLDER-P0-2361';
const PLACEHOLDER_BODY =
  `${PLACEHOLDER_MARKER}\n` +
  'Not an executable. Written by backend-not-started-startup.test.ts so that\n' +
  "startBackend()'s existsSync() guard passes and the port-resolution branch\n" +
  'under test is reached. That branch returns before any spawn, so this file\n' +
  'is never run. It is deleted when the suite finishes. If you are reading it\n' +
  'in a working tree, a test run was killed -- delete it and rebuild the real\n' +
  'backend with: npm run build:backend:win\n';

function resolveBackendBinary(): string | null {
  for (const candidate of BACKEND_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Non-null only while a placeholder THIS run wrote is on disk. */
let placeholderWritten: string | null = null;

function ensureBackendBinaryFixture(): void {
  if (resolveBackendBinary() !== null) return;
  mkdirSync(path.dirname(BACKEND_DEV_PATH), { recursive: true });
  writeFileSync(BACKEND_DEV_PATH, PLACEHOLDER_BODY, 'utf8');
  placeholderWritten = BACKEND_DEV_PATH;
}

function removeBackendBinaryFixture(): void {
  const written = placeholderWritten;
  placeholderWritten = null;
  if (written === null) return;
  try {
    if (!existsSync(written)) return;
    // Only ours. If anything replaced it with a real binary while the suite
    // ran, leave it alone.
    if (!readFileSync(written, 'utf8').includes(PLACEHOLDER_MARKER)) return;
    rmSync(written, { force: true });
  } catch {
    // A failure to clean up is not a failure of the assertions, and the file
    // says what it is and how to remove it.
  }
}

interface HarnessResult {
  readinessState: string | null;
  readinessUrl: string | null;
  readinessDetail: string | null;
  readinessOffendingPort: string | null;
  outboundFetches: number;
  outboundUrls: string[];
  windowCreated: boolean;
  /** FINISH.md P0-2361 -- what `getBackendPath()` returned, in the app. */
  backendBinaryPath: string | null;
  /** ...and whether it was there. `null` means the harness could not ask. */
  backendBinaryPresent: boolean | null;
  error: string | null;
}

let harness: HarnessResult | null = null;
let harnessStdout = '';
let harnessStderr = '';
let harnessStatus: number | null = null;

const maybe = canRunElectron() ? describe : describe.skip;

maybe('P0-175 a bootstrap that could not start a server says so, in a real main process', () => {
  beforeAll(() => {
    // FINISH.md P0-2361. Before the compile, because a missing fixture is not
    // a reason to spend two minutes on tsc first.
    ensureBackendBinaryFixture();
    execFileSync('npx', ['tsc', '-p', 'electron/tsconfig.json'], {
      cwd: REPO,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });

    const userData = mkdtempSync(path.join(tmpdir(), 'rigrun-noserver-ud-'));
    try {
      const run = spawnSync(electronBinary() as string, [HARNESS], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 150_000,
        env: {
          ...process.env,
          RIGRUN_HARNESS_USERDATA: userData,
          // The forcing function. Not a port number, so the resolution fails in
          // a parse rather than by probing or binding anything.
          RIGRUN_BACKEND_PORT: 'not-a-port',
          RIGRUN_UPDATER_DISABLED: '1',
          RIGRUN_CERT_PINS: '',
          RIGRUN_CERT_PIN_REQUIRED: '',
          ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
        },
      });
      harnessStdout = run.stdout ?? '';
      harnessStderr = run.stderr ?? '';
      harnessStatus = run.status;
      const line = harnessStdout
        .split(/\r?\n/)
        .find((l) => l.startsWith('RIGRUN_NOSERVER_RESULT='));
      if (line) {
        harness = JSON.parse(line.slice('RIGRUN_NOSERVER_RESULT='.length)) as HarnessResult;
      }
    } finally {
      rmSync(userData, { recursive: true, force: true });
    }
  }, 240_000);

  afterAll(() => {
    removeBackendBinaryFixture();
  });

  function requireHarness(): HarnessResult {
    if (!harness) {
      throw new Error(
        `harness produced no result (exit=${harnessStatus})\n` +
          `--- stdout ---\n${harnessStdout}\n--- stderr ---\n${harnessStderr}`,
      );
    }
    // FINISH.md P0-2361 -- the third exit code, in a runner that has two.
    //
    // Every case below is about what the app does when port resolution FAILS.
    // If the bootstrap never reached port resolution, none of them is about
    // the product, and three of them accuse it in its own vocabulary -- "the
    // bootstrap probed an address it could not take", "a user ... was sent to
    // investigate port 8787". Both sentences are false in that run. So the
    // instrument fault is named FIRST, and it is a failure rather than a skip,
    // because a fixture this file now materialises itself should never be
    // absent and a silent green would hide the day it is.
    if (harness.backendBinaryPresent === false) {
      throw new Error(
        'COULD NOT CHECK (exit-2 class, not a product defect): the Electron bootstrap ' +
          `found no backend binary at ${harness.backendBinaryPath}, so startBackend() ` +
          "returned 'binary-missing' and RIGRUN_BACKEND_PORT was never parsed. The app " +
          'ran in external-backend mode; readiness carries no detail and no offending ' +
          'port, and the health probe opened a socket to the default port. Nothing ' +
          'about port resolution was verified. That binary is a gitignored build ' +
          'output (.gitignore:172 `*.exe`), and this file writes its own placeholder ' +
          'when none is present -- so this message means the placeholder could not be ' +
          `written to ${BACKEND_DEV_PATH}, or getBackendPath() no longer looks there.`,
      );
    }
    if (harness.backendBinaryPresent === null) {
      throw new Error(
        'COULD NOT CHECK (exit-2 class, not a product defect): the harness could not ask ' +
          `the app where its backend binary is. getBackendPath() reported: ${harness.backendBinaryPath}`,
      );
    }
    return harness;
  }

  it('ran and reported no internal error', () => {
    const r = requireHarness();
    expect(r.error, r.error ?? '').toBeNull();
  });

  it('leaves a readiness state behind instead of the null the renderer reads as "starting"', () => {
    const r = requireHarness();
    expect(
      r.readinessState,
      'the real bootstrap left readiness at null on the one path where it KNOWS no ' +
        'server exists. The renderer reads null as "the watcher has not spoken yet" ' +
        'and renders the startup screen — forever, with nothing to press, behind a ' +
        'modal that had just said the server did not start.',
    ).not.toBeNull();
    expect(r.readinessState).toBe('unreachable');
  });

  it("does not claim the server is 'gone' — nothing was there to leave", () => {
    expect(requireHarness().readinessState).not.toBe('gone');
  });

  it('carries a sentence a person can act on, and names where it looked', () => {
    const r = requireHarness();
    // FINISH.md P3-279. This used to assert /could not start its own server/i,
    // which was index.ts's own generic line — true, and incapable of naming the
    // cause, because index.ts never had it. What arrives now is the resolver's
    // own sentence, and the resolver is the only thing that knows.
    expect(r.readinessDetail ?? '').toMatch(/not a port number/i);
    expect(r.readinessUrl ?? '').toMatch(/^https?:\/\//);
  });

  // ------------------------------------------------------------------ P3-279
  // 39B claimed this screen 'names the port'. 39D checked it in the packaged
  // app and refuted that half: it named http://localhost:8787/health first,
  // then a randomly allocated port, and never `not-a-port` — the value the run
  // had actually been given. These are that refutation, turned into assertions,
  // at the layer where the value is decided.
  it('names the value the caller supplied, verbatim', () => {
    const r = requireHarness();
    expect(
      r.readinessOffendingPort,
      'the readiness state carries no offending value, so every surface downstream ' +
        'has nothing to name but the address it fell back to — which is how a user ' +
        'who typed RIGRUN_BACKEND_PORT=not-a-port was sent to investigate port 8787.',
    ).toBe('not-a-port');
    expect(r.readinessDetail ?? '').toContain('not-a-port');
  });

  it('does not put the default port in the sentence that explains the failure', () => {
    const r = requireHarness();
    // The URL field may still hold the default — it is where the watcher was
    // pointed, and it is honest about that. The DETAIL must not, because the
    // detail is the explanation, and 8787 explains nothing here: it was never
    // tried. Naming a port the user did not supply, in an error about a port,
    // is worse than naming none.
    expect(
      r.readinessDetail ?? '',
      'the explanation names 8787, a port this run never attempted and the user ' +
        'never mentioned',
    ).not.toContain('8787');
  });

  it('opened no socket to establish it', () => {
    const r = requireHarness();
    expect(
      r.outboundFetches,
      'the bootstrap probed an address it could not take — most likely someone ' +
        `else's server — which would report a stranger's backend as ours. Saw: ` +
        r.outboundUrls.join(', '),
    ).toBe(0);
  });

  it('still put a window on screen, because the window never needed the server', () => {
    // P0-165's property, re-confirmed on the worst startup path there is.
    expect(requireHarness().windowCreated).toBe(true);
  });
});
