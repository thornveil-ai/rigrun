// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// The backend's startup state, delivered to the window.
//
// FINISH.md P0-161 / P0-165. Two directions, and both are needed:
//
//	invoke  'backend:readiness'          — what is it doing right now
//	push    'backend:readiness-changed'  — tell me when that changes
//
// The push half is the one that matters. The renderer used to discover the
// backend by POLLING it itself (page.tsx's auth probe: five attempts a second
// apart, then twenty-four five seconds apart, then it stopped asking forever),
// and a server that took longer than that budget left the user on a sign-in form
// with no recovery short of reloading the window. A window that is TOLD when the
// server becomes ready cannot have that bug: there is no budget to exceed.
//
// Sent only to the trusted main window, never broadcast. A renderer that is not
// the app has no business being told about this process's subprocesses.
// ---------------------------------------------------------------------------

import { BrowserWindow, ipcMain } from 'electron';
import log from 'electron-log';
import { assertTrustedSender } from './security';
import {
  getBackendReadiness,
  onBackendReadiness,
  type BackendReadiness,
} from '../backend-readiness';

/** The window that receives pushes. Set by index.ts once it exists. */
let target: BrowserWindow | null = null;
let unsubscribe: (() => void) | null = null;

export const READINESS_CHANNEL = 'backend:readiness-changed';

function send(readiness: BackendReadiness): void {
  const win = target;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(READINESS_CHANNEL, readiness);
  } catch (err) {
    log.warn('could not deliver backend readiness to the window:', err);
  }
}

/**
 * Point the pushes at a window, and start pushing.
 *
 * DELIVERS THE CURRENT STATE IMMEDIATELY, via onBackendReadiness's first-call
 * contract. The window is created before the backend is ready, so it will
 * normally arrive during 'starting'; but a window created after the server was
 * already up would otherwise wait for a transition that is never coming, which
 * is the same class of bug as a subscriber that misses the only event.
 */
export function setReadinessTarget(win: BrowserWindow | null): void {
  target = win;
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  if (!win) return;

  unsubscribe = onBackendReadiness(send);

  // webContents buffers nothing: a send before the renderer has run its
  // preload script goes nowhere. Re-send on every load so a reload, a
  // navigation, or a renderer crash-and-restore all get the current state.
  win.webContents.on('did-finish-load', () => {
    const now = getBackendReadiness();
    if (now) send(now);
  });
}

export function registerReadinessHandlers(): void {
  ipcMain.handle('backend:readiness', async (event) => {
    assertTrustedSender(event);
    // null is a real answer: "no watch has reported yet". Manufacturing
    // 'unreachable' here would tell the renderer the server is absent when what
    // is true is that nobody has looked.
    return getBackendReadiness();
  });
}

/** Test-only: module state outlives a vitest `cleanup()`. */
export function __resetReadinessTargetForTests(): void {
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  target = null;
}
