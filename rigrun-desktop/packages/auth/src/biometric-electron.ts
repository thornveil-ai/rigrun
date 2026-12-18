// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Requires Electron IPC bridge in main process.
// The main process must expose these methods via contextBridge:
//
//   contextBridge.exposeInMainWorld('electronAPI', {
//     biometric: {
//       isAvailable: () => ipcRenderer.invoke('biometric:isAvailable'),
//       authenticate: (reason: string) => ipcRenderer.invoke('biometric:authenticate', reason),
//       getBiometricType: () => ipcRenderer.invoke('biometric:getBiometricType'),
//     }
//   });

import type { BiometricProvider, BiometricType } from './biometric.js';

interface ElectronBiometricAPI {
  isAvailable(): Promise<boolean>;
  authenticate(reason: string): Promise<boolean>;
  getBiometricType(): Promise<BiometricType>;
}

interface ElectronWindow {
  electronAPI?: {
    biometric?: ElectronBiometricAPI;
  };
}

function getElectronBiometricAPI(): ElectronBiometricAPI | null {
  const win = globalThis as unknown as ElectronWindow;
  return win.electronAPI?.biometric ?? null;
}

/**
 * Electron biometric provider.
 *
 * On macOS: uses systemPreferences.canPromptTouchID() / promptTouchID().
 * On Windows: uses Windows Hello via native credential prompt.
 *
 * All calls are delegated to the main process via IPC.
 */
export class ElectronBiometricProvider implements BiometricProvider {
  async isAvailable(): Promise<boolean> {
    const api = getElectronBiometricAPI();
    if (!api) {
      return false;
    }
    try {
      return await api.isAvailable();
    } catch {
      return false;
    }
  }

  async authenticate(reason: string): Promise<boolean> {
    const api = getElectronBiometricAPI();
    if (!api) {
      return false;
    }
    try {
      return await api.authenticate(reason);
    } catch {
      return false;
    }
  }

  async getBiometricType(): Promise<BiometricType> {
    const api = getElectronBiometricAPI();
    if (!api) {
      return 'none';
    }
    try {
      return await api.getBiometricType();
    } catch {
      return 'none';
    }
  }
}
