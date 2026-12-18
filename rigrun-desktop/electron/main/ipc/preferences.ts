// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * STOR-F85: IPC handlers for secure preference storage.
 *
 * Sensitive preferences (API keys, tokens, classification settings)
 * are encrypted at rest using Electron's safeStorage API, backed by
 * the OS keychain (Keychain on macOS, DPAPI on Windows, libsecret on Linux).
 */

import { ipcMain, safeStorage } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import { assertTrustedSender } from './security';
import { resetBackendBaseUrl, setBackendBaseUrl } from '../constants';
// Type-only, and deliberately from the preload contract file: the shape that
// crosses this bridge must have ONE definition, or the two ends drift and the
// drift is invisible until a renderer branches on a status main never sends.
import type { PreferenceReadOutcome } from '../../preload/api';

/** Electron-store for encrypted preference values. */
const prefStore = new Store<Record<string, string>>({
  name: 'secure-preferences',
});

/**
 * STOR-F85 + F86: Preference key allowlist.
 * Only these keys may be stored in safeStorage.
 * This list is the single source of truth; the former @rigrun/storage copy
 * was an unused duplicate and has been removed.
 */
const ALLOWED_PREF_KEYS = new Set([
  'rigrun.prefs.lastModel',
  'rigrun.prefs.maxTier',
  'rigrun.prefs.classification',
  'onboarding_completed',
  'backend_url',
  'backend_bearer_token',   // Pre-shared bearer for remote operator-owned servers
  'backend_mode',           // 'local' | 'remote' | 'shared' — see onboarding
  'model_preference',
  'openrouter_api_key',
  // FINISH.md P3-162. The onboarding wizard pins the tag it ACTUALLY pulled
  // here (src/app/onboarding.tsx), and backend-process.ts turns it into
  // RIGRUN_DEFAULT_MODEL for the spawned server. It was missing from this list,
  // so every onboarding write threw `Preference key not in allowlist` into a
  // catch that called it non-fatal, the reader found nothing every time, and a
  // fresh install that pulled e.g. gemma3:4b still started the backend on the
  // hardcoded default and 404'd on first chat. Two halves, and the
  // disagreement WAS this list.
  //
  // NOT a duplicate of 'model_preference' or 'rigrun.prefs.lastModel', which
  // are renderer-side UI selections; this one is the only key the main process
  // turns into backend configuration at spawn time.
  'default_model',
  // Package-deal component flags. Default 'true' (checked at onboarding),
  // settable to 'false' to skip spawning that component in Local mode.
  'component_pyros_enabled',
  'component_server_enabled',
  'component_ollama_enabled',
  // Comma-separated SHA-256 pins for the Remote backend TLS cert
  // (mirrors RIGRUN_CERT_PINS env var). Set via scripts/extract-cert-pins.mjs
  // or pasted directly in Settings → Backend → Advanced.
  'cert_pins',
  // Rolling Memory v4 (unlimited context via disk-backed session stitching)
  // is ENABLED BY DEFAULT. Three modes:
  //   'auto'   — derive URL from backend_url by swapping port to 8096 (default)
  //   'custom' — use the explicit rolling_memory_url pref below
  //   'off'    — disable; chat completions hit backend_url directly
  'rolling_memory_mode',
  // Explicit URL for custom mode (e.g., http://remote-host:8096).
  'rolling_memory_url',
  // FINISH.md P0-1200. "The owner of this machine signed out DELIBERATELY" —
  // the one fact that has to outlive the renderer, because the guard against
  // re-running the silent local-owner sign-in was a `useRef` and a reload or a
  // restart signed the user straight back in. Written only by
  // `useAuth.signOut`, cleared only by a deliberate sign-in. It is NOT "no
  // session exists": that is ordinary, and signing itself in is the feature.
  // See apps/desktop/src/lib/local-owner-signout.ts.
  'local_owner_signed_out',
  'updates_auto_check',
]);

/** Maximum preference value length (4KB). */
const MAX_PREF_VALUE_LENGTH = 4 * 1024;

function validatePrefKey(key: string): void {
  if (!ALLOWED_PREF_KEYS.has(key)) {
    throw new Error(`STOR-F85: Preference key not in allowlist: ${key}`);
  }
}

function validatePrefValue(value: string): void {
  if (typeof value !== 'string' || value.length > MAX_PREF_VALUE_LENGTH) {
    throw new Error('STOR-F86: Preference value exceeds maximum allowed length');
  }
}

