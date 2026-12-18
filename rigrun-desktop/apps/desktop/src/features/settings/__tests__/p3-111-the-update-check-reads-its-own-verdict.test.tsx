// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md [[P3-111]](4) -- "infers 'no update' from a five-second timeout".
//
// `ipcMain.handle('updates:check')` has always returned a verdict. The preload
// typed it `Promise<void>`, so the renderer could not read it EVEN IN
// PRINCIPLE, and `handleCheckForUpdates` guessed instead:
//
//     window.rigrun?.updates?.checkForUpdates()?.then?.(() => {
//       setTimeout(() => setState(prev => prev === 'checking' ? 'idle' : prev), 5000);
//     })
//
// Two defects in one line. A feed slower than five seconds resolved as "you are
// up to date" while the answer was still in flight; and a check that never RAN
// -- an unpackaged build, or one already in flight, where electron-updater
// returns `null` -- was indistinguishable from a clean bill of health. That is
// the two-exit-code failure this repository names everywhere else.
//
// The main-process half was wrong too, in a way only a real feed would show:
// `available: !!result?.updateInfo` is TRUE on every successful check, because
// electron-updater 6.7.3 populates `updateInfo` with the latest published
// version whether or not it is newer than the running one. The field that means
// what the name says is `isUpdateAvailable` (types.d.ts:27).
//
// These cases drive the component with NO TIMERS AT ALL. If the guess comes
// back, "no update" stops being observable within a tick and the first case
// fails.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import type { RigrunElectronAPI } from '../../../../../../electron/preload/api';
import { UpdateNotification } from '../update-notification';

type Verdict = Awaited<ReturnType<RigrunElectronAPI['updates']['checkForUpdates']>>;

function installBridge(verdict: Verdict | (() => Promise<Verdict>)) {
  let fireCheck: () => void = () => {};
  const updates: RigrunElectronAPI['updates'] = {
    checkForUpdates: typeof verdict === 'function' ? verdict : async () => verdict,
    downloadUpdate: async () => {},
    installUpdate: async () => {},
    onUpdateAvailable: () => () => {},
    onUpdateDownloaded: () => () => {},
    onDownloadProgress: () => () => {},
    onUpdateError: () => () => {},
  };
  (window as unknown as { rigrun: unknown }).rigrun = {
    updates,
    menu: {
      onCheckForUpdates: (cb: () => void) => {
        fireCheck = cb;
        return () => {};
      },
    },
  };
  return { check: () => fireCheck() };
}

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).rigrun;
  vi.restoreAllMocks();
});

describe('the update check reads its own verdict ([[P3-111]])', () => {
  it('returns to idle IMMEDIATELY when the feed says there is no update', async () => {
    const bridge = installBridge({ checked: true, available: false });
    render(<UpdateNotification />);

    await act(async () => {
      bridge.check();
    });

    // No timer was advanced. Under the old five-second guess the banner would
    // still read "Checking for updates...".
    expect(
      screen.queryByTestId('update-notification'),
      'the banner is still up after a definitive "no update"',
    ).toBeNull();
  });

  it('stays in `checking` when the feed says an update IS available', async () => {
    // The version and the release notes arrive on the `updates:available`
    // event, which carries what the banner renders. Racing it from the
    // promise would paint a version-less "Update available" for one frame.
    const bridge = installBridge({ checked: true, available: true, version: '9.9.9' });
    render(<UpdateNotification />);

    await act(async () => {
      bridge.check();
    });

    expect(screen.getByTestId('update-notification').textContent).toContain('Checking');
  });

  it('reports COULD NOT CHECK as a failure, not as "up to date"', async () => {
    const bridge = installBridge({
      checked: false,
      available: false,
      reason: 'the updater declined to check',
    });
    render(<UpdateNotification />);

    await act(async () => {
      bridge.check();
    });

    const banner = screen.getByTestId('update-notification');
    expect(banner.textContent).toContain('the updater declined to check');
  });

  it('reports a rejected check rather than silently idling', async () => {
    const bridge = installBridge(async () => {
      throw new Error('feed exploded');
    });
    render(<UpdateNotification />);

    await act(async () => {
      bridge.check();
    });

    expect(screen.getByTestId('update-notification').textContent).toContain('feed exploded');
  });
});
