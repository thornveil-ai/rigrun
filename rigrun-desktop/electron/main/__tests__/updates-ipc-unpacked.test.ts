// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => Promise<unknown>>(),
  checkForUpdates: vi.fn<() => Promise<unknown>>(),
  downloadUpdate: vi.fn<() => Promise<unknown>>(),
  quitAndInstall: vi.fn(),
  airGapped: false,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, handler);
    },
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    checkForUpdates: () => h.checkForUpdates(),
    downloadUpdate: () => h.downloadUpdate(),
    quitAndInstall: () => h.quitAndInstall(),
  },
}));

vi.mock('../ipc/security', () => ({
  assertTrustedSender: vi.fn(),
}));

vi.mock('../egress-policy', () => ({
  isAirGapped: () => h.airGapped,
}));

import { registerUpdateHandlers } from '../ipc/updates';

describe('B38: updates:check unpacked build & path hygiene', () => {
  beforeEach(() => {
    h.handlers.clear();
    h.checkForUpdates.mockReset();
    h.downloadUpdate.mockReset();
    h.airGapped = false;
    registerUpdateHandlers();
  });

  it('translates missing resources/app-update.yml in unpacked builds into a plain no-feed reason without ENOENT or paths', async () => {
    const rawErr = new Error(
      "ENOENT: no such file or directory, open 'C:\\Users\\Jesse\\AppData\\Local\\Temp\\win-unpacked\\resources\\app-update.yml'",
    );
    h.checkForUpdates.mockRejectedValueOnce(rawErr);

    const checkHandler = h.handlers.get('updates:check');
    expect(checkHandler).toBeTypeOf('function');

    const verdict = (await checkHandler!({})) as {
      checked: boolean;
      available: boolean;
      reason?: string;
      error?: string;
    };

    expect(verdict.checked).toBe(false);
    expect(verdict.available).toBe(false);
    expect(verdict.error).toBeUndefined();
    expect(verdict.reason).toBe('this build does not include an update feed');
    expect(JSON.stringify(verdict)).not.toMatch(/ENOENT|app-update\.yml|C:\\/i);
  });

  it('strips raw filesystem paths and leading Error: prefixes from genuine updater failures', async () => {
    const rawErr = new Error(
      "EACCES: permission denied, open 'C:\\Users\\Jesse\\AppData\\Local\\rigrun-updater\\pending\\RigRun-Setup.exe'",
    );
    h.checkForUpdates.mockRejectedValueOnce(rawErr);

    const checkHandler = h.handlers.get('updates:check');
    const verdict = (await checkHandler!({})) as {
      checked: boolean;
      available: boolean;
      reason?: string;
      error?: string;
    };

    expect(verdict.checked).toBe(false);
    expect(verdict.available).toBe(false);
    expect(verdict.error).toBeTruthy();
    expect(verdict.error).not.toMatch(/^Error:\s*/);
    expect(verdict.error).not.toMatch(/C:\\Users\\Jesse/i);
  });

  it('U7: translates net::ERR_NAME_NOT_RESOLVED and offline network errors into plain English', async () => {
    for (const rawMsg of [
      'net::ERR_NAME_NOT_RESOLVED',
      'Error: net::ERR_INTERNET_DISCONNECTED',
      'Error: getaddrinfo ENOTFOUND github.com',
    ]) {
      h.checkForUpdates.mockRejectedValueOnce(new Error(rawMsg));
      const checkHandler = h.handlers.get('updates:check');
      const verdict = (await checkHandler!({})) as {
        checked: boolean;
        available: boolean;
        reason?: string;
        error?: string;
      };

      expect(verdict.checked).toBe(false);
      expect(verdict.available).toBe(false);
      expect(verdict.error).toBeUndefined();
      expect(verdict.reason).toMatch(/could not reach the update server/i);
      expect(verdict.reason).toMatch(/connection/i);
      expect(JSON.stringify(verdict)).not.toMatch(/net::ERR_|ENOTFOUND/i);
    }
  });
});
