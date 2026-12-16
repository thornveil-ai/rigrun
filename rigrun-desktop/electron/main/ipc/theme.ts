// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ipcMain, nativeTheme, BrowserWindow } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import { assertTrustedSender } from './security';

const themeStore = new Store<{ theme: string }>({
  name: 'theme',
  defaults: { theme: 'system' },
});

// Theme value allowlist
const ALLOWED_THEMES = new Set(['dark', 'light', 'system']);

export function registerThemeHandlers(): void {
  ipcMain.handle('theme:get', async (event) => {
    assertTrustedSender(event);
    return themeStore.get('theme', 'system');
  });

  ipcMain.handle('theme:set', async (event, theme: string) => {
    assertTrustedSender(event);
    // Validate theme against allowlist
    if (!ALLOWED_THEMES.has(theme)) {
      log.warn(`Rejected invalid theme value: ${theme}`);
      throw new Error('Invalid theme value');
    }

    themeStore.set('theme', theme);

    // Update Electron's native theme source
    if (theme === 'dark') {
      nativeTheme.themeSource = 'dark';
    } else if (theme === 'light') {
      nativeTheme.themeSource = 'light';
    } else {
      nativeTheme.themeSource = 'system';
    }
  });

  // Forward system theme changes to all renderer windows
  nativeTheme.on('updated', () => {
    const windows = BrowserWindow.getAllWindows();
    for (const win of windows) {
      win.webContents.send('theme:systemChanged', nativeTheme.shouldUseDarkColors);
    }
  });
}
