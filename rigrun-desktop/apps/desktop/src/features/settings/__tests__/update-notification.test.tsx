// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-6 — the four testids the crawl cannot reach, covered here.
//
// `update-notification`, `update-download-btn`, `update-install-btn` and
// `update-dismiss-btn` were four of the forty-eight declared testids that had
// never rendered in any reachability run, and unlike the other forty-four they
// cannot be reached by seeding data or by driving the UI. This component is
// driven entirely by the Electron preload bridge: it returns early unless
// `'rigrun' in window`, and every state change comes from a
// `window.rigrun.updates` callback. A browser crawl has no preload.
//
// Stubbing one INSIDE the crawl was considered and rejected, and the reasoning
// is recorded in NOT_RENDERED_BY_CRAWL in apps/desktop/e2e/reachability.spec.ts:
// `'rigrun' in window` is this app's Electron detector in a dozen places and
// several of them then dereference members with a non-null assertion, so a
// partial stub makes the app throw and the crawl reports a product crash that
// only the stub caused. A faithful stub is a fifty-method fabricated platform.
//
// What was actually at stake is narrower than "reachability": a crash in JSX
// nothing renders cannot be detected. That much a render test does supply, and
// it supplies it in a second rather than in a thirty-minute crawl. What it does
// NOT supply is proof that the real preload delivers these events with these
// shapes — an Electron-hosted crawl is the instrument for that, and this repo
// does not have one. The gap is named here so nobody reads a green suite as
// having closed it.
//
// The stub below is deliberately typed as the real `updates` slice of
// RigrunElectronAPI, so a change to that interface is a compile error here
// rather than a test that keeps passing against a shape the app no longer uses.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';
import type { RigrunElectronAPI } from '../../../../../../electron/preload/api';
import { UpdateNotification } from '../update-notification';

type UpdatesApi = RigrunElectronAPI['updates'];

/** Callbacks the component registers, so the test can play the main process. */
type Emitters = {
  available: (info: { version: string; releaseNotes?: string }) => void;
  downloaded: () => void;
  progress: (p: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void;
  error: (e: string) => void;
};

function installBridge(): { emit: Emitters; calls: string[] } {
  const calls: string[] = [];
  const emit: Emitters = {
    available: () => {},
    downloaded: () => {},
    progress: () => {},
    error: () => {},
  };

  const updates: UpdatesApi = {
    // [[P3-111]](4): the bridge returns the VERDICT the main process has
    // always returned. It used to resolve `void`, which is what let the
    // component infer 'no update' from a five-second timer with the
    // compiler's blessing.
    checkForUpdates: async () => {
      calls.push('checkForUpdates');
      return { checked: true, available: false };
    },
    downloadUpdate: async () => {
      calls.push('downloadUpdate');
    },
    installUpdate: async () => {
      calls.push('installUpdate');
    },
    onUpdateAvailable: (cb) => {
      emit.available = cb;
      return () => {};
    },
    onUpdateDownloaded: (cb) => {
      emit.downloaded = cb;
      return () => {};
    },
    onDownloadProgress: (cb) => {
      emit.progress = cb;
      return () => {};
    },
    onUpdateError: (cb) => {
      emit.error = cb;
      return () => {};
    },
  };

  // Only the slice this component uses. Any OTHER component rendered in this
  // file would see a half-built bridge and behave badly — which is precisely
  // the argument against doing this in the crawl, where the whole app renders.
  (window as unknown as { rigrun: unknown }).rigrun = { updates };
  return { emit, calls };
}

describe('UpdateNotification (P4-6: unreachable from a browser crawl)', () => {
  let bridge: ReturnType<typeof installBridge>;

  beforeEach(() => {
    bridge = installBridge();
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as Record<string, unknown>).rigrun;
    vi.restoreAllMocks();
  });

  it('renders nothing at all until the main process says something', () => {
    const { container } = render(<UpdateNotification />);
    expect(container.innerHTML, 'the banner is visible while idle').toBe('');
  });

  it('renders the banner and its Download button when an update is available', () => {
    render(<UpdateNotification />);
    act(() => bridge.emit.available({ version: '9.9.9', releaseNotes: 'Seeded notes' }));

    expect(screen.getByTestId('update-notification')).toBeTruthy();
    expect(screen.getByTestId('update-download-btn')).toBeTruthy();
    expect(screen.getByTestId('update-dismiss-btn')).toBeTruthy();

    fireEvent.click(screen.getByTestId('update-download-btn'));
    expect(bridge.calls, 'Download did not reach the bridge').toContain('downloadUpdate');
  });

  it('shows progress while downloading, then Restart Now once downloaded', () => {
    render(<UpdateNotification />);
    act(() => bridge.emit.available({ version: '9.9.9' }));

    act(() => bridge.emit.progress({ percent: 42, bytesPerSecond: 1, transferred: 42, total: 100 }));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');
    // Nothing to press mid-download: the buttons are state-exclusive.
    expect(screen.queryByTestId('update-download-btn')).toBeNull();
    expect(screen.queryByTestId('update-install-btn')).toBeNull();

    act(() => bridge.emit.downloaded());
    expect(screen.getByTestId('update-install-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('update-install-btn'));
    expect(bridge.calls, 'Restart Now did not reach the bridge').toContain('installUpdate');
  });

  it('dismisses, and comes back anyway once the download finishes', () => {
    render(<UpdateNotification />);
    act(() => bridge.emit.available({ version: '9.9.9' }));

    fireEvent.click(screen.getByTestId('update-dismiss-btn'));
    expect(screen.queryByTestId('update-notification'), 'dismiss did not hide the banner').toBeNull();

    // The component overrides a dismissal on 'downloaded' on purpose — the user
    // has to know a restart is pending. Asserted because it is the one piece of
    // this component's behaviour a reader would call a bug.
    act(() => bridge.emit.downloaded());
    expect(
      screen.getByTestId('update-notification'),
      'a completed download must reopen the banner even after a dismissal',
    ).toBeTruthy();
  });

  it('renders the error state without throwing', () => {
    render(<UpdateNotification />);
    act(() => bridge.emit.error('signature verification failed'));
    expect(screen.getByTestId('update-notification')).toBeTruthy();
    expect(screen.getByText(/signature verification failed/)).toBeTruthy();
  });
});
