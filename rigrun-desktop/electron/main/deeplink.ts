// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { app, BrowserWindow } from 'electron';
import log from 'electron-log';
import { APP_PROTOCOL } from './constants';
import { validateState } from './oauth-pkce';

// F-49: Allowlist of valid deep link routes (also used by tray/menu internal navigation)
const ALLOWED_ROUTES = new Set([
  '/',
  '/chat',
  '/chat/new',
  '/chat/export',
  // FINISH.md P3-109. '/chat/find' was here. The route was allowed, sent to
  // the renderer, and had no destination in either source root -- there is
  // no find-in-chat feature. Its menu item and its Ctrl+F accelerator are
  // removed in menu.ts; allowing the route as well would leave a public
  // rigrun:// URL that resolves to nothing. Restore both together.
  '/settings',
  '/models',
  // '/history' was here and is gone for the same reason as '/chat/find':
  // no screen in either source root renders a conversation history page,
  // so the route resolved to nothing. Found by the P3-109 gate rather than
  // by reading -- the menu never sent it, so only the rigrun:// side had it.
  '/profile',
  '/about',
  '/auth/callback',
]);

export function registerDeepLinkProtocol(): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(APP_PROTOCOL, process.execPath, [
        '--',
        process.argv[1],
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient(APP_PROTOCOL);
  }
}

export function handleDeepLink(
  mainWindow: BrowserWindow | null,
  url: string,
): void {
  // F-50: Redact query parameters from log message
  log.info('Deep link received');

  if (!mainWindow) {
    log.warn('No main window to handle deep link');
    return;
  }

  if (!url.startsWith(`${APP_PROTOCOL}://`)) {
    log.warn('Invalid deep link scheme');
    return;
  }

  // F-48: Parse the deep link URL into structured components
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    log.warn('Malformed deep link URL');
    return;
  }

  // F-49: Validate the path against allowlist of known routes
  const pathname = parsed.pathname || '/';
  if (!ALLOWED_ROUTES.has(pathname)) {
    log.warn(`Blocked deep link to unknown route: ${pathname}`);
    return;
  }

  // Sanitize query parameters - only forward safe string values
  const sanitizedParams: Record<string, string> = {};
  for (const [key, value] of parsed.searchParams.entries()) {
    // Only allow alphanumeric keys and reasonable value lengths
    if (/^[a-zA-Z0-9_-]+$/.test(key) && value.length <= 1024) {
      sanitizedParams[key] = value;
    }
  }

  // AUTH-M05: Validate OAuth state parameter on auth callback deep links
  // before forwarding ANY data to the renderer process.
  if (pathname === '/auth/callback') {
    const receivedState = sanitizedParams['state'];
    if (!receivedState) {
      log.warn('OAuth callback missing state parameter — rejecting');
      mainWindow.webContents.send('deeplink:navigate', {
        path: '/auth/callback',
        params: { error: 'missing_state', error_description: 'OAuth callback missing state parameter' },
      });
      return;
    }

    if (!validateState(receivedState)) {
      log.warn('OAuth callback state validation failed — possible CSRF attack');
      mainWindow.webContents.send('deeplink:navigate', {
        path: '/auth/callback',
        params: { error: 'invalid_state', error_description: 'OAuth state mismatch — request may have been tampered with' },
      });
      return;
    }

    // State is valid — strip it from the params forwarded to the renderer
    // (the renderer does not need the state; it was validated here)
    delete sanitizedParams['state'];
    log.info('OAuth callback state validated successfully');
  }

  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();

  // F-48: Send structured data to renderer instead of raw URL
  mainWindow.webContents.send('deeplink:navigate', {
    path: pathname,
    params: sanitizedParams,
  });
}
