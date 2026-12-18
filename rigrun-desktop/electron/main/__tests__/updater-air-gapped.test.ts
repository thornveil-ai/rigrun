// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BackendReadiness } from '../../preload/api';

const h = vi.hoisted(() => ({
  checkForUpdates: vi.fn(() => Promise.resolve(null)),
  readinessListeners: [] as Array<(r: BackendReadiness) => void>,
  prefs: new Map<string, string>(),
}));

vi.mock('electron-updater', () => ({
  autoUpdater: {
    logger: null,
    autoDownload: true,
    autoInstallOnAppQuit: false,
    checkForUpdates: h.checkForUpdates,
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  UpdateInfo: class {},
}));

vi.mock('electron', () => ({ BrowserWindow: class {} }));

vi.mock('electron-log', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../constants', () => ({ UPDATE_CHECK_INTERVAL_MS: 3_600_000 }));

vi.mock('../backend-readiness', () => ({
  onBackendReadiness: (cb: (r: BackendReadiness) => void) => {
    h.readinessListeners.push(cb);
    return () => {
      h.readinessListeners = h.readinessListeners.filter((l) => l !== cb);
    };
  },
}));

vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: (key: string) => {
    const v = h.prefs.get(key);
    return v === undefined ? { status: 'absent' } : { status: 'ok', value: v };
  },
  readPreferenceSafe: (key: string) => h.prefs.get(key) ?? null,
}));

const AIR_GAP_VARS = ['RIGRUN_OFFLINE', 'RIGRUN_NO_NETWORK', 'RIGRUN_PARANOID'];
const savedEnv: Record<string, string | undefined> = {};

function fakeWindow() {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() },
    on: vi.fn(),
  } as never;
}

function fireReady() {
  for (const cb of [...h.readinessListeners]) {
    cb({ state: 'ready', watchedMs: 100, url: 'http://127.0.0.1:8787/health' });
  }
}

describe('auto-updater obeys Air-gapped posture and preference (B38)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    h.checkForUpdates.mockClear();
    h.readinessListeners = [];
    h.prefs.clear();
    for (const v of AIR_GAP_VARS) {
      savedEnv[v] = process.env[v];
      delete process.env[v];
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const v of AIR_GAP_VARS) {
      if (savedEnv[v] === undefined) delete process.env[v];
      else process.env[v] = savedEnv[v] as string;
    }
  });

  it('does not check on setupAutoUpdater alone before the server reports posture', async () => {
    const { setupAutoUpdater } = await import('../updater');
    setupAutoUpdater(fakeWindow());

    expect(h.checkForUpdates).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_600_000);
    expect(h.checkForUpdates).not.toHaveBeenCalled();
  });

  it('never checks when the server reports air_gapped: true even if updates_auto_check is true', async () => {
    h.prefs.set('updates_auto_check', 'true');
    const { recordServerAirGapped } = await import('../egress-policy');
    const { setupAutoUpdater } = await import('../updater');

    setupAutoUpdater(fakeWindow());
    recordServerAirGapped({ air_gapped: true });
    fireReady();
    vi.advanceTimersByTime(3_600_000);

    expect(h.checkForUpdates).not.toHaveBeenCalled();
  });

  it('S12: makes no automatic update request by default when updates_auto_check is unset', async () => {
    const { recordServerAirGapped } = await import('../egress-policy');
    const { setupAutoUpdater } = await import('../updater');

    setupAutoUpdater(fakeWindow());
    recordServerAirGapped({ air_gapped: false });
    fireReady();
    vi.advanceTimersByTime(3_600_000);

    expect(h.checkForUpdates).not.toHaveBeenCalled();
  });

  it('checks once on first ready and again on interval only when updates_auto_check is explicitly true and air_gapped is false', async () => {
    h.prefs.set('updates_auto_check', 'true');
    const { recordServerAirGapped } = await import('../egress-policy');
    const { setupAutoUpdater } = await import('../updater');

    setupAutoUpdater(fakeWindow());
    recordServerAirGapped({ air_gapped: false });
    fireReady();
    expect(h.checkForUpdates).toHaveBeenCalledTimes(1);

    // Additional ready samples do not re-trigger the one-shot launch check
    fireReady();
    expect(h.checkForUpdates).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3_600_000);
    expect(h.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('does not check when updates_auto_check preference is false', async () => {
    h.prefs.set('updates_auto_check', 'false');
    const { recordServerAirGapped } = await import('../egress-policy');
    const { setupAutoUpdater } = await import('../updater');

    setupAutoUpdater(fakeWindow());
    recordServerAirGapped({ air_gapped: false });
    fireReady();
    vi.advanceTimersByTime(3_600_000);

    expect(h.checkForUpdates).not.toHaveBeenCalled();
  });
});
