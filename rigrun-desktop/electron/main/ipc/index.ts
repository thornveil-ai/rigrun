// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { registerAuthHandlers } from './auth';
import { registerBackendHandlers } from './backend';
import { registerFileHandlers } from './file';
import { registerOAuthHandlers } from './oauth';
import { registerUpdateHandlers } from './updates';
import { registerThemeHandlers } from './theme';
import { registerPreferenceHandlers } from './preferences';
import { registerStorageEncryptionHandlers } from './storage-encryption';
import { registerSetupHandlers } from './setup';
import { registerReadinessHandlers } from './readiness';

export function registerIpcHandlers(): void {
  registerAuthHandlers();
  registerBackendHandlers();
  registerFileHandlers();                 // PDF save-to-disk via native dialog
  registerOAuthHandlers();       // P0-206: complete, deliberately unreachable in v1 (see ipc/oauth.ts)

  // -------------------------------------------------------------------------
  // `registerWindowHandlers()` WAS HERE, AND THE WHOLE MODULE IS DELETED —
  // FINISH.md P0-208. Six working IPC channels went with it: `window:minimize`,
  // `window:maximize`, `window:unmaximize`, `window:close`, `window:isMaximized`
  // and `window:setTitle`, plus the preload `window` block and its type.
  //
  // 41E PROVED all six worked in the packaged app. They were still deleted,
  // because working is not the same as wanted, and the evidence says nothing
  // wants them:
  //
  //   1. ZERO RENDERER CALLERS, MEASURED. No source in apps/desktop/src,
  //      packages/ or src/ names `rigrun.window` in any form. The renderer
  //      names eleven bridge namespaces — auth, backend, biometric,
  //      credentials, file, menu, preferences, setup, storageEncryption, theme,
  //      updates — and `window` is not one of them.
  //   2. THERE IS NO TITLE BAR FOR THEM TO SERVE. No titlebar component exists
  //      in any source tree, and `-webkit-app-region` — the CSS a custom title
  //      bar cannot be built without — appears nowhere in the repository.
  //   3. THE WINDOW IS OS-FRAMED. electron/main/window.ts's createMainWindow
  //      passes no `frame`, no `titleBarStyle`, no `titleBarOverlay` and no
  //      `trafficLightPosition`, so the platform draws the frame and its own
  //      minimize/maximize/close. The app has never needed to draw them.
  //   4. THE ONE PLANNING DOCUMENT THAT MENTIONS A TITLE BAR DOES NOT WANT
  //      THESE. The stage-03 desktop-scaffolding plan -- an INTERNAL document,
  //      not published in this repository, so it is named rather than linked --
  //      proposes
  //      `titleBarStyle: 'hiddenInset'` on macOS with "Windows: standard title
  //      bar with native window controls" (acceptance row 19). `hiddenInset`
  //      still has the OS draw the traffic lights; what it needs is a CSS drag
  //      region, not an IPC channel. Those options were never adopted either.
  //   5. EXPOSING THEM COSTS SOMETHING. FINISH.md P3-110: a compromised
  //      renderer could close and retitle the window, for no benefit to any
  //      feature.
  //
  // This is the same call P0-204 made about `window:watchMaximize` one wave
  // earlier, on the same evidence, and it finishes the namespace rather than
  // leaving five siblings in the third state.
  //
  // IF A FRAMELESS WINDOW IS EVER WANTED, this is what must come back, and
  // electron/main/__tests__/p0-208-window-bridge-is-deleted.test.ts will fail
  // the moment createMainWindow grows a frameless option — deliberately, so the
  // decision is retaken rather than rediscovered.
  // -------------------------------------------------------------------------
  registerUpdateHandlers();
  registerThemeHandlers();
  registerPreferenceHandlers();           // STOR-F85: Secure preference storage
  registerStorageEncryptionHandlers();    // STOR-F80: IndexedDB encryption key
  registerSetupHandlers();               // First-run setup wizard IPC
  registerReadinessHandlers();           // P0-161: backend startup phase, pushed to the window
}
