// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';

// ---------------------------------------------------------------------------
// UpdateNotification
//
// A slim, non-intrusive banner that listens for auto-update IPC events from
// the Electron main process. Cycles through states:
//
//   idle -> checking -> available -> downloading -> downloaded
//
// The banner is dismissible but reappears once the download completes so the
// user knows a restart is needed. Errors are shown briefly and then the
// banner returns to idle.
// ---------------------------------------------------------------------------

type UpdateState = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error';

interface UpdateInfo {
  version: string;
  releaseNotes?: string;
}

export const UpdateNotification = React.memo(function UpdateNotification() {
  const [state, setState] = useState<UpdateState>('idle');
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  // -----------------------------------------------------------------------
  // Subscribe to IPC events from the main process
  // -----------------------------------------------------------------------
  useEffect(() => {
    if (typeof window === 'undefined' || !('rigrun' in window)) return;

    const api = window.rigrun?.updates;
    if (!api) return;

    const unsubAvailable = api.onUpdateAvailable(
      (updateInfo: { version: string; releaseNotes?: string }) => {
        setInfo({ version: updateInfo.version, releaseNotes: updateInfo.releaseNotes });
        setState('available');
        setDismissed(false);
      },
    );

    const unsubProgress = api.onDownloadProgress(
      (p: { percent: number }) => {
        setState('downloading');
        setProgress(p.percent);
      },
    );

    const unsubDownloaded = api.onUpdateDownloaded(() => {
      setState('downloaded');
      setProgress(100);
      // Force visible even if previously dismissed
      setDismissed(false);
    });

    const unsubError = api.onUpdateError((error: string) => {
      setErrorMsg(error);
      setState('error');
      // Auto-dismiss error after 8 seconds
      const timer = setTimeout(() => {
        setState('idle');
        setErrorMsg(null);
      }, 8000);
      return () => clearTimeout(timer);
    });

    // Also listen for menu-triggered update checks
    const unsubMenu = window.rigrun?.menu?.onCheckForUpdates?.(() => {
      handleCheckForUpdates();
    });

    return () => {
      unsubAvailable();
      unsubProgress();
      unsubDownloaded();
      unsubError();
      unsubMenu?.();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // -----------------------------------------------------------------------
  // Actions
  // -----------------------------------------------------------------------
  // FINISH.md [[P3-111]](4). This used to INFER "no update" from a five-second
  // timer: `checkForUpdates()` was typed `Promise<void>` in the preload, so the
  // renderer could not read the verdict even in principle, and a slow feed --
  // which is the normal case over a metered link -- resolved as "you are up to
  // date" while the answer was still in flight. The main-process handler had
  // returned a verdict the whole time; the two halves were never joined.
  //
  // Three outcomes now, not two. `checked: false` means the updater did not
  // LOOK (an unpackaged build, or a check already in flight) and is reported as
  // a failure rather than as a clean bill of health, which is the third exit
  // code wearing a boolean.
  const handleCheckForUpdates = useCallback(() => {
    if (typeof window === 'undefined' || !('rigrun' in window)) return;
    setState('checking');
    window.rigrun?.updates
      ?.checkForUpdates()
      ?.then?.((verdict) => {
        if (!verdict?.checked) {
          setErrorMsg(verdict?.error ?? verdict?.reason ?? 'the update check did not run');
          setState('error');
          return;
        }
        // An available update arrives as the `updates:available` event, which
        // carries the version and the release notes this banner renders. Stay
        // in `checking` for it rather than racing it from here.
        if (!verdict.available) {
          setState((prev) => (prev === 'checking' ? 'idle' : prev));
        }
      })
      .catch?.((err: unknown) => {
        setErrorMsg(String(err));
        setState('error');
      });
  }, []);

  const handleDownload = useCallback(() => {
    if (typeof window === 'undefined' || !('rigrun' in window)) return;
    setState('downloading');
    setProgress(0);
    window.rigrun?.updates?.downloadUpdate();
  }, []);

  const handleInstall = useCallback(() => {
    if (typeof window === 'undefined' || !('rigrun' in window)) return;
    window.rigrun?.updates?.installUpdate();
  }, []);

  const handleDismiss = useCallback(() => {
    setDismissed(true);
  }, []);

  // -----------------------------------------------------------------------
  // Render — nothing when idle or dismissed (unless downloaded)
  // -----------------------------------------------------------------------
  if (state === 'idle') return null;
  if (dismissed && state !== 'downloaded') return null;

  return (
    <div
      className="flex items-center justify-between gap-3 px-4 py-1.5 text-xs font-medium shrink-0"
      style={{
        backgroundColor: state === 'error'
          ? 'color-mix(in srgb, #ef4444 15%, var(--c-bg-surface))'
          : 'color-mix(in srgb, var(--c-accent) 10%, var(--c-bg-surface))',
        borderBottom: '1px solid var(--c-border)',
        color: 'var(--c-text-primary)',
      }}
      role="status"
      aria-live="polite"
      data-testid="update-notification"
    >
      {/* Left side: icon + status text */}
      <div className="flex items-center gap-2 min-w-0">
        {/* Update icon */}
        <svg
          className="h-3.5 w-3.5 shrink-0"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          strokeWidth={2}
          aria-hidden="true"
          style={{
            color: state === 'error' ? '#ef4444' : 'var(--c-accent)',
          }}
        >
          {state === 'error' ? (
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
          ) : (
            <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
          )}
        </svg>

        {/* Status text */}
        <span className="truncate" style={{ color: 'var(--c-text-secondary)' }}>
          {state === 'checking' && 'Checking for updates\u2026'}
          {state === 'available' && (
            <>
              Update available:{' '}
              <span style={{ color: 'var(--c-accent)', fontWeight: 600 }}>
                v{info?.version}
              </span>
            </>
          )}
          {state === 'downloading' && (
            <>
              Downloading update\u2026{' '}
              <span style={{ color: 'var(--c-accent)', fontWeight: 600 }}>
                {progress}%
              </span>
            </>
          )}
          {state === 'downloaded' && (
            <>
              Update{' '}
              <span style={{ color: 'var(--c-accent)', fontWeight: 600 }}>
                v{info?.version}
              </span>{' '}
              ready to install
            </>
          )}
          {state === 'error' && (
            <>
              Update error: {errorMsg || 'Unknown error'}
            </>
          )}
        </span>
      </div>

      {/* Right side: action buttons */}
      <div className="flex items-center gap-2 shrink-0">
        {/* Download button (when update is available) */}
        {state === 'available' && (
          <button
            type="button"
            onClick={handleDownload}
            className="rounded-md px-2.5 py-0.5 text-xs font-medium transition-opacity hover:opacity-80"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
            data-testid="update-download-btn"
          >
            Download
          </button>
        )}

        {/* Progress bar (when downloading) */}
        {state === 'downloading' && (
          <div
            className="h-1.5 w-20 rounded-full overflow-hidden"
            style={{ backgroundColor: 'var(--c-border)' }}
            role="progressbar"
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`Download progress: ${progress}%`}
          >
            <div
              className="h-full rounded-full transition-all duration-300"
              style={{
                width: `${progress}%`,
                backgroundColor: 'var(--c-accent)',
              }}
            />
          </div>
        )}

        {/* Restart button (when downloaded) */}
        {state === 'downloaded' && (
          <button
            type="button"
            onClick={handleInstall}
            className="rounded-md px-2.5 py-0.5 text-xs font-medium transition-opacity hover:opacity-80"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
            data-testid="update-install-btn"
          >
            Restart Now
          </button>
        )}

        {/* Dismiss button (always shown except during checking) */}
        {state !== 'checking' && (
          <button
            type="button"
            onClick={handleDismiss}
            className="flex h-5 w-5 items-center justify-center rounded-md transition-opacity hover:opacity-70"
            style={{ color: 'var(--c-text-tertiary)' }}
            aria-label="Dismiss update notification"
            data-testid="update-dismiss-btn"
          >
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
});

export default UpdateNotification;
