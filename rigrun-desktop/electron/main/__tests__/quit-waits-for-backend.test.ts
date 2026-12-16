// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  installGracefulQuitHandlers,
  configureSafeConsoleTransport,
  type QuittableApp,
} from '../quit-lifecycle';

function createFakeApp() {
  const emitter = new EventEmitter();
  let exited = false;
  const quitCalls: number[] = [];

  const triggerQuit = () => {
    quitCalls.push(quitCalls.length + 1);
    let prevented = false;
    const beforeEvt = {
      preventDefault: () => {
        prevented = true;
      },
    };
    emitter.emit('before-quit', beforeEvt);
    if (prevented) return;

    const willEvt = {
      preventDefault: () => {
        prevented = true;
      },
    };
    emitter.emit('will-quit', willEvt);
    if (prevented) return;

    exited = true;
  };

  const on: QuittableApp['on'] = (
    event: string,
    listener: (event: { preventDefault(): void }) => void,
  ) => {
    emitter.on(event, listener as (...args: unknown[]) => void);
    return emitter;
  };

  return {
    on,
    emitWindowAllClosed: () => {
      emitter.emit('window-all-closed');
    },
    quit: triggerQuit,
    hasExited: () => exited,
    quitCallCount: () => quitCalls.length,
  };
}

describe('B2: Electron quit lifecycle holds process open until backend container drain exits', () => {
  it('blocks re-entrant before-quit / window-all-closed events while stopBackendGracefully is still draining', async () => {
    const fakeApp = createFakeApp();
    let resolveBackendStop!: () => void;
    const stopBackendGracefully = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveBackendStop = resolve;
        }),
    );
    const stopBackendReadinessWatch = vi.fn();
    const stopOllama = vi.fn();
    const stopPyros = vi.fn();

    installGracefulQuitHandlers(fakeApp, {
      stopBackendReadinessWatch,
      stopBackendGracefully,
      stopOllama,
      stopPyros,
    });

    // 1. User triggers Quit (e.g. Ctrl+Q / menu / tray) while main window is open.
    fakeApp.quit();
    expect(stopBackendGracefully).toHaveBeenCalledTimes(1);
    expect(fakeApp.hasExited()).toBe(false);

    // 2. Main window finishes closing 10ms later while Go is mid-`docker rm -f`,
    //    firing window-all-closed AND/OR a second app.quit(). Under the old
    //    `if (quitting) return;` guard, the second before-quit skipped
    //    event.preventDefault() and exited Electron immediately!
    fakeApp.emitWindowAllClosed();
    fakeApp.quit();
    expect(
      fakeApp.hasExited(),
      'Electron exited before stopBackendGracefully resolved — orphaning/killing container drain!',
    ).toBe(false);
    expect(stopBackendGracefully).toHaveBeenCalledTimes(1);

    // 3. Backend finishes draining containers and exits -> Electron now quits cleanly.
    resolveBackendStop();
    await Promise.resolve();
    await Promise.resolve();

    expect(stopOllama).toHaveBeenCalledTimes(1);
    expect(stopPyros).toHaveBeenCalledTimes(1);
    expect(fakeApp.hasExited()).toBe(true);
  });

  it('electron/main/index.ts delegates quit handling to installGracefulQuitHandlers and configures safe console transport', () => {
    const indexSrc = readFileSync(path.resolve(__dirname, '../index.ts'), 'utf8');
    expect(indexSrc).toContain('installGracefulQuitHandlers(');
    expect(indexSrc).toContain('configureSafeConsoleTransport(');
    expect(indexSrc).toContain('destroyTray');
  });

  it('bypasses V8 console.* in electron-log console transport so --inspect sessions do not crash on disconnect', () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const consoleSpy = {
      log: vi.spyOn(console, 'log').mockImplementation(() => {}),
      info: vi.spyOn(console, 'info').mockImplementation(() => {}),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    };

    try {
      const fakeTransport: {
        level: string | false;
        writeFn: (opts: { message: { level: string; data: unknown[] } }) => void;
      } = {
        level: 'debug',
        writeFn: () => {},
      };

      configureSafeConsoleTransport(fakeTransport, {
        writeStdout: (s) => stdoutChunks.push(s),
        writeStderr: (s) => stderrChunks.push(s),
      });

      expect(typeof fakeTransport.writeFn).toBe('function');
      fakeTransport.writeFn!({
        message: { level: 'info', data: ['Requesting graceful backend shutdown via stdin EOF...'] },
      });
      fakeTransport.writeFn!({
        message: { level: 'warn', data: ['[backend] SERVER_SHUTDOWN | starting graceful shutdown'] },
      });

      expect(stdoutChunks.join('')).toContain('Requesting graceful backend shutdown via stdin EOF...');
      expect(stderrChunks.join('')).toContain('[backend] SERVER_SHUTDOWN | starting graceful shutdown');
      expect(consoleSpy.log).not.toHaveBeenCalled();
      expect(consoleSpy.info).not.toHaveBeenCalled();
      expect(consoleSpy.warn).not.toHaveBeenCalled();
      expect(consoleSpy.error).not.toHaveBeenCalled();
    } finally {
      consoleSpy.log.mockRestore();
      consoleSpy.info.mockRestore();
      consoleSpy.warn.mockRestore();
      consoleSpy.error.mockRestore();
    }
  });

  it('lets an active V8 inspector session finish disconnecting before starting backend drain, and destroys tray on quit', async () => {
    vi.useFakeTimers();
    try {
      const fakeApp = createFakeApp();
      let resolveBackendStop!: () => void;
      const stopBackendGracefully = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveBackendStop = resolve;
          }),
      );
      const stopBackendReadinessWatch = vi.fn();
      const destroyTray = vi.fn();
      const stopOllama = vi.fn();
      const stopPyros = vi.fn();

      installGracefulQuitHandlers(fakeApp, {
        stopBackendReadinessWatch,
        destroyTray,
        isInspectorActive: () => true,
        inspectorDisconnectSettleMs: 50,
        stopBackendGracefully,
        stopOllama,
        stopPyros,
      });

      fakeApp.quit();
      expect(fakeApp.hasExited()).toBe(false);
      expect(stopBackendReadinessWatch).toHaveBeenCalledTimes(1);
      expect(destroyTray).toHaveBeenCalledTimes(1);
      // Backend drain has not yet started at t=0 while Playwright's nodeConnection.close() tears down V8 inspector.
      expect(stopBackendGracefully).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(50);
      expect(stopBackendGracefully).toHaveBeenCalledTimes(1);
      expect(fakeApp.hasExited()).toBe(false);

      resolveBackendStop();
      await Promise.resolve();
      await Promise.resolve();
      expect(fakeApp.hasExited()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
