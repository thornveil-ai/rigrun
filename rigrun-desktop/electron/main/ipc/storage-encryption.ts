// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * STOR-F80: IPC handler for providing the IndexedDB encryption key.
 *
 * The encryption key for IndexedDB data-at-rest is generated once and
 * stored encrypted via Electron's safeStorage API (OS keychain-backed).
 * The renderer retrieves this key at startup to initialize the
 * EncryptedStorage layer.
 *
 * FINISH.md P3-110 — THIS MODULE USED TO RE-KEY ITSELF ON A READ FAILURE.
 * -----------------------------------------------------------------------
 * A stored record that would not decrypt was logged and then OVERWRITTEN with
 * a freshly minted key, so every value already sealed under the old one became
 * permanently unreadable — and the only evidence was one `log.error` line on a
 * path the user never sees. The failure modes that reach it are ordinary: a
 * profile copied to another machine, a keychain re-provisioned, a session with
 * no safeStorage backend behind one that had it.
 *
 * `backend-process.ts` refuses exactly this for the AU-9 audit key ("this
 * install has a stored audit HMAC key, but it could not be decrypted"), and
 * this sibling never got the lesson. It has it now: an UNREADABLE record is a
 * refusal, not a reason to mint. Only an ABSENT record mints.
 *
 * The renderer already handles the refusal correctly rather than crashing on
 * it — `bootstrapSecureStorage` catches, returns `{available:false, reason}`,
 * and callers persist nothing (lib/secure-storage.ts). So failing closed here
 * costs a session of encrypted storage and keeps the data; failing open cost
 * the data and kept the session.
 */

import { ipcMain, safeStorage } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import { randomBytes } from 'node:crypto';
import { assertTrustedSender } from './security';

/** Electron-store for the encrypted database encryption key. */
const keyStore = new Store<Record<string, string>>({
  name: 'db-encryption',
});

const KEY_STORE_KEY = 'db_encryption_key';

/**
 * Get or generate the 256-bit AES encryption key.
 * The key is stored encrypted in electron-store via safeStorage.
 * Returns the key as a base64-encoded string (32 bytes = 44 chars base64).
 *
 * Three states, and the middle one is the whole point:
 *
 *   absent      no record at all — mint one, seal it, store it.
 *   present     decrypts — hand it back.
 *   unreadable  a record exists and will not decrypt — THROW. Whatever is
 *               sealed under it stays sealed rather than being orphaned by a
 *               replacement key written over the only copy.
 *
 * Exported for `p3-110-the-key-provider-does-not-re-key-itself.test.ts`, which
 * drives all three states directly; the IPC handler is a one-line wrapper.
 */
export function getOrCreateEncryptionKey(): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('STOR-F80: safeStorage not available for encryption key');
  }

  const existing = keyStore.get(KEY_STORE_KEY);
  if (existing) {
    // NO CATCH. A throw here is the refusal: see the module header. The
    // previous version caught, logged, and fell through to the mint below,
    // which is the one path that destroys data.
    const buffer = Buffer.from(existing, 'base64');
    let decrypted: string;
    try {
      decrypted = safeStorage.decryptString(buffer);
    } catch (err) {
      log.error(
        'STOR-F80: this install has a stored database encryption key, but it could not be ' +
          'decrypted. REFUSING to mint a replacement, because writing one would orphan every ' +
          'value already sealed under it. Encrypted local storage is OFF for this session and ' +
          'the stored record is untouched.',
        err,
      );
      throw new Error(
        'STOR-F80: the stored database encryption key could not be decrypted ' +
          `(${err instanceof Error ? err.message : String(err)}); refusing to re-key`,
      );
    }
    return decrypted;
  }

  // Generate a new 256-bit (32-byte) random key
  const newKey = randomBytes(32);
  const keyBase64 = newKey.toString('base64');

  // Encrypt and store the key
  const encrypted = safeStorage.encryptString(keyBase64);
  keyStore.set(KEY_STORE_KEY, encrypted.toString('base64'));

  // Zero the buffer (best-effort)
  newKey.fill(0);

  log.info('STOR-F80: Generated and stored new database encryption key');
  return keyBase64;
}

export function registerStorageEncryptionHandlers(): void {
  ipcMain.handle('storage-encryption:getKey', async (event) => {
    assertTrustedSender(event);
    return getOrCreateEncryptionKey();
  });

  ipcMain.handle('storage-encryption:isAvailable', async (event) => {
    assertTrustedSender(event);
    return safeStorage.isEncryptionAvailable();
  });
}
