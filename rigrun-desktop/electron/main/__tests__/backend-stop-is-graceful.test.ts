// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

interface SpawnRecord {
  binary: string;
  args: string[];
  stdio?: unknown;
  env: Record<string, string>;
}

const h = vi.hoisted(() => ({
  spawned: [] as SpawnRecord[],
  execFileSync: vi.fn(),
  lastChild: null as (EventEmitter & {
    stdin: { end: ReturnType<typeof vi.fn> };
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
    pid: number;
  }) | null,
}));

function makeFakeChild() {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: { end: ReturnType<typeof vi.fn> };
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
    pid: number;
  };
  emitter.stdin = { end: vi.fn() };
  emitter.stdout = new EventEmitter();
  emitter.stderr = new EventEmitter();
  emitter.kill = vi.fn();
  emitter.killed = false;
  emitter.pid = 4243;
  h.lastChild = emitter;
  return emitter;
}

vi.mock('child_process', () => ({
  spawn: (
    binary: string,
    args: string[],
    opts: { stdio?: unknown; env: Record<string, string> },
  ) => {
    h.spawned.push({ binary, args, stdio: opts.stdio, env: opts.env });
    return makeFakeChild();
  },
  execFileSync: h.execFileSync,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const patched = { ...actual, existsSync: () => true };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => 'C:/fake-home' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from('enc:' + v),
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
  },
  ipcMain: { handle: vi.fn(), emit: vi.fn(), on: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  const map = new Map<string, string>();
  class MockStore {
    get(key: string) { return map.get(key); }
    set(key: string, value: string) { map.set(key, value); }
    has(key: string) { return map.has(key); }
    delete(key: string) { map.delete(key); }
  }
  return { default: MockStore };
});

vi.mock('../backend-port', async () => {
  const actual = await vi.importActual<typeof import('../backend-port')>('../backend-port');
  return {
    ...actual,
    resolveBackendPort: async () => ({ outcome: 'explicit', port: 18999 }),
  };
});

describe('backend graceful stop over stdin EOF (B2)', () => {
  const origPlatform = process.platform;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    h.spawned.length = 0;
    h.execFileSync.mockClear();
    h.lastChild = null;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
  });

  it('asks before it kills: closes stdin and waits for exit without calling taskkill', async () => {
    const mod = await import('../backend-process');
    mod.__resetBackendProcessStateForTests();
    await mod.startBackend();

    expect(h.spawned.length).toBe(1);
    expect((h.spawned[0].stdio as string[])[0]).toBe('pipe');
    expect(h.spawned[0].env.RIGRUN_STOP_ON_STDIN_EOF).toBe('1');

    const stopPromise = mod.stopBackendGracefully(10_000);
    expect(h.lastChild!.stdin.end).toHaveBeenCalledTimes(1);
    expect(h.execFileSync).not.toHaveBeenCalled();

    h.lastChild!.emit('exit', 0, null);
    await stopPromise;
    expect(h.execFileSync).not.toHaveBeenCalled();
  });

  it('falls back to taskkill if the child does not exit within the timeout', async () => {
    const mod = await import('../backend-process');
    mod.__resetBackendProcessStateForTests();
    await mod.startBackend();

    const stopPromise = mod.stopBackendGracefully(10_000);
    expect(h.lastChild!.stdin.end).toHaveBeenCalledTimes(1);
    expect(h.execFileSync).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);
    await stopPromise;
    expect(h.execFileSync).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '4243', '/f', '/t'],
      { stdio: 'ignore' },
    );
  });

  it('gives the default graceful shutdown enough headroom (>= 20s) for Go 15s shutdownCtx and container drain without premature taskkill', async () => {
    const mod = await import('../backend-process');
    mod.__resetBackendProcessStateForTests();
    await mod.startBackend();

    const stopPromise = mod.stopBackendGracefully();
    expect(h.lastChild!.stdin.end).toHaveBeenCalledTimes(1);

    // At 14s (inside Go's 15s shutdownCtx / StopSandbox deadline), Electron must
    // still be waiting rather than force-killing the server mid-`docker rm -f`.
    vi.advanceTimersByTime(14_000);
    expect(h.execFileSync).not.toHaveBeenCalled();

    h.lastChild!.emit('exit', 0, null);
    await stopPromise;
    expect(h.execFileSync).not.toHaveBeenCalled();
  });
});
