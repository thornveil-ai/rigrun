// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The renderer's ONE writer for stored preferences, and the place that decides
 * what may and may not degrade to cleartext.
 *
 * FINISH.md P0-129 (the defect) and P3-206 (the shape of it).
 *
 * THE DEFECT
 * ----------
 * `prefSet` existed twice -- `src/app/onboarding.tsx` and
 * `apps/desktop/src/features/sidebar/settings-backend-tab.tsx` -- and both
 * copies ended the same way: a try/catch around
 * `window.rigrun.preferences.set`, an EMPTY catch, and then an unconditional
 * `localStorage.setItem('rigrun_' + key, value)` underneath it.
 *
 * The catch is untyped and empty, so it swallows every reason the encrypted
 * store can refuse a value: the IPC hop failing, `safeStorage.isEncryptionAvailable()`
 * returning false, the value exceeding STOR-F86's 4 KB ceiling, and an
 * `ALLOWED_PREF_KEYS` rejection. `backend_bearer_token` and
 * `openrouter_api_key` both go through it. So a user whose keychain was
 * unavailable had their bearer token and their OpenRouter key written to a
 * plaintext file any process running as them can read -- with no error shown
 * and no way to find out.
 *
 * 31G fixed the SUCCESS path (P3-35: no cleartext mirror alongside a sealed
 * value, and an older build's mirror is removed). The FAILURE path was never
 * touched, and its comment framed the downgrade as graceful.
 *
 * THE RULE
 * --------
 * A non-secret may degrade. A secret must refuse and say so.
 *
 * That is the whole distinction, and it is the write-path twin of what 34D put
 * on the read path: `preferences:getOutcome` exists because "absent" and
 * "present but unreadable" are different facts that must produce different
 * decisions. "Sealed" and "written in the clear" are different facts too, and
 * a caller that cannot tell them apart cannot tell the user.
 *
 * WHY BROWSER MODE IS NOT THE SAME CASE
 * -------------------------------------
 * When `window.rigrun` is absent there is no encrypted store to fail -- the
 * platform has none. localStorage is not a fallback there, it is the store,
 * and `apps/desktop/src/lib/api.ts` reads `rigrun_backend_bearer_token` out of
 * it BY DESIGN on that path (see `loadBearerTokenOnce`). Refusing there would
 * not protect a credential; it would make the mode unusable while the
 * credential still had nowhere better to go. So that branch is explicit and
 * named -- `no-secure-store` -- rather than something a value falls into out of
 * a catch. The difference between "this platform has no keychain" and "this
 * platform has one and it just refused your credential" is exactly the
 * difference P0-129 is about.
 *
 * WHY ONE MODULE
 * --------------
 * P3-206: `isRetryableStatus` was written twice and the two copies disagreed
 * about 501, which is how a hardening change lands in one and silently misses
 * the other. `prefSet` was the same shape with a worse blast radius -- it
 * decides whether a credential is encrypted. One behaviour, one implementation.
 */

/** Electron's preload bridge is present. */
export function isElectronAvailable(): boolean {
  return typeof window !== 'undefined' && 'rigrun' in window;
}

/**
 * The preference keys that are CREDENTIALS.
 *
 * Deliberately a small hand-written list rather than a heuristic on the key
 * name: a regex for /key|token|secret/ would silently reclassify a preference
 * the day someone renames it, and the classification is what decides whether a
 * value is allowed to touch a plaintext file.
 *
 * Both entries are on `ALLOWED_PREF_KEYS` in electron/main/ipc/preferences.ts,
 * and `preference-secret-classification.test.ts` asserts that they are. A
 * secret MISSING from that list would be rejected by the main handler on every
 * write and now refuses loudly instead of leaking quietly -- which is the
 * P3-162 failure made visible rather than repeated.
 */
export const SECRET_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'backend_bearer_token',
  'openrouter_api_key',
]);

export function isSecretPreference(key: string): boolean {
  return SECRET_PREFERENCE_KEYS.has(key);
}

/**
 * Where a written preference actually ended up.
 *
 * `plaintext` is a DEGRADE that happened despite a secure store existing;
 * `no-secure-store` is a platform that never had one. Callers that only want
 * "did this get protected" can test for `'secure'`, and the two other answers
 * stay distinguishable for anyone who needs to say which one happened.
 */
export type PreferenceWriteOutcome = 'secure' | 'plaintext' | 'no-secure-store';

