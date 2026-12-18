// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2520 / P0-1659 -- the round trip P0-2002 was closed without.
 *
 * P0-2002 built the announcement and the re-establishment, and its covering
 * test asserts a second `loginLocal` call and a new token in the machine. Both
 * assertions hold. They hold because that test hands the window a readiness
 * transition the product does not produce:
 *
 *	pushRestart!({ generation: 1, reason: 'crash' });
 *	pushReadiness!(GONE);          // <- nothing in the product does this
 *	...
 *	pushReadiness!(READY);
 *
 * `backend-readiness.ts` publishes 'gone' only from a PROBE that fails and
 * finds the child dead, and the probe cadence at 'ready' is 10 seconds, while
 * `announceRestart` runs synchronously inside the child's exit handler. So at
 * the instant the notice arrives the published readiness is the dead process's
 * last word -- 'ready' -- which is measured directly, against a real server, in
 * electron/main/__tests__/p0-2520-the-gate-the-restart-notice-has-to-pass.test.ts.
 *
 * The gate therefore passes immediately, the one-shot flag is cleared, and the
 * sign-in is spent on a socket with nothing behind it: the supervisor has not
 * even spawned the replacement yet (RESTART_DELAY_MS = 2000). `attemptLocalSignIn`
 * will not try again -- it is guarded by `localOwnerSignedIn`, which is true --
 * so the window keeps the dead token and the user still discovers it by
 * spending a message. That is P0-1762 verbatim, after the fix for it.
 *
 * WHAT THIS FILE DOES DIFFERENTLY. It starts a REAL `rigrun-server`, signs in
 * through it, KILLS it, restarts it the way the supervisor does, and then asks
 * the server a question that only a live session can answer:
 * `GET /api/v1/conversations` with whatever access token the window is holding.
 * A call count cannot tell a re-established session from a discarded one; a 200
 * can.
 *
 * WHY THE BRIDGE PERFORMS A REAL LOGIN. In the product, `auth:login-local` runs
 * in the MAIN process and the renderer never sees the credential -- so a bridge
 * that speaks HTTP is not a second implementation of the renderer's path, it is
 * a stand-in for the other process. The renderer's own `fetch` is stubbed to
 * throw, exactly as the P0-2002 test does, so nothing this file renders can
 * reach a server -- including Jesse's 8787.
 *
 * SAFETY. Ephemeral OS-assigned port, throwaway RIGRUN_DATA_DIR, `fetch`
 * stubbed for the renderer, server killed by its own PID.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { createServer } from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Home from '../page';
import { setTokenAccessor } from '@/lib/api';
import { __resetSharedAuthMachineForTests, getSharedAuthMachine } from '@/hooks/useAuth';
import {
  __resetBackendReadinessStoreForTests,
  type BackendReadiness,
} from '@/lib/backend-readiness';
import { LOCAL_OWNER_SIGNED_OUT_KEY } from '@/lib/local-owner-signout';

/** Captured before the renderer's `fetch` is stubbed away. */
const realFetch = globalThis.fetch.bind(globalThis);

const BINARY = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'resources',
  'backend',
  process.platform === 'win32' ? 'rigrun-server.exe' : 'rigrun-server',
);

/** The supervisor's own delay between a crash and the replacement spawn. */
const RESTART_DELAY_MS = 2000;

let dataDir = '';
let port = 0;
let child: ChildProcess | null = null;
let credential: { username: string; password: string; user_id: string } | null = null;

let loginLocalCalls = 0;
let pushRestart: ((e: { generation: number; reason: string }) => void) | null = null;
let pushReadiness: ((r: BackendReadiness) => void) | null = null;
let preferences: Record<string, string> = {};

function base(): string {
  return `http://127.0.0.1:${port}`;
}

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
      const r = await realFetch(`${base()}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function killServer(): void {
  const dying = child;
  child = null;
  if (dying?.pid) {
    try {
      process.kill(dying.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** The question only a live session can answer. */
async function conversationsStatus(token: string | null): Promise<number> {
  if (!token) return 0;
  const r = await realFetch(`${base()}/api/v1/conversations`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  return r.status;
}

function currentAccessToken(): string | null {
  return getSharedAuthMachine().getContext().session?.accessToken ?? null;
}

const READY: BackendReadiness = { state: 'ready', watchedMs: 4_000, version: 'real', url: '' };

function installMatchMedia() {
  if (typeof window.matchMedia === 'function') return;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

/** The renderer reaches nothing. Its own fetch is not the subject here. */
function installFetchThatNeverAnswers() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const u =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`connection refused (stubbed, nothing left jsdom): ${u}`);
    }),
  );
}

function installElectronBridge() {
  loginLocalCalls = 0;
  pushRestart = null;
  pushReadiness = null;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => preferences[k] ?? null,
      set: async (k: string, v: string) => {
        preferences[k] = v;
      },
      delete: async (k: string) => {
        delete preferences[k];
      },
    },
    credentials: { retrieve: async () => null },
    auth: {
      // Stands in for the MAIN process's `auth:login-local`: the same round
      // trip, against the same server, with the same credential file.
      loginLocal: async () => {
        loginLocalCalls += 1;
        if (!credential) return { success: false, reason: 'missing' as const };
        try {
          const r = await realFetch(`${base()}/v1/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: credential.username,
              password: credential.password,
            }),
            signal: AbortSignal.timeout(5000),
          });
          if (!r.ok) return { success: false, reason: 'rejected' as const };
          const data = (await r.json()) as {
            access_token: string;
            refresh_token: string;
            expires_in: number;
            user?: { id?: string; role?: string };
          };
          return {
            success: true,
            session: {
              accessToken: data.access_token,
              refreshToken: data.refresh_token,
              userId: data.user?.id ?? '',
              role: data.user?.role ?? '',
              expiresAt: Date.now() + data.expires_in * 1000,
              mfaRequired: false,
            },
          };
        } catch {
          // Exactly what the main process returns when the socket is dead.
          return { success: false, reason: 'unreachable' as const };
        }
      },
      refreshToken: async () => ({ success: false }),
      onBackendRestarted: (cb: (e: { generation: number; reason: string }) => void) => {
        pushRestart = cb;
        return () => {
          pushRestart = null;
        };
      },
    },
    backend: {
      getReadiness: async () => ({ ...READY, url: `${base()}/health` }),
      onReadinessChange: (cb: (r: BackendReadiness) => void) => {
        pushReadiness = cb;
        return () => {
          pushReadiness = null;
        };
      },
    },
    setup: { isFirstRun: async () => false },
  };
}

