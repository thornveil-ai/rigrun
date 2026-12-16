// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regression tests for FINISH.md P0-68(1) — "the desktop mints an ephemeral
 * audit key".
 *
 * THE DEFECT
 * ----------
 * backend-process.ts had two branches that handed the Go backend a key living
 * exactly one session, and a third that destroyed a durable one:
 *
 *   1. getOrCreateAuditHmacKey caught a failed prefStore.set(), logged
 *      "using an ephemeral one for this session", and returned the key anyway.
 *   2. A "last-resort guarantee" at the spawn site set
 *      RIGRUN_AUDIT_HMAC_KEY = crypto.randomBytes(32) when the secure store
 *      failed to construct.
 *   3. A record with enc:true read under a session with NO safeStorage backend
 *      matched neither read branch, fell through to generate, and OVERWROTE the
 *      encrypted record — permanently destroying the only copy of the key the
 *      existing chain was signed under. A decrypt failure took the same path.
 *
 * (1) and (2) are the P0-63 mechanism: a rotating key makes every record from
 * every earlier session fail its content signature, and `rigrun audit
 * verify-integrity` then reports the record as "modified or forged without the
 * HMAC key" — the product accusing the user of tampering with their own
 * evidence. (3) is strictly worse: unrecoverable rather than per-session.
 *
 * THE FIX these tests pin: the desktop mints NOTHING. It hands over a key this
 * install already has, or returns null so cmd/serve/audit_key.go provisions its
 * own durable, owner-only key file.
 *
 * Every test below fails if any of the three branches comes back.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Mutable knobs for the electron mock. vi.mock factories are hoisted above the
// imports, so the state they close over has to be hoisted too.
const electronState = vi.hoisted(() => ({
  encryptionAvailable: true,
  decryptThrows: false,
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => 'C:/tmp/rigrun-test-home' },
  safeStorage: {
    isEncryptionAvailable: () => electronState.encryptionAvailable,
    encryptString: (s: string) => Buffer.from('enc:' + s),
    decryptString: (b: Buffer) => {
      if (electronState.decryptThrows) throw new Error('keyring rejected the blob');
      const s = b.toString();
      if (!s.startsWith('enc:')) throw new Error('ciphertext from another machine');
      return s.slice('enc:'.length);
    },
  },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn(async () => ({ response: 0 })) },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get() { return undefined; }
    set() { /* no-op */ }
  }
  return { default: MockStore };
});

vi.mock('child_process', () => {
  const stub = { spawn: vi.fn(), execFileSync: vi.fn() };
  return { ...stub, default: stub };
});

import { auditHmacKeyForBackend } from '../backend-process';

type StoreParam = Parameters<typeof auditHmacKeyForBackend>[0];

/** A secure store that records whether anything wrote to it. */
class FakeStore {
  writes: Array<[string, unknown]> = [];
  /** Simulate a store that rejects writes (disk full, locked profile, …). */
  failWrites = false;
  constructor(private data: Record<string, unknown> = {}) {}
  get(k: string): unknown { return this.data[k]; }
  set(k: string, v: unknown): void {
    if (this.failWrites) throw new Error('secure-preferences write failed');
    this.writes.push([k, v]);
    this.data[k] = v;
  }
}

/** Cast a test double to the parameter type without importing electron-store. */
function asStore(s: unknown): StoreParam {
  return s as StoreParam;
}

/** The record shape the desktop writes for an OS-encrypted key. */
function encryptedRecord(key: string) {
  return { enc: true, val: Buffer.from('enc:' + key).toString('base64') };
}

beforeEach(() => {
  electronState.encryptionAvailable = true;
  electronState.decryptThrows = false;
});

