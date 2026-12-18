// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1740 — ONE property over every `ipcMain.handle` registration,
 * standing in for forty-seven individual tests that would rot the moment a
 * forty-eighth channel was added.
 *
 * WHY THIS FILE EXISTS, MEASURED RATHER THAN ARGUED (FINISH.md P0-1682).
 * Nineteen test files reference `assertTrustedSender`. Every one of them tests
 * that the HELPER works. None of them tests that each REGISTRATION calls it,
 * which is the property an attacker cares about. Lane 63B removed the call
 * from all 47 registrations at once — `electron/main/ipc/*.ts`, every
 * `assertTrustedSender(event);` line replaced with `void event;` — and
 * measured:
 *
 *     vitest --project unit   313 files / 2776 tests   ALL GREEN
 *     tsc -p electron/tsconfig.json --noEmit            exit 0
 *     node scripts/wiring-gate.mjs                      exit 0
 *
 * Forty-seven deleted security guards, and nothing in this repository noticed.
 *
 * WHAT THIS GATE ASSERTS, AND WHY IT IS SHAPED THIS WAY.
 *
 *  1. BEHAVIOURAL, NOT A SOURCE SCAN. It registers the real handlers and
 *     INVOKES each one with a forged sender. A gate that greps for the string
 *     `assertTrustedSender` passes on `try { assertTrustedSender(e); } catch {}`
 *     and on a guard whose body has been emptied. FINISH.md P0-362 is the
 *     cautionary case in this repo: that gate reads source, so deleting
 *     `AbortSignal.timeout` from `apiFetch` left it green.
 *
 *  2. STRUCTURAL OVER THE SET, so it cannot rot as channels are added. The
 *     channels this test actually drove are compared against the channels
 *     `ipcMain.handle(...)` names in `electron/main/ipc/*.ts` on disk. Add a
 *     registration and forget to guard it and this fails; add one the harness
 *     cannot reach and this fails too, rather than silently shrinking its own
 *     scope.
 *
 * WHAT IT DOES NOT COVER — stated because an unnamed limit is the defect this
 * ledger files most often:
 *   - `ipcMain.on` (fire-and-forget) registrations. There are two —
 *     `rigrun:cert-pins-changed` (cert-pinning.ts) and
 *     `rigrun:backend-url-changed` (window.ts) — and NEITHER calls
 *     `assertTrustedSender`. They are outside this property deliberately;
 *     see FINISH.md P0-1742.
 *   - Whether the guard's own logic is right. `security.test.ts` owns that.
 *   - Whether the trusted window is the right window. `setTrustedMainWindow`
 *     is called with a stub here.
 *
 * DO NOT mock `./security` or `../ipc/security` in this file. Nineteen other
 * test files do, correctly, because they are testing something else. Mocking
 * it here makes this test pass on a tree with every guard deleted, which is
 * exactly the state it exists to catch.
 */

import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => {
  const noopWindow = {
    webContents: { send: vi.fn(), id: 1 },
    isDestroyed: () => false,
    on: vi.fn(),
    once: vi.fn(),
  };
  return {
    app: { isPackaged: false, getPath: () => process.cwd(), getVersion: () => '0.0.0-test' },
    shell: { openPath: vi.fn(async () => ''), openExternal: vi.fn(async () => undefined), showItemInFolder: vi.fn() },
    dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })) },
    BrowserWindow: Object.assign(vi.fn(() => noopWindow), {
      getAllWindows: () => [noopWindow],
      fromWebContents: () => noopWindow,
    }),
    nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on: vi.fn() },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString(),
    },
    systemPreferences: { canPromptTouchID: () => false, promptTouchID: vi.fn(async () => undefined) },
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
        h.handlers.set(channel, fn);
      },
      on: (channel: string, fn: (...args: unknown[]) => unknown) => {
        h.listeners.set(channel, fn);
      },
      removeHandler: vi.fn(),
      removeAllListeners: vi.fn(),
    },
  };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
}));

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false,
    autoInstallOnAppQuit: true,
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => []),
    quitAndInstall: vi.fn(),
    on: vi.fn(),
  },
}));

vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) {
      return this.m.has(k) ? this.m.get(k) : d;
    }
    set(k: string, v: unknown) {
      this.m.set(k, v);
    }
    delete(k: string) {
      this.m.delete(k);
    }
    has(k: string) {
      return this.m.has(k);
    }
    get store() {
      return Object.fromEntries(this.m);
    }
  }
  return { default: MockStore };
});

// Network is mocked out so nothing in this file can reach a socket. The guard
// under test runs before any of these would be called anyway — which is part
// of what is being asserted.
vi.mock('../net-fetch', () => ({ pinnedFetch: vi.fn(async () => new Response('{}')) }));

