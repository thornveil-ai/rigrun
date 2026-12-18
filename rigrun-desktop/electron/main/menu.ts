// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Menu, BrowserWindow, app, shell } from 'electron';

export function createAppMenu(mainWindow: BrowserWindow): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'New Chat',
          accelerator: 'Ctrl+N',
          click: () => {
            mainWindow.webContents.send('deeplink:navigate', { path: '/chat/new', params: {} });
          },
        },
        { type: 'separator' },
        {
          label: 'Export Chat...',
          accelerator: 'Ctrl+Shift+E',
          click: () => {
            mainWindow.webContents.send('deeplink:navigate', { path: '/chat/export', params: {} });
          },
        },
        { type: 'separator' },
        {
          label: 'Settings',
          accelerator: 'Ctrl+,',
          click: () => {
            mainWindow.webContents.send('deeplink:navigate', { path: '/settings', params: {} });
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        // FINISH.md P3-109. 'Find in Chat' (Ctrl+F) was HERE and is gone.
        //
        // It sent `deeplink:navigate { path: '/chat/find' }`, which nothing
        // listened for -- and unlike the other eight dead triggers, this one
        // has no destination to be wired to: the product has no find-in-chat
        // feature, in either source root. Wiring it would mean inventing the
        // feature; leaving it meant an application accelerator that BEATS the
        // renderer swallowing Ctrl+F for a control that does nothing.
        //
        // Removing the item is what frees the key. Put it back when there is
        // something for it to open, and wire it in
        // apps/desktop/src/components/menu-navigation.tsx, whose NO_OP_ROUTES
        // / SETTINGS_ROUTES tables are what make an unrouted path visible.
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Sidebar',
          accelerator: 'Ctrl+B',
          click: () => {
            mainWindow.webContents.send('menu:toggleSidebar');
          },
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        ...(app.isPackaged
          ? []
          : [
              { role: 'toggleDevTools' as const },
              { role: 'reload' as const },
              { role: 'forceReload' as const },
            ]),
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Documentation',
          click: () => {
            mainWindow.webContents.send('deeplink:navigate', { path: '/about', params: {} });
          },
        },
        {
          label: 'Release Notes',
          click: () => {
            // FINISH.md P3-111. This read `thornveil/rigrun`. The organisation is
            // `thornveil-ai` -- `git remote -v` is `https://github.com/thornveil-ai/rigrun.git`
            // and every link in README.md uses that spelling -- so Help > Release
            // Notes opened a GitHub 404 for anyone who clicked it.
            shell.openExternal('https://github.com/thornveil-ai/rigrun/releases');
          },
        },
        { type: 'separator' },
        {
          label: 'Check for Updates...',
          click: () => {
            mainWindow.webContents.send('updates:check-from-menu');
          },
        },
        { type: 'separator' },
        {
          label: 'About RigRun',
          click: () => {
            mainWindow.webContents.send('deeplink:navigate', { path: '/about', params: {} });
          },
        },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