describe('P0-68(1): the desktop never hands over a key that will not survive a restart', () => {
  it('persists the key it mints on a fresh install, and returns the SAME one next launch', () => {
    const store = new FakeStore();

    const first = auditHmacKeyForBackend(asStore(store));

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(store.writes).toHaveLength(1);

    // THE property. The defect's signature was two different 64-hex keys from
    // two calls — which is what makes every record of session one report itself
    // as forged in session two. A second call must read, not mint.
    const second = auditHmacKeyForBackend(asStore(store));
    expect(second).toBe(first);
    expect(store.writes).toHaveLength(1); // still one: nothing re-written
  });

  it('DISCARDS the key when the store throws on write, rather than using it ephemerally', () => {
    const store = new FakeStore();
    store.failWrites = true;

    // The old code logged "using an ephemeral one for this session" and
    // returned this key. Signing with it is the whole defect.
    expect(auditHmacKeyForBackend(asStore(store))).toBeNull();
  });

  it('DISCARDS the key when the store silently drops the write', () => {
    // A store whose set() succeeds and keeps nothing. Indistinguishable from a
    // healthy one unless the write is read back, which is why it is read back.
    const silent = {
      get() { return undefined; },
      set() { /* accepts everything, keeps nothing */ },
    };

    expect(auditHmacKeyForBackend(asStore(silent))).toBeNull();
  });

  it('hands back a plaintext stored key unchanged, so pre-existing chains keep verifying', () => {
    const key = 'a'.repeat(64);
    const store = new FakeStore({ audit_hmac_key: { enc: false, val: key } });

    expect(auditHmacKeyForBackend(asStore(store))).toBe(key);
    expect(store.writes).toEqual([]);
  });

  it('decrypts an OS-encrypted stored key when the keyring is available', () => {
    const key = 'b'.repeat(64);
    const store = new FakeStore({ audit_hmac_key: encryptedRecord(key) });

    expect(auditHmacKeyForBackend(asStore(store))).toBe(key);
    expect(store.writes).toEqual([]);
  });
});

describe('P0-68(1): an unreadable stored key is never overwritten', () => {
  it('does NOT clobber an encrypted record when the session has no safeStorage backend', () => {
    const record = encryptedRecord('c'.repeat(64));
    const store = new FakeStore({ audit_hmac_key: record });
    electronState.encryptionAvailable = false; // e.g. Linux with no secret-service

    expect(auditHmacKeyForBackend(asStore(store))).toBeNull();

    // THE regression that mattered most: the old code fell through to generate
    // and wrote a fresh key over this record, destroying the only copy of the
    // key the existing audit chain was signed under.
    expect(store.writes).toEqual([]);
    expect(store.get('audit_hmac_key')).toBe(record);
  });

  it('does NOT clobber an encrypted record when decryption fails', () => {
    const record = encryptedRecord('d'.repeat(64));
    const store = new FakeStore({ audit_hmac_key: record });
    electronState.decryptThrows = true;

    expect(auditHmacKeyForBackend(asStore(store))).toBeNull();
    expect(store.writes).toEqual([]);
    expect(store.get('audit_hmac_key')).toBe(record);
  });

  it('does NOT mint when the store itself throws on read', () => {
    const throwing = {
      get() { throw new Error('secure-preferences unavailable'); },
      set() { throw new Error('secure-preferences unavailable'); },
    };

    expect(auditHmacKeyForBackend(asStore(throwing))).toBeNull();
  });
});

describe('P0-68(1): the source carries no key-minting path at all', () => {
  // The behavioural tests above cover auditHmacKeyForBackend. They cannot reach
  // the second defect, which was an inline mint at the spawn site inside
  // startBackend() guarded by "the secure store failed to construct" — a branch
  // that needs `new Store()` itself to throw. Asserting on the source is the
  // honest way to pin it, and it pins the acceptance criterion as written:
  // NO code path mints an ephemeral audit key.
  const source = readFileSync(path.join(__dirname, '..', 'backend-process.ts'), 'utf8');

  /** Strip block and line comments, which discuss the defect on purpose. */
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it('mints in exactly ONE place, the path that proves persistence', () => {
    const mints = code.match(/randomBytes\s*\(/g) ?? [];

    // Two was the defect: one in the store path, one "last-resort" at the spawn
    // site. The surviving call belongs to mintDurableAuditHmacKey, which reads
    // its key back before returning it.
    expect(mints).toHaveLength(1);
    expect(code).toMatch(/function mintDurableAuditHmacKey/);
  });

  it('reads the minted key back before returning it', () => {
    const fn = code.slice(code.indexOf('function mintDurableAuditHmacKey'));

    // If the readback guard is ever dropped, an unpersisted key is returned
    // again and the chain silently starts rotating.
    expect(fn).toMatch(/readStoredAuditHmacKey\(prefStore\)/);
    expect(fn).toMatch(/readback\.key !== key/);
  });

  it('assigns RIGRUN_AUDIT_HMAC_KEY only from the stored-key lookup', () => {
    const assignments = code.match(/RIGRUN_AUDIT_HMAC_KEY\s*=\s*[^;\n]+/g) ?? [];

    // Exactly one assignment, and it is the stored key.
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toContain('storedAuditKey');
  });
});
