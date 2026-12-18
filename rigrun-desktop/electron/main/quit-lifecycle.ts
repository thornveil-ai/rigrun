// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import util from 'node:util';

export interface QuittableApp {
  on(event: 'before-quit' | 'will-quit', listener: (event: { preventDefault(): void }) => void): unknown;
  on(event: 'window-all-closed', listener: () => void): unknown;
  quit(): void;
}

export interface GracefulQuitDeps {
  stopBackendReadinessWatch: () => void;
  destroyTray?: () => void;
  isInspectorActive?: () => boolean;
  inspectorDisconnectSettleMs?: number;
  stopBackendGracefully: () => Promise<void>;
  stopOllama: () => void;
  stopPyros: () => void;
}

export interface SafeConsoleMessage {
  level: string;
  data: unknown[];
}

export interface SafeConsoleTransportTarget<M extends SafeConsoleMessage = SafeConsoleMessage> {
  writeFn: (options: { message: M }) => void;
}

export interface SafeConsoleSinks {
  writeStdout?: (chunk: string) => unknown;
  writeStderr?: (chunk: string) => unknown;
}

/**
 * Route electron-log's console transport directly to process.stdout / process.stderr
 * instead of V8's `console.*` methods.
 *
 * B2 (REDRIVE_4): When Electron runs with `--inspect=0` (e.g. Playwright's
 * `_electron.launch`), Playwright enables `Runtime.enable` on the main-process
 * V8 inspector session. Every `console.info` / `console.warn` call from
 * `electron-log` (thousands of `[backend]` lines over a multi-wave research run)
 * accumulated pinned handles in `V8ConsoleMessageStorage` and fired
 * `Runtime.consoleAPICalled`. On `electronApp.close()`, `app.quit()` triggered
 * `proc.stdin.end()` and immediate `[backend] SERVER_SHUTDOWN` `console.warn`
 * calls on the exact tick `nodeConnection.close()` tore down `--inspect=0`,
 * crashing `RigRun.exe` with `0xC0000005` (`3221225477`) before the Go backend
 * could finish `docker rm -f` (`SANDBOX_POOL_SHUTDOWN`).
 *
 * Writing formatted lines directly to fd 1 / fd 2 preserves identical output on
 * stdout/stderr while completely bypassing V8's `V8Console` inspector hook.
 */
export function configureSafeConsoleTransport<M extends SafeConsoleMessage = SafeConsoleMessage>(
  consoleTransport: SafeConsoleTransportTarget<M>,
  sinks: SafeConsoleSinks = {},
): void {
  const writeOut =
    sinks.writeStdout ??
    ((chunk: string) => {
      try {
        process.stdout.write(chunk);
      } catch {
        // Ignore broken stdout pipe during process teardown
      }
    });
  const writeErr =
    sinks.writeStderr ??
    ((chunk: string) => {
      try {
        process.stderr.write(chunk);
      } catch {
        // Ignore broken stderr pipe during process teardown
      }
    });

  consoleTransport.writeFn = ({ message }) => {
    const line = util.format(...(message.data ?? [])) + '\n';
    if (message.level === 'error' || message.level === 'warn') {
      writeErr(line);
    } else {
      writeOut(line);
    }
  };
}

/**
 * B2 (REDRIVE_3 / REDRIVE_4): Three-state quit lifecycle ('idle' -> 'draining' -> 'ready').
 *
 * Holds Electron open across re-entrant `before-quit` / `window-all-closed`
 * events until `stopBackendGracefully()` finishes draining sandbox containers.
 * When a V8 inspector session is attached (`--inspect`), yields briefly before
 * closing backend stdin so `nodeConnection.close()` completes cleanly on an
 * idle main thread before child shutdown I/O runs.
 */
export function installGracefulQuitHandlers(app: QuittableApp, deps: GracefulQuitDeps): void {
  let phase: 'idle' | 'draining' | 'ready' = 'idle';

  const runDrain = () => {
    void deps.stopBackendGracefully().finally(() => {
      deps.stopOllama();
      deps.stopPyros();
      phase = 'ready';
      app.quit();
    });
  };

  app.on('before-quit', (event) => {
    if (phase === 'ready') {
      return;
    }
    event.preventDefault();
    if (phase === 'draining') {
      return;
    }
    phase = 'draining';
    deps.stopBackendReadinessWatch();
    deps.destroyTray?.();

    const settleMs = deps.inspectorDisconnectSettleMs ?? 50;
    if (deps.isInspectorActive?.() && settleMs > 0) {
      setTimeout(runDrain, settleMs);
    } else {
      runDrain();
    }
  });

  app.on('will-quit', (event) => {
    if (phase === 'draining') {
      event.preventDefault();
    }
  });

  app.on('window-all-closed', () => {
    if (phase === 'idle') {
      app.quit();
    }
  });
}
