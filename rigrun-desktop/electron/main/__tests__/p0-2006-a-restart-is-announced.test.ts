// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1762 -- the supervisor's own restart is ANNOUNCED.
 *
 * `cmd/serve/main.go:956` builds `auth.NewJWTService` with no `PrivateKeyPath`,
 * so `internal/auth/jwt.go:147` reaches `rsa.GenerateKey` on every process
 * start. A restarted backend therefore verifies nothing the previous one
 * signed -- access token AND refresh token -- and this supervisor restarts the
 * backend on any crash. So every restart below is a sign-out the product
 * performs on itself, and 63D measured the consequence on the packaged app:
 * the window kept the dead token, the next message 401'd, and it was lost.
 *
 * WHY THESE DRIVE THE REAL EXIT HANDLER RATHER THAN READING THE SOURCE. The
 * announcement has to sit inside the branch that ACTUALLY restarts, and not in
 * the branch that gives up -- announcing a restart that will never happen would
 * send the window to sign in to a server that is not coming back. That is a
 * property of the handler's control flow, and a `toContain` on the file cannot
 * see which branch a line is in. The child process is faked by the same
 * mechanism `backend-auth-args.test.ts` uses, so the handler captured here is
 * the one the real `spawn` result would have received.
 *
 * SAFETY: `spawn` is captured, nothing executes, and the resolved port is a
 * number nobody in this repo listens on -- never Jesse's live 8787.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type ChildListener = (code: number | null, signal: string | null) => void;

const spawned: Array<{ args: string[] }> = [];
let exitListener: ChildListener | null = null;
let errorListener: ((err: Error) => void) | null = null;

function fakeChild() {
  return {
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    on: (event: string, cb: unknown) => {
      if (event === 'exit') exitListener = cb as ChildListener;
      if (event === 'error') errorListener = cb as (err: Error) => void;
    },
    kill: vi.fn(),
    killed: false,
    pid: 4242,
  };
}

vi.mock('child_process', () => ({
  spawn: (_binary: string, args: string[]) => {
    spawned.push({ args });
    return fakeChild();
  },
  execFileSync: vi.fn(),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const patched = { ...actual, existsSync: () => true };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return true;
    },
    getPath: () => 'C:/fake-home',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get() {
      return undefined;
    }
    set() {}
    has() {
      return false;
    }
    delete() {}
  }
  return { default: MockStore };
});

vi.mock('../backend-port', async () => {
  const actual = await vi.importActual<typeof import('../backend-port')>('../backend-port');
  return {
    ...actual,
    resolveBackendPort: async () => ({ outcome: 'explicit', port: 18997 }),
  };
});

async function freshModule() {
  spawned.length = 0;
  exitListener = null;
  errorListener = null;
  vi.resetModules();
  const mod = await import('../backend-process');
  mod.__resetBackendProcessStateForTests();
  await mod.startBackend();
  expect(spawned, 'the backend was never spawned').toHaveLength(1);
  expect(exitListener, 'no exit handler was attached to the child').not.toBeNull();
  return mod;
}

describe('the supervisor announces the restarts it performs (P0-1762)', () => {
  let savedDataDir: string | undefined;

  beforeEach(() => {
    savedDataDir = process.env.RIGRUN_DATA_DIR;
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath =
      'C:/fake-resources';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedDataDir === undefined) delete process.env.RIGRUN_DATA_DIR;
    else process.env.RIGRUN_DATA_DIR = savedDataDir;
  });

  it('starts at generation zero and announces nothing on its own', async () => {
    const mod = await freshModule();
    const seen: unknown[] = [];
    mod.onBackendRestarted((e) => seen.push(e));
    expect(mod.getBackendGeneration()).toBe(0);
    expect(seen).toEqual([]);
    mod.stopBackend();
  });

  it('announces a crash-restart, with a generation and a reason', async () => {
    const mod = await freshModule();
    const seen: { generation: number; reason: string }[] = [];
    mod.onBackendRestarted((e) => seen.push(e));

    // The backend died. This is the real handler the real child would call.
    exitListener!(1, null);

    expect(
      seen,
      'the supervisor restarted the backend and told nobody. That is 63D verbatim: ' +
        '/health answered again and main.log shows no second auth:login-local.',
    ).toHaveLength(1);
    expect(seen[0].generation).toBe(1);
    expect(seen[0].reason).toBe('crash');
    expect(mod.getBackendGeneration()).toBe(1);

    mod.stopBackend();
  });

  it('does NOT announce when the supervisor has given up', async () => {
    const mod = await freshModule();
    const seen: { generation: number; reason: string }[] = [];
    mod.onBackendRestarted((e) => seen.push(e));

    // Three crashes, three restarts. Each one re-spawns through the fake and
    // re-attaches a handler, so the loop drives the real budget.
    for (let i = 0; i < 3; i += 1) {
      exitListener!(1, null);
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(seen.map((e) => e.generation)).toEqual([1, 2, 3]);

    // The fourth exit is "Backend gave up". Nothing is coming back, so telling
    // the window to sign in again would send it at a server that will never
    // answer -- a worse screen than the one it already has.
    exitListener!(1, null);
    expect(
      seen,
      'the give-up branch announced a restart it is not going to perform',
    ).toHaveLength(3);

    mod.stopBackend();
  });

  it('does NOT announce a deliberate shutdown', async () => {
    const mod = await freshModule();
    const seen: unknown[] = [];
    mod.onBackendRestarted((e) => seen.push(e));

    mod.stopBackend();
    exitListener!(0, null);
    expect(seen, 'quitting the app told the window its session had been invalidated').toEqual(
      [],
    );
  });

  it('announces a spawn-failure retry under its own name', async () => {
    const mod = await freshModule();
    const seen: { reason: string }[] = [];
    mod.onBackendRestarted((e) => seen.push(e));

    errorListener!(new Error('EACCES'));
    expect(seen.map((e) => e.reason)).toEqual(['spawn-error']);

    mod.stopBackend();
  });

  it('an unsubscribed listener stops hearing about it', async () => {
    const mod = await freshModule();
    const seen: unknown[] = [];
    const off = mod.onBackendRestarted((e) => seen.push(e));
    off();
    exitListener!(1, null);
    expect(seen).toEqual([]);
    mod.stopBackend();
  });

  it('a throwing listener does not stop the restart', async () => {
    const mod = await freshModule();
    const second: unknown[] = [];
    mod.onBackendRestarted(() => {
      throw new Error('a subscriber blew up');
    });
    mod.onBackendRestarted((e) => second.push(e));

    expect(() => exitListener!(1, null)).not.toThrow();
    expect(
      second,
      'one bad subscriber silenced the others, and the restart itself would have ' +
        'been abandoned mid-handler',
    ).toHaveLength(1);

    mod.stopBackend();
  });
});
