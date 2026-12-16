// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { BrowserWindow } from 'electron';
import log from 'electron-log';

/**
 * F-46: IPC sender validation.
 *
 * Holds a reference to the trusted main window and provides a guard
 * function that all security-sensitive IPC handlers should call.
 */
let trustedMainWindow: BrowserWindow | null = null;

/**
 * Set the trusted main window reference. Must be called after window creation.
 */
export function setTrustedMainWindow(win: BrowserWindow): void {
  trustedMainWindow = win;
  win.on('closed', () => {
    if (trustedMainWindow === win) {
      trustedMainWindow = null;
    }
  });
}

/**
 * Assert that the IPC event sender is the trusted main window's webContents.
 * Throws if the sender is not recognized, preventing untrusted IPC calls
 * from rogue webContents (e.g., webview tags, injected frames).
 */
export function assertTrustedSender(event: Electron.IpcMainInvokeEvent): void {
  if (!trustedMainWindow || event.sender !== trustedMainWindow.webContents) {
    log.warn('Untrusted IPC sender rejected');
    throw new Error('Untrusted IPC sender');
  }
}
