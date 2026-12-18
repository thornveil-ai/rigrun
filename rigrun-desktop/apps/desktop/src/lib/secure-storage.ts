// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SecureStorage — AES-256-GCM encrypted localStorage wrapper.
 *
 * FINISH.md P3-114. This file was 174 lines of correct cryptography that
 * protected nothing:
 *
 *   - `initSecureStorage()` had ZERO callers, anywhere in the repository. So
 *     `_instance` was permanently null, `getSecureStorage()` always returned
 *     null, and every call site — all of them guarded — did nothing. There was
 *     no plaintext leak, because there was no write at all.
 *   - The header said "Sensitive data is encrypted via SecureStorage (AES-GCM)
 *     before writing to localStorage", describing a mechanism that never ran.
 *     A comment claiming a protection the build does not have is worse than no
 *     comment: it is what an accreditor reads.
 *   - The key was derived from a caller-supplied "session secret" salted with
 *     a hardcoded constant, identical on every install. Nobody supplied a
 *     secret, so this never mattered; had it been wired, it would have.
 *
 * All three are closed by joining this to a key provider that was ALREADY
 * BUILT and equally unused: electron/main/ipc/storage-encryption.ts generates
 * a 256-bit random key per install, seals it with Electron `safeStorage` (the
 * OS keychain / DPAPI), and serves it over `storage-encryption:getKey`. Both
 * halves of that bridge existed; neither end had a caller.
 * bootstrapSecureStorage() below is the join, and stores/sidebarStore.ts --
 * the only module that ever wanted this -- calls it.
 *
 * The call deliberately does NOT live in a React provider under src/: every
 * such crossing is enumerated in lib/__tests__/source-roots.test.ts and that
 * list is allowed to shrink, not grow. Bootstrapping from the consumer's own
 * module keeps the wiring on one side of that line.
 *
 * What this does NOT do, stated plainly rather than implied:
 *
 *   - Outside Electron (a browser, the dev server) there is no OS-sealed key.
 *     There is no fallback: SecureStorage stays uninitialised and callers
 *     persist nothing. Deriving a key from something stored beside the
 *     ciphertext would be encryption in name only, which is the defect this
 *     row is about.
 *   - It protects data at rest against another local account or a copied
 *     profile directory. It does not defend against code running as the user,
 *     which can ask the same IPC for the same key.
 */

const PBKDF2_ITERATIONS = 100_000;
const IV_LENGTH = 12; // AES-GCM standard
const SALT_LENGTH = 32;

/**
 * Where the per-install salt lives.
 *
 * P3-114: the salt used to be the constant 'rigrun-il5-secure-storage-v1',
 * identical on every install in the world. A salt is not a secret — storing it
 * beside the ciphertext is correct — but a CONSTANT one lets one precomputation
 * attack every install at once, so it is generated per install now.
 *
 * The `rigrun:secure:` prefix is load-bearing: settings-privacy-tab.tsx excludes
 * that prefix from "Export all data". Before this key existed, that exclusion
 * matched nothing at all — a check that could not fail.
 */
export const SECURE_STORAGE_SALT_KEY = 'rigrun:secure:kdf-salt';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

/**
 * The per-install PBKDF2 salt, generated on first use and then kept.
 *
 * Regenerating it would silently orphan everything already written, so it is
 * created once and only once.
 */