/**
 * Thrown when a CREDENTIAL could not be sealed.
 *
 * Carries the key and the underlying reason so the caller can name both. It is
 * an error and not a return value on purpose: a `PreferenceWriteOutcome` of
 * 'refused' would be ignorable by exactly the same `await prefSet(...)` call
 * shape that produced P0-129, and a value nobody checks is how this defect
 * survived two rounds of review.
 */
export class SecretStorageUnavailableError extends Error {
  readonly key: string;
  readonly reason: string;

  constructor(key: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Secure storage refused the credential "${key}": ${reason}`);
    this.name = 'SecretStorageUnavailableError';
    this.key = key;
    this.reason = reason;
  }
}

/**
 * What a user can DO about a refused credential.
 *
 * A constant here rather than a literal in the settings tab: that file is not
 * on i18n-gate's I18N_CONVERTED list, so a new hardcoded sentence in its JSX
 * grows its baseline entry, and the gate is right to say so. The wizard's copy
 * of this sentence goes through `t('configure.secretStore.remedy')` because
 * onboarding.tsx IS converted. When Settings > Backend is converted this
 * constant is deleted and its call site moves to t() with the rest of the file.
 */
export const SECRET_STORAGE_REFUSAL_REMEDY =
  'Unlock your login keychain (or sign in to the desktop session normally) and save again. ' +
  'RigRun will not fall back to unencrypted storage for a credential.';

function localStorageAvailable(): boolean {
  return typeof localStorage !== 'undefined';
}

/**
 * Read a preference: encrypted store first, then the plaintext store.
 *
 * Unchanged in behaviour from the two copies this replaces. The read path's
 * absent-vs-unreadable distinction is `preferences:getOutcome` (34D) and is not
 * this function's job; callers that must branch on it should use that instead
 * of writing a catch here.
 */
export async function readPreference(key: string): Promise<string | null> {
  if (isElectronAvailable()) {
    try {
      const value = await window.rigrun!.preferences.get(key);
      if (value != null) return value;
    } catch {
      // IPC failed, or the value is set-but-unreadable. Both fall through to
      // the plaintext store, which is where a pre-Electron profile's value is.
    }
  }
  if (localStorageAvailable()) {
    return localStorage.getItem(`rigrun_${key}`);
  }
  return null;
}

/**
 * Persist a preference into EXACTLY ONE store.
 *
 * @throws {SecretStorageUnavailableError} when `key` is a credential and the
 *   encrypted store would not take it. Nothing is written in that case -- not
 *   to localStorage, not anywhere.
 */
export async function writePreference(
  key: string,
  value: string,
): Promise<PreferenceWriteOutcome> {
  if (isElectronAvailable()) {
    try {
      await window.rigrun!.preferences.set(key, value);
      // Sealed. Do not mirror -- and remove the mirror an older build wrote,
      // so upgrading heals a profile that already leaked (P3-35).
      if (localStorageAvailable()) {
        localStorage.removeItem(`rigrun_${key}`);
      }
      return 'secure';
    } catch (err) {
      if (isSecretPreference(key)) {
        // THE P0-129 LINE. A secure store exists and refused a credential.
        // Writing it in the clear here is a reduction in protection the user
        // never agreed to and would never learn about, so it does not happen
        // and the caller is told.
        //
        // The mirror is NOT cleared on this path: if an earlier build left a
        // cleartext copy, deleting it here would destroy the only remaining
        // copy of a credential we have just declined to store. Clearing it is
        // logout's job (see lib/store-registry.ts), which does it knowingly.
        throw new SecretStorageUnavailableError(key, err);
      }
      // Not a credential. Losing a non-secret preference silently is worse
      // than holding it in a plaintext file, so it degrades -- and says which
      // happened via the return value.
    }
    if (localStorageAvailable()) {
      localStorage.setItem(`rigrun_${key}`, value);
    }
    return 'plaintext';
  }

  // No preload bridge: nothing on this platform can encrypt. Not a fallback.
  if (localStorageAvailable()) {
    localStorage.setItem(`rigrun_${key}`, value);
  }
  return 'no-secure-store';
}

/**
 * Remove a preference from BOTH stores.
 *
 * FINISH.md P0-106 / P3-144: absence has to be reachable, and writing '' would
 * not do it -- the key would still exist and every consumer tests for presence.
 */
export async function deletePreference(key: string): Promise<void> {
  if (isElectronAvailable()) {
    try {
      await window.rigrun!.preferences.delete(key);
    } catch {
      // IPC failed -- the plaintext store below is still cleared, which is the
      // half that matters for a value that may have degraded there.
    }
  }
  if (localStorageAvailable()) {
    localStorage.removeItem(`rigrun_${key}`);
  }
}
