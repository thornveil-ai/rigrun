// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1746 — STOR-F86's 4 KB preference-value ceiling, asserted.
 *
 * WHY, MEASURED. FINISH.md P0-1682 says this cap "has no assertion at all".
 * Lane 63B checked that by deletion rather than by grep, and the first
 * measurement disagreed with the second — which is the part worth recording.
 *
 *   Run 1, whole suite, `validatePrefValue` neutered:  10 failed
 *   Run 2, whole suite, ONLY the length clause removed: 11 failed
 *
 * Fewer failures from the LARGER mutation is impossible, so one of the runs
 * was not measuring the mutation. It was not: two peer lanes landed work
 * between the runs and the clean tree at that moment already had 11 failures
 * of its own. Re-measured against a scoped selection those peers do not touch
 * (`electron/main/__tests__`, `apps/desktop/src/lib/__tests__`,
 * `src/app/__tests__/onboarding-auth.test.tsx` — 620 tests):
 *
 *   clean                                  620 tests, 2 failing (both a peer's)
 *   4 KB CAP deleted                       620 tests, 2 failing — IDENTICAL
 *   cap + STOR-F85 key allowlist deleted   620 tests, 3 failing
 *
 * So the row is right and sharper than it was stated: the CAP is ungated, and
 * the ALLOWLIST beside it is gated — by exactly one test, `P3-162 ... a key
 * genuinely outside the allowlist is still refused`. Two controls in adjacent
 * functions in one file, one covered and one not, and nothing said which.
 *
 * WHY THE CAP MATTERS. `preferences:set` encrypts the value with `safeStorage`
 * and writes it into an `electron-store` JSON file in the user's data
 * directory. Without a ceiling, one IPC call writes an arbitrary number of
 * bytes to the owner's disk, and every later read and decrypt of that
 * preference pays for it.
 *
 * WHAT THIS DOES NOT COVER:
 *   - the VALUE 4096. A future edit to `MAX_PREF_VALUE_LENGTH` moves this
 *     test's own boundary with it, because the test reads the ceiling from
 *     behaviour (accept N, refuse N+1) and not from a literal. That is
 *     deliberate — pinning the number would fail on a considered change —
 *     but it means "the cap was raised to 4 GB" passes here.
 *   - `preferences:get`/`delete`, and the encryption path itself.
 */

import { describe, it, expect, beforeAll, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  written: new Map<string, unknown>(),
}));

const TRUSTED_WEB_CONTENTS = { id: 1, send: vi.fn() };

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.cwd() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf-8'),
    decryptString: (b: Buffer) => b.toString('utf-8'),
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, fn);
    },
    on: vi.fn(),
    emit: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get(k: string, d?: unknown) {
      return h.written.has(k) ? h.written.get(k) : d;
    }
    set(k: string, v: unknown) {
      h.written.set(k, v);
    }
    delete(k: string) {
      h.written.delete(k);
    }
    has(k: string) {
      return h.written.has(k);
    }
  }
  return { default: MockStore };
});

// The sender guard is NOT mocked out; a trusted event is constructed instead.
// Mocking it here would make this file pass on a tree with the guard deleted,
// which is P0-1740's subject and must not be weakened from next door.
const TRUSTED_EVENT = { sender: TRUSTED_WEB_CONTENTS } as unknown as Electron.IpcMainInvokeEvent;

/** A key that IS on STOR-F85's allowlist, so only the cap is under test. */
const ALLOWED_KEY = 'backend_url';

describe('P0-1746 — a preference value over the ceiling is refused', () => {
  let set: (...args: unknown[]) => unknown;

  beforeAll(async () => {
    const { setTrustedMainWindow } = await import('../ipc/security');
    setTrustedMainWindow({
      webContents: TRUSTED_WEB_CONTENTS,
      on: vi.fn(),
    } as unknown as Electron.BrowserWindow);

    const { registerPreferenceHandlers } = await import('../ipc/preferences');
    registerPreferenceHandlers();
    set = h.handlers.get('preferences:set')!;
    expect(set, 'preferences:set was never registered').toBeTypeOf('function');
  });

  it('accepts a value at the ceiling (calibration — the cap is not "refuse everything")', async () => {
    h.written.clear();
    await expect(set(TRUSTED_EVENT, ALLOWED_KEY, 'a'.repeat(4 * 1024))).resolves.not.toThrow();
    expect(h.written.has(ALLOWED_KEY), 'the accepted value must actually be stored').toBe(true);
  });

  it('refuses a value one byte over the ceiling, and writes nothing', async () => {
    h.written.clear();
    await expect(
      set(TRUSTED_EVENT, ALLOWED_KEY, 'a'.repeat(4 * 1024 + 1)),
      'STOR-F86: the 4 KB preference ceiling is gone. One IPC call now writes an ' +
        'unbounded, safeStorage-encrypted blob into the owner data directory, and every ' +
        'subsequent read decrypts it.',
    ).rejects.toThrow(/STOR-F86|maximum allowed length/);
    expect(h.written.has(ALLOWED_KEY), 'a refused write must not reach the store').toBe(false);
  });

  it('refuses a grossly oversized value', async () => {
    h.written.clear();
    await expect(set(TRUSTED_EVENT, ALLOWED_KEY, 'a'.repeat(5_000_000))).rejects.toThrow(
      /STOR-F86|maximum allowed length/,
    );
    expect(h.written.has(ALLOWED_KEY)).toBe(false);
  });

  it('refuses a non-string value (the other half of the same guard)', async () => {
    h.written.clear();
    await expect(set(TRUSTED_EVENT, ALLOWED_KEY, { toString: () => 'x' })).rejects.toThrow(
      /STOR-F86|maximum allowed length/,
    );
    expect(h.written.has(ALLOWED_KEY)).toBe(false);
  });
});
