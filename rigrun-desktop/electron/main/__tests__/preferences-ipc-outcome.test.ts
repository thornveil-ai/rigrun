// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-163 (and the allowlist half of P3-162) — the preference IPC
 * boundary, exercised through the REGISTERED HANDLERS rather than by calling
 * the helper functions underneath them.
 *
 * That distinction is the whole point. `readPreferenceOutcome` has been correct
 * since Wave 30 and had exactly one caller; the defect lived in the handler one
 * layer up, which read the store itself and answered `null` for BOTH "never
 * set" and "set but undecryptable". Every renderer then treated an unreadable
 * preference as an unconfigured one — no backend URL, no pins, no model — which
 * is precisely the conflation the outcome type was invented to end.
 *
 * Reverting the handler to its collapsing form fails
 * "rejects when a stored value cannot be read". Removing 'default_model' from
 * ALLOWED_PREF_KEYS fails the P3-162 cases. Removing the `preferences:getOutcome`
 * handler or its preload binding fails the bridge cases.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

type Handler = (event: unknown, ...args: never[]) => unknown;

const handlers = new Map<string, Handler>();
const emitted: string[] = [];
const storeData = new Map<string, string>();
const encryptionAvailable = { value: true };

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      handlers.set(channel, fn);
    },
    emit: (channel: string) => {
      emitted.push(channel);
    },
    on: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => encryptionAvailable.value,
    encryptString: (v: string) => Buffer.from('enc:' + v),
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('ciphertext was not produced by this key');
      return s.slice(4);
    },
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get(key: string) {
      return storeData.get(key);
    }
    set(key: string, value: string) {
      storeData.set(key, value);
    }
    has(key: string) {
      return storeData.has(key);
    }
    delete(key: string) {
      storeData.delete(key);
    }
  }
  return { default: MockStore };
});

// The sender check is a separate control with its own test (security.test.ts);
// here it must simply not stand in the way.
vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));

const FAKE_EVENT = { senderFrame: { url: 'file:///fake' } };

function call(channel: string, ...args: unknown[]) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler registered for ${channel}`);
  return (fn as (e: unknown, ...a: unknown[]) => unknown)(FAKE_EVENT, ...args);
}

beforeEach(async () => {
  handlers.clear();
  emitted.length = 0;
  storeData.clear();
  encryptionAvailable.value = true;
  vi.resetModules();
  const mod = await import('../ipc/preferences');
  mod.registerPreferenceHandlers();
});

describe('P3-163: preferences:get answers ABSENT and UNREADABLE differently', () => {
  it('returns null when the preference was never set', async () => {
    await expect(call('preferences:get', 'backend_url')).resolves.toBeNull();
  });

  it('returns the decrypted value when it is there', async () => {
    storeData.set('backend_url', Buffer.from('enc:https://example.test').toString('base64'));
    await expect(call('preferences:get', 'backend_url')).resolves.toBe('https://example.test');
  });

  it('REJECTS when a stored value cannot be decrypted', async () => {
    // Written by a different key: a profile copied between machines, a keychain
    // reset, a restored backup. The store HAS this preference.
    storeData.set('backend_url', Buffer.from('written by another key').toString('base64'));
    await expect(call('preferences:get', 'backend_url')).rejects.toThrow(
      /set but could not be read/,
    );
  });

  it('REJECTS when secure storage itself is unavailable', async () => {
    storeData.set('backend_url', Buffer.from('enc:https://example.test').toString('base64'));
    encryptionAvailable.value = false;
    await expect(call('preferences:get', 'backend_url')).rejects.toThrow();
  });

  it('still returns null — not an error — for an absent key when storage is unavailable', async () => {
    // Nothing stored means nothing failed to decrypt. Turning this into an
    // error would make a fresh install look broken.
    encryptionAvailable.value = false;
    await expect(call('preferences:get', 'backend_url')).resolves.toBeNull();
  });
});

describe('P3-163: preferences:getOutcome is reachable from the renderer', () => {
  it('reports absent', async () => {
    await expect(call('preferences:getOutcome', 'backend_url')).resolves.toEqual({
      status: 'absent',
    });
  });

  it('reports ok with the value', async () => {
    storeData.set('backend_url', Buffer.from('enc:https://example.test').toString('base64'));
    await expect(call('preferences:getOutcome', 'backend_url')).resolves.toEqual({
      status: 'ok',
      value: 'https://example.test',
    });
  });

  it('reports error with a reason, and never throws', async () => {
    storeData.set('backend_url', Buffer.from('written by another key').toString('base64'));
    const outcome = (await call('preferences:getOutcome', 'backend_url')) as {
      status: string;
      reason: string;
    };
    expect(outcome.status).toBe('error');
    expect(outcome.reason).toMatch(/decryption failed/);
  });

  it('reports a key outside the allowlist as an error rather than throwing', async () => {
    // P3-162 was invisible because the allowlist rejection was a throw into a
    // catch. Here it is one of the three answers.
    const outcome = (await call('preferences:getOutcome', 'not_a_real_key')) as {
      status: string;
      reason: string;
    };
    expect(outcome.status).toBe('error');
    expect(outcome.reason).toMatch(/not in allowlist/);
  });

});

describe('P3-162: default_model is a key the store will actually accept', () => {
  it('round-trips through set and get', async () => {
    await call('preferences:set', 'default_model', 'gemma3:4b');
    await expect(call('preferences:get', 'default_model')).resolves.toBe('gemma3:4b');
  });

  it('the stored form is ciphertext, not the tag in the clear', async () => {
    await call('preferences:set', 'default_model', 'gemma3:4b');
    const stored = storeData.get('default_model');
    expect(stored).toBeDefined();
    expect(stored).not.toBe('gemma3:4b');
    // ...which is why backend-process.ts must decrypt it rather than reading
    // the store directly. See backend-env-data-dir.test.ts.
    expect(Buffer.from(stored as string, 'base64').toString('utf8')).toBe('enc:gemma3:4b');
  });

  it('the write onboarding makes no longer throws', async () => {
    // onboarding.tsx wraps this in a catch that calls the failure non-fatal, so
    // the throw was completely silent. Asserted directly.
    await expect(call('preferences:set', 'default_model', 'gemma3:4b')).resolves.toBeUndefined();
  });

  it('a key genuinely outside the allowlist is still refused', async () => {
    // The fix adds one key; it does not open the gate.
    await expect(call('preferences:set', 'arbitrary_key', 'x')).rejects.toThrow(
      /not in allowlist/,
    );
  });
});