const IPC_DIR = path.join(__dirname, '..', 'ipc');

/** Channels named by an `ipcMain.handle(...)` literal in electron/main/ipc/*.ts. */
function channelsDeclaredInSource(): string[] {
  const found: string[] = [];
  for (const file of readdirSync(IPC_DIR)) {
    if (!file.endsWith('.ts')) continue;
    const src = readFileSync(path.join(IPC_DIR, file), 'utf-8');
    const re = /ipcMain\.handle\s*\(\s*(['"`])([^'"`]+)\1/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) found.push(m[2]);
  }
  return found.sort();
}

const UNTRUSTED_EVENT = {
  sender: { id: 999_999, send: () => undefined },
  senderFrame: null,
  frameId: 0,
  processId: 0,
} as unknown as Electron.IpcMainInvokeEvent;

describe('P0-1740 — every ipcMain.handle registration refuses an untrusted sender', () => {
  let declared: string[] = [];
  // assertTrustedSender compares `event.sender !== trustedMainWindow.webContents`
  // by IDENTITY, so the positive control below has to hold the very object that
  // was registered as trusted. That is why this is hoisted out of beforeAll.
  let trustedWebContents: unknown;

  beforeAll(async () => {
    // The REAL guard module. Not mocked — see the header.
    const { setTrustedMainWindow } = await import('../ipc/security');
    trustedWebContents = { id: 1, send: vi.fn() };
    const trusted = {
      webContents: trustedWebContents,
      on: vi.fn(),
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    setTrustedMainWindow(trusted);

    const { registerIpcHandlers } = await import('../ipc/index');
    registerIpcHandlers();

    declared = channelsDeclaredInSource();
  });

  it('drives every handle() channel that exists in source (the set cannot silently shrink)', () => {
    const driven = [...h.handlers.keys()].sort();
    expect(driven).toEqual(declared);
    // A tripwire on the count itself: if this number moves, a channel was
    // added or removed and this file's coverage claim must be re-read rather
    // than assumed. It is not a cap — the equality above is the real property.
    expect(driven.length).toBeGreaterThanOrEqual(47);
  });

  // THE POSITIVE CONTROL (FINISH.md P3-190). Both tests above assert that a
  // forged sender is REFUSED. An assertTrustedSender whose body were simply
  // `throw new Error('Untrusted IPC sender')` -- no comparison at all, the
  // guard as a WALL rather than a GATE -- satisfies every one of the 49
  // rejection cases, and the app would be unusable while this file stayed
  // green. That is P0-88's failure exactly, in the file whose own header
  // argues that a source-scanning gate is not enough.
  //
  // So this drives the SAME registrations with the trusted webContents and
  // asserts that none of them answers with the guard's refusal. Handlers are
  // free to fail for their OWN reasons here -- missing arguments, no backend --
  // and those are ignored on purpose: the property under test is that the
  // sender check let them through to fail on their own terms.
  it('allows the trusted sender through on every channel (the guard is a gate, not a wall)', async () => {
    const trustedEvent = {
      sender: trustedWebContents,
      senderFrame: null,
      frameId: 0,
      processId: 0,
    } as unknown as Electron.IpcMainInvokeEvent;

    const refused: string[] = [];
    for (const channel of declared) {
      const handler = h.handlers.get(channel)!;
      try {
        await Promise.resolve().then(() => handler(trustedEvent, undefined, undefined, undefined));
      } catch (err) {
        if (/Untrusted IPC sender/.test(String((err as Error)?.message ?? err))) {
          refused.push(channel);
        }
      }
    }

    expect(
      refused,
      'these channels refused the TRUSTED window. The sender guard is refusing ' +
        'everything, which passes all 49 rejection cases above and ships an app ' +
        'where no IPC call works.',
    ).toEqual([]);
    // And the set was non-empty, so an empty `declared` cannot satisfy it.
    expect(declared.length).toBeGreaterThanOrEqual(47);
  });

  it.each(channelsDeclaredInSource())(
    '%s rejects an event whose sender is not the trusted window',
    async (channel) => {
      const handler = h.handlers.get(channel);
      expect(handler, `${channel} was never registered`).toBeTypeOf('function');

      // Promise.resolve().then() so a SYNCHRONOUS throw and a rejected promise
      // are both caught. A handler that guards synchronously is still guarded.
      await expect(
        Promise.resolve().then(() => handler!(UNTRUSTED_EVENT, undefined, undefined, undefined)),
      ).rejects.toThrow(/Untrusted IPC sender/);
    },
  );
});
