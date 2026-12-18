// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-110 — "storage-encryption silently re-keys on a decrypt
 * failure, overwriting the stored key so any data under the old one becomes
 * permanently unreadable".
 *
 * THE DEFECT, verbatim from the source it replaced:
 *
 *     } catch (err) {
 *       log.error('STOR-F80: Failed to decrypt existing encryption key, generating new one', err);
 *       // Fall through to generate a new key
 *     }
 *
 * Falling through means `keyStore.set(KEY_STORE_KEY, ...)` runs a few lines
 * later with a brand-new key, over the record that held the old one. The only
 * copy is gone, and everything sealed under it is unreadable forever. The
 * triggering conditions are ordinary rather than exotic: a profile copied to a
 * second machine, a re-provisioned keychain, a session started with no
 * safeStorage backend behind one that had it.
 *
 * WHAT THIS PINS — three states, driven directly rather than through IPC:
 *
 *   absent      mints, seals, and WRITES exactly once.
 *   present     returns the stored key and writes NOTHING.
 *   unreadable  THROWS, and writes NOTHING. This is the case that used to
 *               write; the assertion that matters is `set` was not called.
 *
 * The negative control is the third case's write count. Restoring the catch
 * makes that case return a string and perform a write, so this file goes red
 * on the re-key and stays green on the other two.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock factories are hoisted above the imports, so the state they close
// over has to be hoisted too.
const state = vi.hoisted(() => ({
  encryptionAvailable: true,
  /** What decryptString does with a blob it is handed. */
  decryptThrows: false,
  /** The one record in the store, or undefined for a fresh install. */
  stored: undefined as string | undefined,
  /** Every write the module performs, in order. */
  writes: [] as Array<{ key: string; value: string }>,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => state.encryptionAvailable,
    encryptString: (s: string) => Buffer.from('enc:' + s),
    decryptString: (b: Buffer) => {
      if (state.decryptThrows) throw new Error('keyring rejected the blob');
      const s = b.toString();
      if (!s.startsWith('enc:')) throw new Error('ciphertext from another machine');
      return s.slice('enc:'.length);
    },
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get(key: string): string | undefined {
      return key === 'db_encryption_key' ? state.stored : undefined;
    }
    set(key: string, value: string): void {
      state.writes.push({ key, value });
      if (key === 'db_encryption_key') state.stored = value;
    }
  }
  return { default: MockStore };
});

import { getOrCreateEncryptionKey } from '../ipc/storage-encryption';

/** Seal a key the way the module does, so a "present" record is genuine. */
function sealed(keyBase64: string): string {
  return Buffer.from('enc:' + keyBase64).toString('base64');
}

const EXISTING_KEY = Buffer.alloc(32, 7).toString('base64');

describe('P3-110: the database key provider refuses rather than re-keying', () => {
  beforeEach(() => {
    state.encryptionAvailable = true;
    state.decryptThrows = false;
    state.stored = undefined;
    state.writes = [];
  });

  it('mints and stores a key when no record exists (the control: minting still works)', () => {
    const key = getOrCreateEncryptionKey();

    expect(Buffer.from(key, 'base64')).toHaveLength(32);
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0].key).toBe('db_encryption_key');
    // What was written is the sealed form of what was returned.
    expect(state.writes[0].value).toBe(sealed(key));
  });

  it('returns the stored key and writes nothing when the record decrypts', () => {
    state.stored = sealed(EXISTING_KEY);

    expect(getOrCreateEncryptionKey()).toBe(EXISTING_KEY);
    expect(state.writes).toEqual([]);
  });

  it('THROWS and writes nothing when a stored record will not decrypt', () => {
    state.stored = sealed(EXISTING_KEY);
    state.decryptThrows = true;

    expect(() => getOrCreateEncryptionKey()).toThrow(/refusing to re-key/);
    expect(state.writes).toEqual([]);
  });

  it('leaves the unreadable record byte-identical, so a later session can still open it', () => {
    const before = sealed(EXISTING_KEY);
    state.stored = before;
    state.decryptThrows = true;

    expect(() => getOrCreateEncryptionKey()).toThrow();
    expect(state.stored).toBe(before);

    // The keychain comes back — e.g. the user signs in again, or the profile
    // goes home to the machine that sealed it. The ORIGINAL key is still there.
    state.decryptThrows = false;
    expect(getOrCreateEncryptionKey()).toBe(EXISTING_KEY);
    expect(state.writes).toEqual([]);
  });

  it('still refuses when safeStorage is unavailable, without touching the record', () => {
    state.stored = sealed(EXISTING_KEY);
    state.encryptionAvailable = false;

    expect(() => getOrCreateEncryptionKey()).toThrow(/safeStorage not available/);
    expect(state.writes).toEqual([]);
  });
});
