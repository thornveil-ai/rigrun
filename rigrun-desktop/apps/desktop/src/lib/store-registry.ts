// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Store reset registry — decoupled from individual stores to avoid circular
 * imports.
 *
 * STORES-F-V2-01 (CVSS 9.2): Every Zustand store MUST register its reset()
 * action here.  `resetAllStores()` guarantees that:
 *
 *   1. All in-memory data is cleared (conversations, messages, branches, etc.)
 *   2. All blob URLs are revoked via URL.revokeObjectURL()
 *   3. All encrypted and plain localStorage entries are purged
 *   4. The SecureStorage singleton is destroyed
 *
 * This function is called from:
 *   - Explicit logout (auth store)
 *   - 401 response handler (force logout)
 *   - Session expiry handler
 */

import { SecureStorage, destroySecureStorage } from '@/lib/secure-storage';

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

type ResetFn = () => void;
const storeResetRegistry: Map<string, ResetFn> = new Map();

/**
 * Register a store's reset function.  Called by each store module at
 * import time.
 */
export function registerStoreReset(name: string, resetFn: ResetFn): void {
  storeResetRegistry.set(name, resetFn);
}

// ---------------------------------------------------------------------------
// Debug / E2E store registry
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const storeRefRegistry: Map<string, any> = new Map();

/**
 * Register a Zustand store reference for E2E testing.  Called by each store
 * module at import time (dev/test only).  Exposes the store on
 * `window.__ZUSTAND_STORES__` so Playwright tests can inject state.
 *
 * In production builds, the tree-shaker removes the window assignment because
 * `process.env.NODE_ENV !== 'development'`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerStoreRef(name: string, store: any): void {
  storeRefRegistry.set(name, store);
  if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win = window as any;
    if (!win.__ZUSTAND_STORES__) win.__ZUSTAND_STORES__ = {};
    win.__ZUSTAND_STORES__[name] = store;
  }
}

// ---------------------------------------------------------------------------
// What logout wipes, and the short list of what it deliberately does not.
// ---------------------------------------------------------------------------
//
// FINISH.md P0-98. This purged 'rigrun-' and 'rigrun:'. The app writes THREE
// prefixes: settings-backend-tab.tsx and src/app/onboarding.tsx both write
// localStorage['rigrun_<key>'], and one of those keys is
// 'rigrun_backend_bearer_token'. So the plaintext-mirrored bearer token
// survived explicit logout, 401 force-logout and "Sign out everywhere" -- under
// a doc comment reading "After this call, no CUI data should remain in memory
// or on disk."
//
// The prefix is purged by DEFAULT and the exceptions are enumerated, rather
// than the other way round. That direction is the whole point: a key added
// tomorrow is wiped unless someone writes a line saying why it should not be,
// which is the failure mode that produced this row. lib/__tests__/
// logout-wipes-every-prefix.test.ts reads the source for 'rigrun_' key literals
// and fails on any that is neither purged nor listed here.
const PURGED_PREFIXES = ['rigrun-', 'rigrun:', 'rigrun_'];

/**
 * Keys that survive logout, each because losing it breaks the app for a user
 * who has done nothing wrong. None of these is a credential or user content.
 *
 * A remote-backend install keeps its address and mode: wiping those leaves a
 * sign-in form pointing at nothing, and a 401 force-logout would strand the
 * user on every token expiry. Onboarding completion is the same class -- a
 * force-logout must not replay first-run setup.
 */
const LOGOUT_RETAINED_KEYS = [
  'rigrun_backend_mode',
  'rigrun_backend_url',
  'rigrun_rolling_memory_mode',
  'rigrun_rolling_memory_url',
  'rigrun_onboarding_completed',
  'rigrun_component_server_enabled',
  'rigrun_component_pyros_enabled',
  'rigrun_component_ollama_enabled',
  'rigrun_cert_pins',
];

/**
 * Reset ALL registered Zustand stores and wipe all persistent storage.
 *
 * This is the single entry point for security-critical state cleanup.
 * After this call, no CUI data should remain in memory or on disk.
 *
 * Note on encrypted storage, so it is not rediscovered as a bug (P3-176): the
 * per-install PBKDF2 salt at 'rigrun:secure:kdf-salt' is wiped here along with
 * every 'rigrun:secure:' ciphertext it is paired with. That is deliberate.
 * Logout is a WIPE, not a session boundary -- the contract two lines above says
 * so -- and a salt kept past the data it protected would be a stable per-install
 * value surviving a wipe while protecting nothing. Moving it outside the purged
 * prefixes would also manufacture exactly the defect P0-98 above is about: a key
 * the wipe does not reach. The consequence to know is that encrypted storage has
 * no continuity across a logout; it starts again, from a new salt, on the next
 * login.
 */
export function resetAllStores(): void {
  // 1. Call reset() on every registered store
  for (const [, resetFn] of storeResetRegistry) {
    try {
      resetFn();
    } catch {
      // Never let one store's failure prevent others from resetting
    }
  }

  // FIX: SSR guard -- storage APIs are unavailable during server-side rendering.
  // Store reset functions above are safe (they only call set()), but the
  // SecureStorage/localStorage/sessionStorage calls below require a browser.
  if (typeof window === 'undefined') return;

  // 2. Destroy the SecureStorage encryption key
  destroySecureStorage();

  // 3. Purge every rigrun-prefixed localStorage entry, all three prefixes,
  //    then put back the handful that are device configuration rather than
  //    user data. Restoring after the purge rather than filtering during it
  //    keeps the exception list in one readable place.
  const retained: [string, string][] = [];
  for (const key of LOGOUT_RETAINED_KEYS) {
    try {
      const value = localStorage.getItem(key);
      if (value !== null) retained.push([key, value]);
    } catch {
      // Restricted context -- nothing to restore.
    }
  }
  for (const prefix of PURGED_PREFIXES) SecureStorage.purgeAll(prefix);
  for (const [key, value] of retained) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Storage refused it. Losing a config key is the safe direction here.
    }
  }

  // 4. Clear sessionStorage entirely
  try {
    sessionStorage.clear();
  } catch {
    // Restricted context — ignore
  }
}