export function registerPreferenceHandlers(): void {
  // FINISH.md P3-163. `null` means ABSENT and nothing else.
  //
  // This handler used to return null for "never set" AND for "set, but the
  // keychain would not give it back" — the same answer for a preference that
  // does not exist and one whose value we failed to read. Every renderer
  // caller then treated the second as the first: no backend_url configured,
  // no cert pins configured, no model configured. That is the identical
  // conflation `readPreferenceOutcome` was built to end for cert pinning
  // (P0-95), still live on the general path one layer up.
  //
  // A decrypt failure now REJECTS. It is not a fallback and must not become
  // one: an unreadable preference is a real fault with a real cause (locked
  // keychain, a profile copied between machines, a read before
  // app.whenReady()), and the caller is entitled to tell it apart from an
  // empty store. Callers that genuinely do not care can catch; callers that
  // must branch on it should use `preferences:getOutcome` below and never
  // write a catch at all.
  ipcMain.handle('preferences:get', async (event, key: string) => {
    assertTrustedSender(event);
    validatePrefKey(key);

    const outcome = readPreferenceOutcome(key);
    if (outcome.status === 'absent') return null;
    if (outcome.status === 'ok') return outcome.value;

    // Same class as ELEC-MED04: a decrypt failure's raw error carries OS
    // keychain detail into a log file that is not treated as sensitive.
    // `reason` is already the sanitised message, not the raw error object.
    log.error('Failed to read preference:', outcome.reason);
    throw new Error(`Preference "${key}" is set but could not be read: ${outcome.reason}`);
  });

  // The structured read, on the bridge. `readPreferenceOutcome` was
  // main-process-only, so the renderer could not distinguish absent from
  // unreadable at all — 31G had to reach for the WRITE path to find out
  // whether the store was usable. Three states, no exception, no null.
  ipcMain.handle('preferences:getOutcome', async (event, key: string) => {
    assertTrustedSender(event);
    // Deliberately NOT validatePrefKey(): an out-of-allowlist key is one of
    // the three answers this function exists to report (P3-162 was invisible
    // precisely because the allowlist rejection was a throw). readPreferenceOutcome
    // returns { status: 'error' } for it.
    return readPreferenceOutcome(key);
  });

  ipcMain.handle(
    'preferences:set',
    async (event, key: string, value: string) => {
      assertTrustedSender(event);
      validatePrefKey(key);
      validatePrefValue(value);

      if (!safeStorage.isEncryptionAvailable()) {
        log.error('safeStorage encryption not available for preferences');
        throw new Error('Secure storage not available');
      }

      const encrypted = safeStorage.encryptString(value);
      prefStore.set(key, encrypted.toString('base64'));
      log.info('Secure preference stored');

      // -----------------------------------------------------------------
      // FINISH.md P0-365 -- THE MAIN PROCESS HAD TO BE RESTARTED TO FOLLOW A
      // NEW BACKEND, AND NOTHING SAID SO.
      // -----------------------------------------------------------------
      //
      // `getBackendBaseUrl()` is module state resolved at startup, and the
      // only writer was index.ts naming the port the LOCAL backend got. So a
      // user who finished onboarding against a remote server had every
      // main-process probe -- `backend:health` above all -- still pointed at
      // `http://localhost:8787`, which does not answer on a machine that runs
      // no local backend. The Ready step then said *"Could not reach the
      // backend"* about a server that was answering perfectly.
      //
      // The row records that as *"until a reload the user cannot perform"*,
      // and the measurement says that is UNDERSTATED: a renderer reload does
      // not touch main-process module state, so only an application restart
      // would have cleared it. The CSP rebuild below is a different repair for
      // a different half and does not reach this one.
      //
      // `setBackendBaseUrl` was exported and had exactly one caller. Same
      // shape as the rest of this wave: the setter existed, and nothing that
      // needed it called it.
      if (key === 'backend_url') {
        setBackendBaseUrl(value);
        log.info('Main-process backend origin follows the saved backend_url');
      }

      // Broadcast CSP-impacting pref changes so window.ts can rebuild
      // connect-src without a window reload. Keys outside the list
      // are ignored.
      if (
        key === 'backend_url' ||
        key === 'rolling_memory_mode' ||
        key === 'rolling_memory_url'
      ) {
        ipcMain.emit('rigrun:backend-url-changed');
      }

      // P0-95: a pin saved in Settings has to reach the LIVE verify proc.
      // Without this broadcast the field wrote a value that only a full app
      // restart would ever apply.
      if (key === 'cert_pins') {
        ipcMain.emit('rigrun:cert-pins-changed');
      }
    },
  );

  ipcMain.handle('preferences:delete', async (event, key: string) => {
    assertTrustedSender(event);
    validatePrefKey(key);
    prefStore.delete(key);
    log.info('Secure preference deleted');

    if (key === 'backend_url') {
      // Deleting the address means "go back to the local backend", not "keep
      // probing the remote one I just removed". P0-365.
      resetBackendBaseUrl();
      ipcMain.emit('rigrun:backend-url-changed');
    }

    if (key === 'cert_pins') {
      ipcMain.emit('rigrun:cert-pins-changed');
    }
  });

  ipcMain.handle('preferences:isAvailable', async (event) => {
    assertTrustedSender(event);
    return safeStorage.isEncryptionAvailable();
  });
}

/**
 * Distinguishes "this preference was never set" from "this preference IS set
 * but could not be read". `readPreferenceSafe` collapses both to null, which
 * is fine for an optional setting and catastrophic for a security control:
 * certificate pinning cannot tell "the operator configured no pins" from
 * "the operator configured pins and the keychain refused us", and those two
 * states must produce OPPOSITE decisions (permit CA validation vs. fail
 * closed). See cert-pinning.ts / FINISH.md P0-95.
 */
