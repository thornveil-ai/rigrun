// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `will-navigate` allowlist — FINISH.md P0-96(3).
 *
 * A navigation that this predicate permits happens INSIDE the app window and
 * keeps the same webContents, which means the preload stays injected and
 * `assertTrustedSender()` keeps passing. Whatever ends up at that origin holds
 * the entire IPC surface. `file:` was on the list; it is not a scheme this app
 * ever loads, and it is a scheme an attacker can reach with a crafted link.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeAllListeners: vi.fn() },
  session: { defaultSession: { setPermissionRequestHandler: vi.fn(), webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { openExternal: vi.fn() },
  app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/tmp' },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) { return this.m.has(k) ? this.m.get(k) : d; }
    set(k: string, v: unknown) { this.m.set(k, v); }
    delete(k: string) { this.m.delete(k); }
  }
  return { default: MockStore };
});

vi.mock('../ipc/preferences', () => ({
  readPreferenceSafe: () => null,
  readPreferenceOutcome: () => ({ status: 'absent' }),
}));

vi.mock('../context-menu', () => ({ attachContextMenu: vi.fn() }));

describe('in-app navigation allowlist (P0-96)', () => {
  it('refuses file: navigation, which would carry the preload and the IPC surface', async () => {
    const { isAllowedInAppNavigation } = await import('../window');
    expect(isAllowedInAppNavigation('file:///C:/Users/victim/evil.html')).toBe(false);
    expect(isAllowedInAppNavigation('file:///etc/passwd')).toBe(false);
  });

  it('allows the production app:// origin', async () => {
    const { isAllowedInAppNavigation } = await import('../window');
    expect(isAllowedInAppNavigation('app://localhost/index.html')).toBe(true);
  });

  it('allows the dev server', async () => {
    const { DEV_SERVER_PORT } = await import('../constants');
    const { isAllowedInAppNavigation } = await import('../window');
    expect(isAllowedInAppNavigation(`http://localhost:${DEV_SERVER_PORT}/`)).toBe(true);
    expect(isAllowedInAppNavigation(`http://127.0.0.1:${DEV_SERVER_PORT}/chat`)).toBe(true);
  });

  it('refuses remote origins and unparseable URLs', async () => {
    const { isAllowedInAppNavigation } = await import('../window');
    expect(isAllowedInAppNavigation('https://evil.example.com/')).toBe(false);
    expect(isAllowedInAppNavigation('http://localhost:9999/')).toBe(false);
    expect(isAllowedInAppNavigation('not a url')).toBe(false);
  });
});