function getOrCreateSalt(): Uint8Array {
  const existing = localStorage.getItem(SECURE_STORAGE_SALT_KEY);
  if (existing) {
    try {
      const bytes = fromBase64(existing);
      if (bytes.length === SALT_LENGTH) return bytes;
    } catch {
      // Corrupted; fall through and mint a new one. Anything encrypted under
      // the old salt is unreadable either way.
    }
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  localStorage.setItem(SECURE_STORAGE_SALT_KEY, toBase64(salt));
  return salt;
}

export class SecureStorage {
  private keyPromise: Promise<CryptoKey> | null = null;
  private sessionSecret: string;
  private salt: Uint8Array;

  /**
   * FINISH.md P3-229 -- one promise chain per key.
   *
   * setItem() was `await encrypt(); localStorage.setItem()`, with nothing
   * between the two halves to say which of several concurrent writes lands
   * last. Ordering was therefore a property of how long each encryption took,
   * not of the order the caller issued them in -- so the LATER value could be
   * overwritten by the EARLIER one, permanently, and the caller would never
   * hear about it.
   *
   * That is not hypothetical. Driving this exact sequence with a large first
   * payload and a small second one loses the second write 96% of the time
   * (300 iterations, node webcrypto, measured 2026-09-10). With similar-sized
   * payloads the rate is low, which is exactly the profile of a flake: it
   * surfaced as sidebarStore's persisted searchHistory coming back one entry
   * short in a full-suite run under CPU load, and never in isolation.
   *
   * Chaining makes last-issued == last-applied a property of the class rather
   * than of the scheduler. Reads join the same chain, so a caller reads its
   * own writes; removals join it too, so a logout cannot be undone by a write
   * that was still in the air when it ran.
   */
  private chains = new Map<string, Promise<unknown>>();

  /** Set by destroy(). A write in flight when the key is torn down must not
   *  land afterwards -- that is CUI reappearing after logout. */
  private closed = false;

  /**
   * @param sessionSecret High-entropy key material. In the product this is the
   *   OS-sealed 256-bit key from `storage-encryption:getKey`, never a password.
   * @param salt Per-install PBKDF2 salt. Defaults to the stored one.
   */
  constructor(sessionSecret: string, salt?: Uint8Array) {
    this.sessionSecret = sessionSecret;
    this.salt = salt ?? getOrCreateSalt();
  }

  // ---------------------------------------------------------------------------
  // Key derivation
  // ---------------------------------------------------------------------------

  private async deriveKey(): Promise<CryptoKey> {
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        const keyMaterial = await crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(this.sessionSecret),
          'PBKDF2',
          false,
          ['deriveKey'],
        );
        // The iteration count is not what is doing the work here: the input is
        // 256 bits of OS-generated randomness, not a password, so there is no
        // guessing attack for it to slow down. It is retained so the class
        // stays safe if a lower-entropy secret is ever passed in.
        return crypto.subtle.deriveKey(
          {
            name: 'PBKDF2',
            salt: this.salt as unknown as BufferSource,
            iterations: PBKDF2_ITERATIONS,
            hash: 'SHA-256',
          },
          keyMaterial,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        );
      })();
    }
    return this.keyPromise;
  }

  // ---------------------------------------------------------------------------
  // Encrypt / Decrypt
  // ---------------------------------------------------------------------------

  private async encrypt(plaintext: string): Promise<string> {
    const key = await this.deriveKey();
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const encoded = new TextEncoder().encode(plaintext);

    const cipherBuffer = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      encoded,
    );

    // Prepend IV to ciphertext and base64-encode
    const combined = new Uint8Array(iv.length + cipherBuffer.byteLength);
    combined.set(iv, 0);
    combined.set(new Uint8Array(cipherBuffer), iv.length);

    return toBase64(combined);
  }

  private async decrypt(blob: string): Promise<string> {
    const key = await this.deriveKey();
    const raw = fromBase64(blob);

    const iv = raw.slice(0, IV_LENGTH);
    const ciphertext = raw.slice(IV_LENGTH);

    const plainBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ciphertext,
    );

    return new TextDecoder().decode(plainBuffer);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Run `op` after everything already queued for `key`, and before anything
   * queued after it. A rejected op does not break the chain for the next one.
   */
  private enqueue<T>(key: string, op: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const result = previous.then(op, op);
    // The stored link must never reject, or every later op on this key would
    // inherit the rejection.
    const link: Promise<void> = result.then(
      () => { if (this.chains.get(key) === link) this.chains.delete(key); },
      () => { if (this.chains.get(key) === link) this.chains.delete(key); },
    );
    this.chains.set(key, link);
    return result;
  }

  setItem(key: string, value: string): Promise<void> {
    return this.enqueue(key, async () => {
      try {
        const encrypted = await this.encrypt(value);
        // destroy() ran while this was encrypting: the session this value
        // belongs to is over, so the value does not get written.
        if (this.closed) return;
        localStorage.setItem(key, encrypted);
      } catch {
        // If encryption fails, do NOT fall back to plaintext — just drop it.
        localStorage.removeItem(key);
      }
    });
  }

  getItem(key: string): Promise<string | null> {
    return this.enqueue(key, async () => {
      // Read INSIDE the chain: a caller that has just written this key sees
      // what it wrote, rather than whatever was there before the write landed.
      const raw = localStorage.getItem(key);
      if (raw === null) return null;

      try {
        return await this.decrypt(raw);
      } catch {
        // Corrupted or wrong key — purge the entry
        localStorage.removeItem(key);
        return null;
      }
    });
  }

  /**
   * Queued behind any pending write to the same key, so "clear this" cannot be
   * undone by a write that was still encrypting when it was called. The
   * returned promise is what a caller awaits to know the entry is really gone;
   * ignoring it still removes, just not synchronously.
   */
  removeItem(key: string): Promise<void> {
    return this.enqueue(key, async () => {
      localStorage.removeItem(key);
    });
  }

  /** Destroy the derived key so it can be re-derived with a new secret. */
  destroy(): void {
    this.closed = true;
    this.keyPromise = null;
    this.sessionSecret = '';
  }

  /**
   * Wipe ALL rigrun-prefixed entries from localStorage.
   * Called on logout to ensure no CUI references survive.
   */
  static purgeAll(prefix = 'rigrun-'): void {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) {
        keys.push(key);
      }
    }
    keys.forEach((k) => localStorage.removeItem(k));
  }
}