beforeAll(async () => {
  if (!fs.existsSync(BINARY)) {
    throw new Error(
      `COULD NOT CHECK: no server binary at ${BINARY}. ` +
        'Run `npm run build:backend:win` (or the platform equivalent) first.',
    );
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rigrun-66c-rt-'));
  port = await freePort();
  child = startServer();
  if (!(await healthy(90_000))) throw new Error('COULD NOT CHECK: the server never answered');
  credential = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'local-credential.json'), 'utf8'),
  ) as typeof credential;
}, 180_000);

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
  killServer();
  cleanupProfileSandboxContainers(dataDir);
  await new Promise((r) => setTimeout(r, 750));
  cleanupProfileSandboxContainers(dataDir);
  // Windows keeps the dead process's handles on the profile for a moment after
  // SIGKILL, and an rmSync that races them fails the SUITE after every test in
  // it has passed -- a teardown that reports a defect that is not there.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  // Say so rather than failing: a leftover temp directory is not a product
  // defect and must not be reported as one.
  console.warn(`could not remove the throwaway profile at ${dataDir}`);
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('rigrun_onboarding_completed', 'true');
  preferences = {};
  delete (window as unknown as Record<string, unknown>).rigrun;
  __resetSharedAuthMachineForTests();
  __resetBackendReadinessStoreForTests();
  setTokenAccessor(() => null);
  installMatchMedia();
  installFetchThatNeverAnswers();
  installElectronBridge();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  __resetSharedAuthMachineForTests();
  __resetBackendReadinessStoreForTests();
});

describe('a real backend restart does not cost the user a message (P0-2520)', () => {
  it('the token the window holds still authorises a request after the server is killed and comes back', async () => {
    render(<Home />);

    await waitFor(() => expect(loginLocalCalls).toBe(1), { timeout: 20_000 });
    await waitFor(() => expect(screen.queryByTestId('local-owner-gate')).toBeNull(), {
      timeout: 20_000,
    });

    // ROUND TRIP ONE: the session is real before anything is broken.
    const before = currentAccessToken();
    expect(before, 'the window never got a session to lose').not.toBeNull();
    expect(
      await conversationsStatus(before),
      'the session was not usable even before the restart',
    ).toBe(200);

    await waitFor(() => expect(pushRestart).not.toBeNull(), { timeout: 10_000 });

    // THE CRASH, AND THE ORDER THE PRODUCT ACTUALLY PRODUCES. The supervisor
    // announces synchronously in the exit handler. No readiness transition
    // accompanies it: the watcher last spoke up to ten seconds ago and will not
    // speak again for up to ten more. Pushing 'gone' here, as the P0-2002 test
    // does, is the step that makes this pass without a fix.
    killServer();
    pushRestart!({ generation: 1, reason: 'crash' });

    // The supervisor waits RESTART_DELAY_MS before spawning the replacement.
    await new Promise((r) => setTimeout(r, RESTART_DELAY_MS));
    child = startServer();
    expect(await healthy(90_000), 'the replacement server never answered').toBe(true);

    // The watcher's next probe finds the new process. This is the only readiness
    // the product produces on this path, and it arrives AFTER the notice.
    pushReadiness!({ ...READY, url: `${base()}/health` });

    // ROUND TRIP TWO: ask the NEW process a question only a live session can
    // answer, with whatever token the window is holding now.
    await waitFor(
      async () => {
        const status = await conversationsStatus(currentAccessToken());
        expect(
          status,
          'the window is still holding a token the new process will not accept. ' +
            'A second loginLocal call is not the property under test -- this is: ' +
            'the session the app destroyed was not re-established, and the next ' +
            'message the user types is the one that finds out.',
        ).toBe(200);
      },
      { timeout: 30_000, interval: 500 },
    );
  }, 180_000);

  it('a deliberate sign-out is not undone by a restart (P0-1200 must not regress)', async () => {
    preferences[LOCAL_OWNER_SIGNED_OUT_KEY] = 'true';

    render(<Home />);

    // The automatic path is suppressed by the durable record.
    await new Promise((r) => setTimeout(r, 2_000));
    expect(loginLocalCalls, 'the durable sign-out record did not suppress the sign-in').toBe(0);

    await waitFor(() => expect(pushRestart).not.toBeNull(), { timeout: 10_000 });

    killServer();
    pushRestart!({ generation: 1, reason: 'crash' });
    await new Promise((r) => setTimeout(r, RESTART_DELAY_MS));
    child = startServer();
    expect(await healthy(90_000)).toBe(true);
    pushReadiness!({ ...READY, url: `${base()}/health` });

    await new Promise((r) => setTimeout(r, 3_000));
    expect(
      loginLocalCalls,
      'a crash signed the user back in after they deliberately signed out',
    ).toBe(0);
    expect(currentAccessToken(), 'a crash handed a session to a signed-out user').toBeNull();
  }, 180_000);
});
