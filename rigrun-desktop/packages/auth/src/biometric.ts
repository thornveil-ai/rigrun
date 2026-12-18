// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

export type BiometricType = 'fingerprint' | 'face' | 'iris' | 'none';

/**
 * Abstract biometric authentication provider.
 * Platform-specific implementations handle the actual biometric prompts.
 */
export interface BiometricProvider {
  /** Check if biometric authentication is available on this device. */
  isAvailable(): Promise<boolean>;

  /** Prompt the user for biometric authentication. */
  authenticate(reason: string): Promise<boolean>;

  /** Get the type of biometric sensor available. */
  getBiometricType(): Promise<BiometricType>;
}
