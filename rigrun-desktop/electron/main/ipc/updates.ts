// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ELEC-HIGH02: All update IPC handlers now verify the sender via
// assertTrustedSender to prevent untrusted webContents from triggering
// application updates (which could be a privilege escalation vector).

import { ipcMain } from 'electron';
import log from 'electron-log';
import { autoUpdater } from 'electron-updater';
import { assertTrustedSender } from './security';
import { isAirGapped } from '../egress-policy';

const AIR_GAPPED_UPDATE_REASON =
  'Air-gapped mode is on. Turn it off in Settings > Routing to check for updates.';

const NO_UPDATE_FEED_REASON = 'this build does not include an update feed';
const NO_PUBLISHED_RELEASE_REASON = 'no published release is available yet';
const OFFLINE_UPDATE_REASON =
  'could not reach the update server — check your internet connection';

const UPDATE_NETWORK_ERROR_RE =
  /\bnet::ERR_(?:NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_ABORTED|ADDRESS_UNREACHABLE|TIMED_OUT|PROXY_CONNECTION_FAILED|FAILED)\b|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/i;

function sanitizeUpdaterErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? raw;
  return firstLine
    .replace(/^(?:Error:\s*)+/i, '')
    .replace(/((?:set-)?cookie)(\s*[:=]\s*)[^\n\r]*/gi, '$1$2<redacted>')
    .replace(/(_gh_sess|_octo|user_session|__Host-[A-Za-z0-9_-]+)=[^;,\s]*/gi, '$1=<redacted>')
    .replace(/'?[A-Za-z]:\\[^\s'"]+'?/g, '<local path>')
    .replace(/'?\/(?:Users|home|var|tmp|opt|etc|private)\/[^\s'"]+'?/g, '<local path>')
    .trim();
}

function classifyUpdateFailure(err: unknown): { reason?: string; error?: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (
    /\bERR_UPDATER_CHANNEL_FILE_NOT_FOUND\b/i.test(raw) ||
    /\bENOENT\b[\s\S]*?\b(?:dev-)?app-update\.yml\b/i.test(raw)
  ) {
    return { reason: NO_UPDATE_FEED_REASON };
  }
  if (
    /\b40[46]\b|Cannot find .+ in the (?:latest )?release|No published versions|Unable to find latest version/i.test(
      raw,
    )
  ) {
    return { reason: NO_PUBLISHED_RELEASE_REASON };
  }
  if (UPDATE_NETWORK_ERROR_RE.test(raw)) {
    return { reason: OFFLINE_UPDATE_REASON };
  }
  return { error: sanitizeUpdaterErrorMessage(err) || 'unknown updater error' };
}

export function registerUpdateHandlers(): void {
  // Configure auto-updater for code-signed packages only
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  /**
   * FINISH.md [[P3-111]](4) -- this handler always knew the answer and the
   * caller never read it.
   *
   * `available: !!result?.updateInfo` was wrong twice over. electron-updater
   * 6.7.3 populates `updateInfo` on EVERY successful check -- it describes the
   * latest published version, whether or not that version is newer than the
   * running one -- so the old expression answered "available" for a machine
   * already up to date. `UpdateCheckResult.isUpdateAvailable` (types.d.ts:27)
   * is the field that means what the name says.
   *
   * And `result` is `null` when electron-updater declines to check at all (an
   * unpackaged dev build, or `checkForUpdatesAndNotify` already in flight).
   * That is not "no update"; it is "did not look". The three states are
   * returned distinctly -- `checked: false` is the third exit code wearing a
   * boolean, and update-notification.tsx renders it as "could not check"
   * rather than as a clean bill of health.
   */
  ipcMain.handle('updates:check', async (event) => {
    assertTrustedSender(event);
    log.info('Update check requested via IPC');
    if (isAirGapped()) {
      return { checked: false, available: false, reason: AIR_GAPPED_UPDATE_REASON };
    }
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result) {
        return { checked: false, available: false, reason: 'the updater declined to check' };
      }
      return {
        checked: true,
        available: result.isUpdateAvailable,
        version: result.updateInfo?.version,
      };
    } catch (err) {
      log.error('Update check failed:', err);
      return { checked: false, available: false, ...classifyUpdateFailure(err) };
    }
  });

  ipcMain.handle('updates:download', async (event) => {
    assertTrustedSender(event);
    log.info('Update download requested via IPC');
    if (isAirGapped()) {
      return { success: false, reason: AIR_GAPPED_UPDATE_REASON, error: AIR_GAPPED_UPDATE_REASON };
    }
    try {
      await autoUpdater.downloadUpdate();
      return { success: true };
    } catch (err) {
      log.error('Update download failed:', err);
      const classified = classifyUpdateFailure(err);
      return { success: false, ...classified, error: classified.error ?? classified.reason };
    }
  });

  ipcMain.handle('updates:install', async (event) => {
    assertTrustedSender(event);
    log.info('Update install requested via IPC');
    autoUpdater.quitAndInstall();
  });
}
