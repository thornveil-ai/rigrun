// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Types
export type {
  AuthState,
  AuthEvent,
  AuthSession,
  MFAEnrollmentData,
  ActiveSession,
} from './types.js';

// State machine
export { AuthStateMachine } from './auth-state-machine.js';
export type { AuthContext, AuthListener } from './auth-state-machine.js';

// Biometric
export type { BiometricProvider, BiometricType } from './biometric.js';
export { ElectronBiometricProvider } from './biometric-electron.js';

// Token storage — DELETED, FINISH.md P0-1700.
//
// `ElectronTokenStorage` and the `SecureTokenStorage` interface it was the
// only implementation of are gone. The class documented a preload bridge —
// `contextBridge.exposeInMainWorld('electronAPI', { tokenStorage: ... })` —
// that was never built: `grep tokenStorage electron/preload/` and
// `grep 'tokenStorage:store' electron/main/` both returned 0, so
// `getElectronTokenStorageAPI()` could only ever return null, `isAvailable()`
// was permanently false, and every method threw or answered nothing. The class
// also had zero consumers outside this barrel.
//
// Deleted rather than wired, which is the call P0-208 made on the window
// bridge for the same reason: joining it would have meant inventing a second
// credential store to justify a class. The real one is live and unrelated —
// `electron/main/ipc/auth.ts` encrypts through `safeStorage` behind the
// `credentials:*` IPC channels.
//
// THE INSTRUMENT FINDING, which is the reusable half. `@rigrun/auth` is
// imported by live components, so this barrel is reachable, so
// `scripts/orphan-check.mjs`'s reachability walk marked
// `token-storage-electron.ts` reachable and reported nothing. A BARREL
// RE-EXPORT LAUNDERS A DEAD MODULE INTO A LIVE ONE, and that applies to every
// `packages/*/src/index.ts` in this repository. Pinned by
// `packages/auth/src/__tests__/p0-1700-the-token-storage-bridge-is-deleted.test.ts`.

// Password validation
export {
  validatePassword,
  type PasswordValidationResult,
} from './password-validator.js';