/**
 * Singleton accessor — `bootstrapSecureStorage()` runs once at startup, then
 * `getSecureStorage()` everywhere else.
 */
let _instance: SecureStorage | null = null;

export function initSecureStorage(sessionSecret: string): SecureStorage {
  _instance?.destroy();
  _instance = new SecureStorage(sessionSecret);
  return _instance;
}

export function getSecureStorage(): SecureStorage | null {
  return _instance;
}

export function destroySecureStorage(): void {
  _instance?.destroy();
  _instance = null;
  // The memoised bootstrap has to go with it, or a logout would leave the
  // next login unable to re-derive: bootstrapSecureStorage() would hand back
  // the old resolved "available: true" without calling initSecureStorage again.
  _bootstrap = null;
}

// ---------------------------------------------------------------------------
// Bootstrap — the caller initSecureStorage never had
// ---------------------------------------------------------------------------

export interface SecureStorageStatus {
  /** True when encrypted storage is live and getSecureStorage() is non-null. */
  available: boolean;
  /** Why not, when it is not. Never silently null. */
  reason?: string;
}

interface StorageEncryptionBridge {
  getKey: () => Promise<string>;
  isAvailable: () => Promise<boolean>;
}

function storageEncryptionBridge(): StorageEncryptionBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    rigrun?: { storageEncryption?: StorageEncryptionBridge };
  };
  return w.rigrun?.storageEncryption ?? null;
}

/** Memoised so concurrent mounts derive one key, not several. */
let _bootstrap: Promise<SecureStorageStatus> | null = null;

/**
 * Initialise encrypted local storage from the OS-sealed key.
 *
 * Idempotent: repeated calls return the first result. Never throws — a caller
 * mounting the app must not be taken down by storage — and every failure path
 * returns a reason rather than a silent null.
 *
 * There is deliberately no fallback key. If the OS cannot seal one, callers see
 * `available: false` and persist nothing, rather than writing ciphertext whose
 * key sits in the same directory.
 */
export function bootstrapSecureStorage(): Promise<SecureStorageStatus> {
  if (_bootstrap) return _bootstrap;

  // Not memoised: during server rendering there is no window at all, and
  // caching that answer would leave encrypted storage permanently off in the
  // browser that later hydrates the same module.
  if (typeof window === 'undefined') {
    return Promise.resolve({
      available: false,
      reason: 'no window (server-side render); encrypted storage is a renderer facility',
    });
  }

  _bootstrap = (async (): Promise<SecureStorageStatus> => {
    const bridge = storageEncryptionBridge();
    if (!bridge) {
      return {
        available: false,
        reason:
          'no Electron storage-encryption bridge (running outside the desktop ' +
          'shell); nothing is persisted to encrypted storage',
      };
    }
    try {
      if (!(await bridge.isAvailable())) {
        return {
          available: false,
          reason:
            'the OS keychain is unavailable, so no key can be sealed; ' +
            'nothing is persisted to encrypted storage',
        };
      }
      const key = await bridge.getKey();
      if (!key) {
        return { available: false, reason: 'the key provider returned nothing' };
      }
      initSecureStorage(key);
      return { available: true };
    } catch (err) {
      return {
        available: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  })();

  return _bootstrap;
}
