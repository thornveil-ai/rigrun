// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2520 -- the readiness value the restart notice is gated on is
 * STALE at the only moment it is ever read.
 *
 * WHAT P0-2002 BUILT, and it is right as far as it goes. `backend-process.ts`
 * announces every restart it performs, `ipc/auth.ts` pushes it to the trusted
 * window, and `page.tsx` answers by re-running `auth:login-local` -- after
 * `SESSION_EXPIRE`, because `LOGIN_START` is a no-op from 'authenticated'
 * (P0-2002's own finding).
 *
 * WHAT IT IS GATED ON:
 *
 *	if (backendReadiness?.state !== 'ready') return;
 *	restartInvalidatedSession.current = false;
 *	void runLocalSignIn();
 *
 * The comment above it says "the new process has to be answering before there
 * is anything to sign in to". That is the right requirement and this is not a
 * test of it. It is a test of whether that line can TELL.
 *
 * TWO FACTS MAKE IT UNABLE TO.
 *
 *   1. `announceRestart` is called SYNCHRONOUSLY inside the child's `exit`
 *      handler (backend-process.ts, the crash branch) -- deliberately, "at the
 *      decision, not after the new process is up".
 *   2. Readiness only ever changes on a PROBE, and the probe cadence at 'ready'
 *      is 10 seconds (`backend-readiness.ts`, `delay = current?.state ===
 *      'ready' ? 10_000 : POLL_INTERVAL_MS`). There is no exit-driven readiness
 *      publish: 'gone' is reached only by a probe that fails AND finds the
 *      process dead.
 *
 * So no probe can have run between the exit and the announcement, and the value
 * `page.tsx` reads is whatever was published up to ten seconds BEFORE the
 * process died: 'ready'. The gate passes, the one-shot flag is cleared, and the
 * sign-in is made against a socket with nothing behind it -- the supervisor
 * does not even spawn the replacement for another `RESTART_DELAY_MS` (2000).
 * There is no retry: `attemptLocalSignIn` is guarded by `localOwnerSignedIn`,
 * which is true.
 *
 * WHY THIS DRIVES A REAL SERVER RATHER THAN A FAKE CLOCK. The claim is about
 * what a real watcher has published at a real instant. A test that pushes its
 * own readiness values decides the answer it is measuring -- which is exactly
 * how the covering test for P0-2002 passes today: it calls `pushReadiness(GONE)`
 * in the same breath as the restart notice, and nothing in the product does
 * that.
 *
 * SAFETY. The server binds an OS-assigned ephemeral port, never 8787 and never
 * a port in tools/qa/ports.json, and runs against a throwaway RIGRUN_DATA_DIR.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { createServer } from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';

// pinnedFetch does certificate pinning the product needs and a loopback probe
// does not. The watcher under test is the subject; the transport is not.
vi.mock('../net-fetch', () => ({
  pinnedFetch: (url: string, init?: RequestInit) => fetch(url, init),
}));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  startBackendReadinessWatch,
  stopBackendReadinessWatch,
  onBackendReadiness,
  getBackendReadiness,
  __resetBackendReadinessForTests,
  type BackendReadiness,
} from '../backend-readiness';

const BINARY = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'resources',
  'backend',
  process.platform === 'win32' ? 'rigrun-server.exe' : 'rigrun-server',
);

let dataDir = '';
let port = 0;
let child: ChildProcess | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('COULD NOT CHECK: no ephemeral port'));
        return;
      }
      const p = addr.port;
      s.close(() => resolve(p));
    });
  });
}

function startServer(): ChildProcess {
  return spawn(BINARY, ['-port', String(port)], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
    env: {
      ...process.env,
      HOME: dataDir,
      USERPROFILE: dataDir,
      RIGRUN_DATA_DIR: dataDir,
    },
  });
}

async function healthy(ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function until(p: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (p()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  if (!fs.existsSync(BINARY)) {
    throw new Error(
      `COULD NOT CHECK: no server binary at ${BINARY}. ` +
        'Run `npm run build:backend:win` (or the platform equivalent) first.',
    );
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rigrun-66c-'));
  port = await freePort();
}, 60_000);

afterEach(() => {
  stopBackendReadinessWatch();
  __resetBackendReadinessForTests();
});

function cleanupProfileSandboxContainers(profileDir: string): void {
  if (!profileDir) return;
  const ownersDir = path.join(profileDir, 'sandbox', 'owners');
  let owners: string[] = [];
  try {
    owners = fs
      .readdirSync(ownersDir)
      .filter((name) => name.endsWith('.lease'))
      .map((name) => name.slice(0, -'.lease'.length))
      .filter((owner) => /^[0-9a-f]+$/i.test(owner));
  } catch {
    return;
  }
  for (const owner of owners) {
    try {
      const ids = execFileSync(
        'docker',
        [
          'ps',
          '-a',
          '-q',
          '--filter',
          'label=dev.rigrun.sandbox=1',
          '--filter',
          `label=dev.rigrun.sandbox-owner=${owner}`,
        ],
        { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] },
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        execFileSync('docker', ['rm', '-f', ...ids], {
          timeout: 15_000,
          stdio: 'ignore',
        });
      }
    } catch {
      /* docker absent or unreachable */
    }
  }
}

afterAll(async () => {
  if (child && child.pid) {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  child = null;
  cleanupProfileSandboxContainers(dataDir);
  await new Promise((r) => setTimeout(r, 750));
  cleanupProfileSandboxContainers(dataDir);
  // Windows holds the dead process's handles on the profile for a moment, and
  // a teardown that races them fails a suite whose every test passed.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  console.warn(`could not remove the throwaway profile at ${dataDir}`);
});

describe('the readiness value page.tsx gates the restart notice on (P0-2520)', () => {
  it('still says ready at the instant the supervisor would announce the restart', async () => {
    child = startServer();
    expect(await healthy(60_000), 'the server never answered /health').toBe(true);

    const seen: BackendReadiness[] = [];
    const off = onBackendReadiness((r) => seen.push(r));
    // The same injection index.ts makes: the supervisor's own liveness answer.
    startBackendReadinessWatch(`http://127.0.0.1:${port}/health`, {
      isProcessAlive: () => child !== null && !child.killed,
    });
    await until(() => getBackendReadiness()?.state === 'ready', 'the watch to reach ready');

    // THE CRASH. `backend-process.ts` sets `backendProcess = null` first thing
    // in its exit handler and calls `announceRestart('crash')` a few lines
    // later, in the same synchronous turn. This reproduces that order exactly.
    const dying = child;
    child = null;
    const readinessAtAnnounce = getBackendReadiness();
    process.kill(dying.pid as number, 'SIGKILL');

    expect(
      readinessAtAnnounce?.state,
      'if this is not "ready" the gate in page.tsx is doing its job and this row is wrong',
    ).toBe('ready');

    // And it is not merely the value: nothing is listening on that port. The
    // sign-in the gate has just authorised has nothing to talk to.
    await new Promise((r) => setTimeout(r, 500));
    let refused = false;
    try {
      await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    } catch {
      refused = true;
    }
    expect(refused, 'the old process was still answering; the kill did not take').toBe(true);

    // The watcher has not said otherwise yet either. At 'ready' it asks again
    // in 10 seconds, so for most of the 2-second restart delay the published
    // state is the dead process's last word.
    expect(getBackendReadiness()?.state).toBe('ready');

    off();
    expect(seen.some((r) => r.state === 'ready')).toBe(true);
  }, 120_000);
});
