// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Skeleton tests for electron/main/ipc/auth.ts
 *
 * These tests validate the IPC auth handler logic without requiring a running
 * Electron instance. Electron APIs (ipcMain, safeStorage, etc.) are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — Electron modules are not available in a Node/vitest context, so we
// stub them before importing the module under test.
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((val: string) => Buffer.from(`enc:${val}`)),
    decryptString: vi.fn((buf: Buffer) => buf.toString().replace('enc:', '')),
  },
  systemPreferences: {
    promptTouchID: vi.fn(),
  },
}));

vi.mock('electron-store', () => {
  const store = new Map<string, string>();
  class MockStore {
    get(key: string) { return store.get(key); }
    set(key: string, value: string) { store.set(key, value); }
    delete(key: string) { return store.delete(key); }
    has(key: string) { return store.has(key); }
    _store = store;
  }
  return { default: MockStore };
});

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../ipc/security', () => ({
  assertTrustedSender: vi.fn(),
}));

vi.mock('../constants', () => ({
  getBackendBaseUrl: () => 'http://127.0.0.1:8787',
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('auth IPC handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should be importable without throwing', async () => {
    // Importing the module triggers registerAuthHandlers side effects;
    // this test ensures the module can load in a mocked environment.
    const mod = await import('../ipc/auth');
    expect(mod).toBeDefined();
    expect(typeof mod.registerAuthHandlers).toBe('function');
  });

  it('should register expected IPC handlers', async () => {
    const { ipcMain } = await import('electron');
    const { registerAuthHandlers } = await import('../ipc/auth');

    registerAuthHandlers();

    const registeredChannels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
      (call: unknown[]) => call[0],
    );
    expect(registeredChannels).toContain('credentials:store');
    expect(registeredChannels).toContain('credentials:retrieve');
    expect(registeredChannels).toContain('credentials:delete');
    expect(registeredChannels).toContain('credentials:has');
    expect(registeredChannels).toContain('auth:login');
    expect(registeredChannels).toContain('auth:verify-password');
    expect(registeredChannels).toContain('auth:verify-biometric');
    expect(registeredChannels).toContain('auth:refresh');
    expect(registeredChannels).toContain('auth:get-stored-tokens');
  });

  // TODO(T-43): Add tests for credential key allowlist validation
  // TODO(T-43): Add tests for credential value length limits
  // TODO(T-43): Add tests for encrypted storage round-trip
  // TODO(T-43): Add tests for auth:login success/failure flows (requires fetch mock)
  // TODO(T-43): Add tests for auth:verify-biometric platform branching
});
