// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { autoUpdater, UpdateInfo } from 'electron-updater';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import { UPDATE_CHECK_INTERVAL_MS } from './constants';
import { onBackendReadiness } from './backend-readiness';
import { airGapKnown, isAirGapped } from './egress-policy';
import { readPreferenceSafe } from './ipc/preferences';

// Guard against multiple initializations (e.g., window recreate, reload)
let updaterInitialized = false;
let updateCheckInterval: ReturnType<typeof setInterval> | null = null;

export function setupAutoUpdater(mainWindow: BrowserWindow): void {
  if (updaterInitialized) {
    log.info('Auto-updater already initialized, skipping');
    return;
  }
  updaterInitialized = true;

  // FINISH.md P3-242. `autoUpdater.logger = log` is what routed electron-updater's
  // internals into electron-log, and electron-updater dumps the FULL HTTP response
  // -- status line, body and every response header -- at error level when a check
  // fails. Against a PRIVATE repo every launch fails with 404, so each start wrote
  // roughly 150 lines at [error] into
  //     %APPDATA%\rigrun-desktop\logs\main.log
  // including GitHub's Set-Cookie headers:
  //     set-cookie: _gh_sess=...; _octo=...
  //
  // Two separate problems, and they need separate fixes:
  //
  //   1. SESSION COOKIES WERE BEING PERSISTED TO DISK. _gh_sess is a session
  //      credential. It is short-lived and it is anonymous here -- nobody is
  //      logged in -- so this is not an account compromise. It is still a
  //      credential-shaped value written to a plain-text file that users attach
  //      to bug reports, and nothing needed it to be there. Redaction is cheap
  //      and the alternative is asking every future reader to notice.
  //
  //   2. IT WAS LOGGED AT [error]. A private repo returning 404 to an
  //      unauthenticated client is the EXPECTED, correct, unactionable outcome
  //      documented at length in electron-builder.yml's `publish:` block. Logging
  //      it three times per launch at the highest severity trains whoever reads
  //      this log to skip [error] lines, which is the one habit a log must never
  //      teach.
  //
  // The wrapper below fixes both without hiding anything: cookie values are
  // replaced with a marker that says a redaction happened, the update-check 404
  // is stated once per session in plain language, and everything else passes
  // through at its original level. Nothing is dropped silently -- repeats go to
  // debug, which is still on disk if someone needs them.
  //
  // WITHDRAWN, SECOND AND FINAL TIME (FINISH.md P0-2722 / P0-2982). This
  // paragraph used to say "this resolves itself when the repository is
  // published and the check starts returning 200". It is the exact opposite,
  // and the classifier ~40 lines below now carries the measurement that says
  // so: publication with no release yet produces "No published versions on
  // GitHub", and a tags-only repository terminates 406 -- neither contains a
  // 404, so the old suppression let both through at [error]. Publication made
  // this feature LOUDER, not quieter, until the widened classifier below.
  //
  // What publication actually needs is P0-2723's seven preconditions, of which
  // "public" is only the first. Nothing here resolves itself.

  /** Replace cookie values with a marker. Keeps the header name so the reader
   *  can see that something was there and that we removed it. */
  const redact = (s: string): string =>
    s
      .replace(/((?:set-)?cookie)(\s*[:=]\s*)[^\n\r]*/gi, '$1$2<redacted>')
      .replace(/(_gh_sess|_octo|user_session|__Host-[A-Za-z0-9_-]+)=[^;,\s]*/gi, '$1=<redacted>');

  const fmt = (args: unknown[]): string =>
    args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');

  // True for "no update can be offered yet", which is a STATE and not a fault.
  //
  // FINISH.md P0-2722 (the row that MEASURED this; the citation here read
  // P0-2725, which is the tag-convention row and says nothing about log
  // levels -- corrected by lane 69B as P0-2983). This used to be
  // `isUnreadableFeed` and matched only the
  // private-repository 404. Lane 67E measured what publication actually does,
  // with a control (`jeranaias/zarnitsa`, public, zero releases):
  //
  //   private today          "HttpError: 404"                  -> matched
  //   public, zero releases  "No published versions on GitHub" -> NOT matched
  //   public, tags no Release  terminates 406                  -> NOT matched
  //
  // So the quiet state was the one we are LEAVING, and both states publication
  // can produce reached log.error -- and, because the check below gated only
  // the log, a red "Update error:" banner for 8 s on every check. The source
  // comments here promised "this resolves itself at publication". It is the
  // exact opposite, and the row that said so is being corrected with this.
  //
  // Kept deliberately: 404 means NOT READABLE rather than wrong URL, because
  // GitHub answers 404 rather than 403 to an unauthenticated caller. That
  // reasoning is correct and non-obvious; it is simply no longer the only case.
  const noUpdateAvailableYet = (text: string): boolean =>
    // EVERY ALTERNATIVE BELOW WAS READ OUT OF electron-updater@6.7.3 ITSELF,
    // not guessed. The first cut of this regex said `Cannot find (?:latest|
    // channel) file`, which matches NOTHING the library emits -- its real
    // messages interpolate the channel file name:
    //   "Cannot find ${channelFile} in the latest release artifacts (...)"
    //   "Cannot find ${channelFile} in the latest release assets"
    //   "Cannot find ${channelFile} in the release ${...}"
    //   "No published versions on GitHub"
    //   "Unable to find latest version on GitHub (${url}), please ensure..."
    // A test arm caught the gap on its first run; the strings were then taken
    // from node_modules rather than from memory, because a production
    // classifier matched against an invented message is a rule that never fires
    // -- which is exactly how homework-gate shipped a literal backspace for a
    // year (P0-2101).
    /\b40[46]\b|Cannot find .+ in the (?:latest )?release|No published versions|Unable to find latest version|ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|\bENOENT\b[\s\S]*?\b(?:dev-)?app-update\.yml\b/i.test(
      text,
    );

  let feedUnreadableReported = false;

  const updaterLog = {
    debug: (...args: unknown[]) => log.debug(redact(fmt(args))),
    info: (...args: unknown[]) => log.info(redact(fmt(args))),
    warn: (...args: unknown[]) => log.warn(redact(fmt(args))),
    error: (...args: unknown[]) => {
      const text = redact(fmt(args));
      if (!noUpdateAvailableYet(text)) {
        log.error(text);
        return;
      }
      if (!feedUnreadableReported) {
        feedUnreadableReported = true;
        log.warn(
          'No update can be offered yet. This is a STATE, not a fault: the ' +
            'release repository is private (GitHub answers 404 rather than 403 to an ' +
            'unauthenticated caller, so this means "not readable", not "wrong URL"), or ' +
            'it is public and has no published release yet. Further occurrences this ' +
            'session are logged at debug. Full response follows once:',
        );
        log.warn(text);
        return;
      }
      log.debug(text);
    },
  };

  autoUpdater.logger = updaterLog;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  const maybeCheck = (trigger: 'launch' | 'interval'): void => {
    if (isAirGapped()) {
      log.info(`Auto-update check (${trigger}) skipped: Air-gapped mode is on.`);
      return;
    }
    if (!airGapKnown()) {
      log.info(`Auto-update check (${trigger}) skipped: server Air-gapped posture is not yet known.`);
      return;
    }
    // S12: Automatic updates are Experimental and cannot work on an unsigned build.
    // Default OFF unless the user explicitly opted in (`updates_auto_check === 'true'`).
    if (readPreferenceSafe('updates_auto_check') !== 'true') {
      log.info(`Auto-update check (${trigger}) skipped: automatic update checks are off by default.`);
      return;
    }
    autoUpdater.checkForUpdates().catch((err) => {
      log.warn(`${trigger === 'launch' ? 'Auto-update' : 'Periodic update'} check failed:`, err);
    });
  };

  // Launch check runs once, on the first backend ready event, so Air-gapped posture is known.
  let launchChecked = false;
  const unsubReadiness = onBackendReadiness((readiness) => {
    if (!launchChecked && readiness.state === 'ready') {
      launchChecked = true;
      unsubReadiness();
      maybeCheck('launch');
    }
  });

  // Check periodically - store interval ID for cleanup
  updateCheckInterval = setInterval(() => {
    maybeCheck('interval');
  }, UPDATE_CHECK_INTERVAL_MS);

  // Clean up interval and listeners on window close
  mainWindow.on('closed', () => {
    unsubReadiness();
    if (updateCheckInterval) {
      clearInterval(updateCheckInterval);
      updateCheckInterval = null;
    }
    autoUpdater.removeAllListeners();
    updaterInitialized = false;
  });

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    log.info('Update available:', info.version);
    // Guard against sending IPC to a destroyed window
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updates:available', {
        version: info.version,
        releaseNotes:
          typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      });
    }
  });

  autoUpdater.on('download-progress', (progress) => {
    log.info(`Download progress: ${progress.percent.toFixed(1)}%`);
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updates:download-progress', {
        percent: Math.round(progress.percent),
        bytesPerSecond: progress.bytesPerSecond,
        transferred: progress.transferred,
        total: progress.total,
      });
    }
  });

  autoUpdater.on('update-downloaded', () => {
    log.info('Update downloaded, ready to install');
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updates:downloaded');
    }
  });

  autoUpdater.on('error', (err) => {
    // P3-242: through the same wrapper as electron-updater's own output, so the
    // private-repo 404 is stated once at warn instead of a third time at error,
    // and any cookie-bearing detail on the error is redacted here too.
    updaterLog.error('Auto-update error:', err);
    // P0-2722 (was cited as P0-2725, the tag-convention row -- corrected by
    // lane 69B as P0-2983). The suppression above gated only the LOG, so this line sent
    // every feed state to the renderer and update-notification.tsx:195 drew a
    // red "Update error:" banner for 8 s. "There is no release to update to"
    // is not something a user can act on, and after publication it would have
    // been every user, on every check. A REAL updater failure still arrives
    // here and still reaches the renderer, because that one is a fault.
    if (!mainWindow.isDestroyed() && !noUpdateAvailableYet(redact(err.message))) {
      // The renderer gets the redacted message for the same reason the log does:
      // it ends up in bug reports. U7: translate raw network/DNS error codes
      // (such as net::ERR_NAME_NOT_RESOLVED) into plain connection wording.
      const redacted = redact(err.message);
      const userMessage =
        /\bnet::ERR_(?:NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_ABORTED|ADDRESS_UNREACHABLE|TIMED_OUT|PROXY_CONNECTION_FAILED|FAILED)\b|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/i.test(
          redacted,
        )
          ? 'Could not reach the update server. Check your internet connection.'
          : redacted;
      mainWindow.webContents.send('updates:error', userMessage);
    }
  });
}
