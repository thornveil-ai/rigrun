// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Skeleton tests for electron/main/ipc/security.ts (F-46)
 *
 * Validates the IPC sender trust verification that guards all
 * security-sensitive IPC handlers from rogue webContents.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockWebContents = { id: 1 };
const mockClosedHandlers: (() => void)[] = [];

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
}));

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('IPC sender validation (F-46)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClosedHandlers.length = 0;
  });

  it('should export setTrustedMainWindow and assertTrustedSender', async () => {
    const mod = await import('../ipc/security');
    expect(typeof mod.setTrustedMainWindow).toBe('function');
    expect(typeof mod.assertTrustedSender).toBe('function');
  });

  it('should throw when no trusted window is set', async () => {
    // Re-import to get a fresh module state
    vi.resetModules();
    const { assertTrustedSender } = await import('../ipc/security');

    const fakeEvent = { sender: mockWebContents } as unknown as Electron.IpcMainInvokeEvent;
    expect(() => assertTrustedSender(fakeEvent)).toThrow('Untrusted IPC sender');
  });

  it('should throw when sender does not match trusted window', async () => {
    vi.resetModules();
    const { setTrustedMainWindow, assertTrustedSender } = await import('../ipc/security');

    const trustedWebContents = { id: 1 };
    const untrustedWebContents = { id: 2 };

    const mockWindow = {
      webContents: trustedWebContents,
      on: vi.fn((_event: string, handler: () => void) => {
        mockClosedHandlers.push(handler);
      }),
    } as unknown as Electron.BrowserWindow;

    setTrustedMainWindow(mockWindow);

    const fakeEvent = { sender: untrustedWebContents } as unknown as Electron.IpcMainInvokeEvent;
    expect(() => assertTrustedSender(fakeEvent)).toThrow('Untrusted IPC sender');
  });

  it('should accept sender matching trusted window webContents', async () => {
    vi.resetModules();
    const { setTrustedMainWindow, assertTrustedSender } = await import('../ipc/security');

    const trustedWebContents = { id: 1 };
    const mockWindow = {
      webContents: trustedWebContents,
      on: vi.fn(),
    } as unknown as Electron.BrowserWindow;

    setTrustedMainWindow(mockWindow);

    const fakeEvent = { sender: trustedWebContents } as unknown as Electron.IpcMainInvokeEvent;
    expect(() => assertTrustedSender(fakeEvent)).not.toThrow();
  });

  // TODO(T-43): Test that closing the window clears the trusted reference
  // TODO(T-43): Test that assertTrustedSender rejects after window is closed
});