export type { PreferenceReadOutcome };

/**
 * Read a secure preference, reporting WHY a read produced no value.
 *
 * Must be called after `app.whenReady()` — `safeStorage.isEncryptionAvailable()`
 * is only meaningful once the app is ready, and a pre-ready read is exactly
 * the failure this type exists to make loud instead of silent.
 */
export function readPreferenceOutcome(key: string): PreferenceReadOutcome {
  if (!ALLOWED_PREF_KEYS.has(key)) {
    return { status: 'error', reason: `key not in allowlist: ${key}` };
  }

  let encrypted: string | undefined;
  try {
    encrypted = prefStore.get(key);
  } catch (err) {
    return {
      status: 'error',
      reason: `preference store unreadable: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
  if (!encrypted) return { status: 'absent' };

  try {
    if (!safeStorage.isEncryptionAvailable()) {
      return {
        status: 'error',
        reason:
          'OS secure storage is unavailable, so a stored value cannot be decrypted. ' +
          'If this appears during startup, the read happened before app.whenReady().',
      };
    }
  } catch (err) {
    return {
      status: 'error',
      reason: `safeStorage.isEncryptionAvailable() threw: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }

  try {
    const buffer = Buffer.from(encrypted, 'base64');
    return { status: 'ok', value: safeStorage.decryptString(buffer) };
  } catch (err) {
    return {
      status: 'error',
      reason: `decryption failed: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
}

/**
 * Read a secure preference directly from the main process (no IPC hop).
 * Used by bootstrap code that must decide backend mode BEFORE any
 * renderer is alive to call the IPC handler. Returns null on any error
 * (missing key, encryption unavailable, decryption failure).
 *
 * Any caller making a security decision MUST use `readPreferenceOutcome`
 * instead — null here is ambiguous by construction.
 */
export function readPreferenceSafe(key: string): string | null {
  const outcome = readPreferenceOutcome(key);
  return outcome.status === 'ok' ? outcome.value : null;
}

/**
 * Write a secure preference directly from the main process. Used by the
 * env-var bootstrap below, and by index.ts to keep backend_url in step when
 * the backend has to start on a port other than the default (P5-24).
 * Silently no-ops if encryption is unavailable.
 */
export function writePreferenceSafe(key: string, value: string): void {
  try {
    if (!ALLOWED_PREF_KEYS.has(key)) return;
    if (!safeStorage.isEncryptionAvailable()) return;
    const encrypted = safeStorage.encryptString(value);
    prefStore.set(key, encrypted.toString('base64'));
  } catch (err) {
    log.warn('bootstrapPreferencesFromEnv: failed to write', key, err);
  }
}

/**
 * Demo + enterprise-bootstrap helper. If a preference is unset and an
 * environment variable is present at app-launch time, encrypt the env
 * value into the secure preference store. Lets operators ship a pre-
 * configured app via `set RIGRUN_SERVER_URL=... && npm start` without
 * having to click through onboarding.
 *
 * Must be called AFTER app.whenReady() (safeStorage requires it).
 * Only writes when pref is currently empty — never overrides user config.
 */
export function bootstrapPreferencesFromEnv(): void {
  const pairs: Array<[string, string | undefined, string]> = [
    // RIGRUN_SERVER_URL, not RIGRUN_BACKEND_URL. The latter is the Go server's
    // own name for where IT finds its inference engine, so seeding the stored
    // backend_url from it wrote Ollama's address into the preference the
    // desktop uses to reach the server — persistently, into the encrypted
    // store, where it outlives the shell that set it. FINISH.md P5-26(1).
    ['backend_url', process.env.RIGRUN_SERVER_URL, 'server URL'],
    ['backend_bearer_token', process.env.RIGRUN_BACKEND_BEARER_TOKEN, 'bearer token'],
    ['backend_mode', process.env.RIGRUN_BACKEND_MODE, 'backend mode'],
    ['cert_pins', process.env.RIGRUN_CERT_PINS, 'cert pins'],
    ['rolling_memory_mode', process.env.RIGRUN_ROLLING_MEMORY_MODE, 'rolling memory mode'],
    ['rolling_memory_url', process.env.RIGRUN_ROLLING_MEMORY_URL, 'rolling memory url'],
  ];
  const overwrite = process.env.RIGRUN_BOOTSTRAP_OVERWRITE === '1';
  let wroteAny = false;
  for (const [key, envVal, label] of pairs) {
    if (!envVal) continue;
    const existing = readPreferenceSafe(key);
    if (existing && !overwrite) continue;
    writePreferenceSafe(key, envVal);
    log.info(`bootstrapPreferencesFromEnv: ${existing ? 'overwrote' : 'seeded'} ${label} from env`);
    wroteAny = true;
  }
  // If we seeded a backend_url and onboarding wasn't completed, mark it so
  // the app skips the onboarding wizard and goes straight to chat.
  if (wroteAny) {
    const onboarded = readPreferenceSafe('onboarding_completed');
    if (!onboarded) {
      writePreferenceSafe('onboarding_completed', 'true');
      log.info('bootstrapPreferencesFromEnv: marked onboarding complete');
    }
  }
}
