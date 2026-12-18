// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1898 — window geometry was restored without asking whether the
 * display still exists.
 *
 * `window.ts` passed stored `x`/`y` straight into `new BrowserWindow`, and
 * `screen` was imported NOWHERE in `electron/main`. `getAllDisplays` appeared
 * exactly once in the whole tree — as a mock, in
 * `shell-security-controls.test.ts` — a test double for a call that did not
 * exist, which is why nothing ever went red.
 *
 * `createStateStore` was already hardened for this file against a UTF-8 BOM, a
 * torn write and unparseable config. All three are PARSE failures. This is a
 * SEMANTIC one: valid JSON naming a monitor that is no longer plugged in
 * parses perfectly and opens the window where nobody can see it, which to a
 * user is indistinguishable from the app not starting.
 *
 * WHAT IS DELIBERATELY NOT FIXED. A window a user parked half off the edge is
 * not a mistake and is left where they put it — the test below pins that
 * directly, because a "fix" that re-centres every slightly-offset window is a
 * worse defect than the one being closed and would be indistinguishable from
 * it in a bug report.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeAllListeners: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { openExternal: vi.fn() },
  app: {
    isPackaged: false,
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    whenReady: () => Promise.resolve(),
  },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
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
  }
  return { default: MockStore };
});

vi.mock('../ipc/preferences', () => ({
  readPreferenceSafe: () => null,
  readPreferenceOutcome: () => ({ status: 'absent' }),
}));
vi.mock('../context-menu', () => ({ attachContextMenu: vi.fn() }));

const LAPTOP = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
const WITH_SECOND = [
  { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
  { workArea: { x: 1920, y: 0, width: 2560, height: 1440 } },
];

describe('P3-1898 restored geometry is validated against the machine it lands on', () => {
  it('a position on a monitor that is no longer plugged in is dropped', async () => {
    const { windowStateOnDisplays } = await import('../window');
    const saved = { width: 1200, height: 800, x: 2400, y: 300, isMaximized: false };

    // Same saved state, two machines. On the docked machine it is honoured; on
    // the undocked one it is not. Asserting BOTH is what separates "validates"
    // from "always discards", which would pass an x-is-undefined test too.
    expect(windowStateOnDisplays(saved, WITH_SECOND)).toMatchObject({ x: 2400, y: 300 });

    const undocked = windowStateOnDisplays(saved, LAPTOP);
    expect(undocked.x, 'the window opened on a display that is not there').toBeUndefined();
    expect(undocked.y).toBeUndefined();
    expect(undocked.width, 'size should survive a position it could not keep').toBe(1200);
  });

  it('a window the user parked half off the edge is left where they put it', () => {
    // Not a nanny. 320 of 1200 px on screen is a choice, not corruption.
    return import('../window').then(({ windowStateOnDisplays }) => {
      const parked = { width: 1200, height: 800, x: 1600, y: 100, isMaximized: false };
      expect(windowStateOnDisplays(parked, LAPTOP)).toMatchObject({ x: 1600, y: 100 });
    });
  });

  it('a window larger than any display is clamped to one that fits', async () => {
    const { windowStateOnDisplays } = await import('../window');
    const huge = { width: 5000, height: 4000, x: 0, y: 0, isMaximized: false };
    const out = windowStateOnDisplays(huge, LAPTOP);
    expect(out.width).toBe(1920);
    expect(out.height).toBe(1080);
  });

  it('an unanswerable screen enumeration restores rather than forgetting', async () => {
    const { windowStateOnDisplays } = await import('../window');
    const saved = { width: 1200, height: 800, x: 100, y: 100, isMaximized: false };
    // If `screen` throws or returns nothing, the question is unanswered, not
    // answered "off-screen". Discarding here would make every launch forget its
    // geometry the day this call started failing — exit 2, not exit 1.
    expect(windowStateOnDisplays(saved, [])).toEqual(saved);
  });

  it('a half-written record with no x/y does not throw and does not invent one', async () => {
    const { windowStateOnDisplays } = await import('../window');
    const partial = { width: 1200, height: 800, isMaximized: false };
    const out = windowStateOnDisplays(partial, LAPTOP);
    expect(out.x).toBeUndefined();
    expect(out.y).toBeUndefined();
  });

  it('getWindowState — the path createMainWindow actually calls — applies it', async () => {
    // The validator existing and the product using it are two different facts,
    // and this repository's dominant defect is shipping only the first.
    const mod = await import('../window');
    const state = mod.getWindowState();
    expect(state.width).toBeLessThanOrEqual(1920);
    expect(state.height).toBeLessThanOrEqual(1080);
  });
});
