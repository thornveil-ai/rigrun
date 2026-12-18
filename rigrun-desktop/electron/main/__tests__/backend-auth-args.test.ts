// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-112 — the desktop starts its backend WITH authentication.
 *
 * The shipped desktop passed `-no-auth` unconditionally, dev and packaged
 * alike. That flag is what stops `cmd/serve/main.go` from provisioning the
 * local owner, so `local-credential.json` was never written, `auth:login-local`
 * always took its no-credential branch, and the app ran with no identity at
 * all. Once the `Role: "admin"` injection that flag used to perform was
 * removed, "no identity" stopped meaning "unprotected" and started meaning
 * "refused": file upload, tool execution, tool approval, grant revocation,
 * codegen, Code Mode and the sandbox routes are scope-gated.
 *
 * These assert what the child process is actually launched with, by capturing
 * the real `spawn` call — not by reading the source, and not by trusting a log
 * line. Reverting the fix (putting `-no-auth` back into `args`) fails the first
 * two; adding it back behind an `if (isDev)` fails the packaged case too.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const spawned: Array<{ binary: string; args: string[]; env: Record<string, string> }> = [];

function fakeChild() {
  return {
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    on: vi.fn(),
    kill: vi.fn(),
    killed: false,
    pid: 4242,
  };
}

vi.mock('child_process', () => ({
  spawn: (binary: string, args: string[], opts: { env: Record<string, string> }) => {
    spawned.push({ binary, args, env: opts.env });
    return fakeChild();
  },
  execFileSync: vi.fn(),
}));

// The binary must appear to exist, or startBackend() returns 'binary-missing'
// before it ever builds an argument list.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const patched = { ...actual, existsSync: () => true };
  return { ...patched, default: patched };
});

const packaged = { value: true };

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return packaged.value;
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
    // A port nobody else in this repo listens on. Nothing binds it here — the
    // spawn is faked — but the number must not be Jesse's live 8787.
    resolveBackendPort: async () => ({ outcome: 'explicit', port: 18999 }),
  };
});

async function startOnce() {
  spawned.length = 0;
  vi.resetModules();
  const mod = await import('../backend-process');
  mod.__resetBackendProcessStateForTests();
  await mod.startBackend();
  mod.stopBackend();
  expect(spawned, 'the backend was never spawned').toHaveLength(1);
  return spawned[0];
}

describe('P0-112: the backend is started with authentication enabled', () => {
  let savedDataDir: string | undefined;

  beforeEach(() => {
    savedDataDir = process.env.RIGRUN_DATA_DIR;
    packaged.value = true;
    // Only Electron defines this, and getBackendPath() reads it on the
    // packaged branch. The path is never opened -- existsSync is mocked true
    // and spawn is captured -- it only has to be a string.
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath =
      'C:/fake-resources';
  });

  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.RIGRUN_DATA_DIR;
    else process.env.RIGRUN_DATA_DIR = savedDataDir;
  });

  it('passes no -no-auth in a packaged build', async () => {
    packaged.value = true;
    const call = await startOnce();
    expect(
      call.args,
      'the packaged desktop is starting its server with authentication disabled',
    ).not.toContain('-no-auth');
  });

  it('passes no -no-auth in a development build either', async () => {
    // No dev/packaged split: a development build that authenticates
    // differently from the shipped one cannot find this class of defect.
    packaged.value = false;
    const call = await startOnce();
    expect(call.args).not.toContain('-no-auth');
  });

  it('passes nothing but the port', async () => {
    // Guards against inventing a replacement flag. If a future argument is
    // genuinely needed, this test is the place that argument gets justified.
    const call = await startOnce();
    expect(call.args).toEqual(['-port', '18999']);
  });

  it('hands the child the data directory the desktop itself resolved', async () => {
    // P3-160: the server writes the credential into RIGRUN_DATA_DIR, so the
    // value the child receives is the value the app must later read from.
    process.env.RIGRUN_DATA_DIR = 'C:/tmp/rigrun-args-test';
    const call = await startOnce();
    expect(call.env.RIGRUN_DATA_DIR).toBe('C:/tmp/rigrun-args-test');
  });
});
