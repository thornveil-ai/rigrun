// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-365 -- the half the CSP story hides.
 *
 * The row is about "Test connection", and the fix for THAT is to probe in the
 * main process where no renderer CSP applies. But the row also records that
 * after Continue the Ready step said *"Could not reach the backend"* until a
 * reload, and that sentence has a different cause which the CSP repair does not
 * touch:
 *
 *   `getBackendBaseUrl()` is MAIN-PROCESS MODULE STATE, resolved once at
 *   startup, and its only writer was index.ts naming the port the LOCAL backend
 *   got. Saving a remote backend_url changed the preference, rebuilt the CSP,
 *   and left every main-process probe -- `backend:health` above all -- pointed
 *   at http://localhost:8787.
 *
 * So the measurement corrects the row: a renderer reload does not clear this,
 * because a reload does not reset main-process module state. Only an
 * application restart would have. `setBackendBaseUrl` was exported with exactly
 * one caller the whole time.
 *
 * Driven through the REGISTERED HANDLERS, not the helpers underneath them --
 * the defect was in the handler, and calling the helper directly would prove
 * only that the helper works, which was never in doubt.
 *
 * Reverting either branch in `ipc/preferences.ts` fails a case below.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

type Handler = (event: unknown, ...args: never[]) => unknown;

const handlers = new Map<string, Handler>();
const storeData = new Map<string, string>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      handlers.set(channel, fn);
    },
    emit: vi.fn(),
    on: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from('enc:' + v),
    decryptString: (b: Buffer) => b.toString('utf8').slice(4),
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

vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));

const FAKE_EVENT = { senderFrame: { url: 'file:///fake' } };

function call(channel: string, ...args: unknown[]) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler registered for ${channel}`);
  return (fn as (e: unknown, ...a: unknown[]) => unknown)(FAKE_EVENT, ...args);
}

let constants: typeof import('../constants');

beforeEach(async () => {
  handlers.clear();
  storeData.clear();
  vi.resetModules();
  // Imported AFTER resetModules so each case gets a fresh module-level
  // `resolvedBackendBaseUrl` -- the very state whose staleness is the defect.
  constants = await import('../constants');
  const mod = await import('../ipc/preferences');
  mod.registerPreferenceHandlers();
});

describe('P0-365: the main process follows the backend the user saved', () => {
  it('starts on the local backend', () => {
    // The precondition that made the defect invisible: this value is correct
    // for the common case, so nothing looked at it.
    expect(constants.getBackendBaseUrl()).toMatch(/^http:\/\/localhost:\d+$/);
  });

  it('repoints main-process probes when backend_url is saved', async () => {
    await call('preferences:set', 'backend_url', 'https://box.tailnet.ts.net:4443');
    expect(constants.getBackendBaseUrl()).toBe('https://box.tailnet.ts.net:4443');
  });

  it('strips a trailing slash, because a person pastes one', async () => {
    // `${base}/health` with a stored trailing slash asks for `//health`, which
    // a strict router answers 404 -- an address that is right reported wrong.
    await call('preferences:set', 'backend_url', 'https://box.tailnet.ts.net:4443/');
    expect(constants.getBackendBaseUrl()).toBe('https://box.tailnet.ts.net:4443');
  });

  it('goes back to the local backend when the address is deleted', async () => {
    const started = constants.getBackendBaseUrl();
    await call('preferences:set', 'backend_url', 'https://box.tailnet.ts.net:4443');
    expect(constants.getBackendBaseUrl()).not.toBe(started);
    await call('preferences:delete', 'backend_url');
    // NOT "keep probing the remote one I just removed", which would report a
    // deleted setting as a dead server.
    expect(constants.getBackendBaseUrl()).toBe(started);
  });

  it('does not repoint on an unrelated preference', async () => {
    const started = constants.getBackendBaseUrl();
    await call('preferences:set', 'model_preference', 'local');
    expect(constants.getBackendBaseUrl()).toBe(started);
  });
});
