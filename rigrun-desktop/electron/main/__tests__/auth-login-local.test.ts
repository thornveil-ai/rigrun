// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * auth:login-local — signing in as the owner of this machine.
 *
 * RigRun shipped with authentication switched off, and a plain unauthenticated
 * GET returned real chat history. The reason it was off is this handler's
 * absence: turning authentication on without it means a login form for a server
 * running on the user's own computer. The server now provisions a credential on
 * first run; this reads it and logs in, so the user sees nothing.
 *
 * The important properties are that it works with no typing, that the password
 * never leaves the main process, and -- since P0-112 -- that every way of
 * failing to load the credential is reported loudly and specifically.
 *
 * WHAT CHANGED, AND WHY THE OLD PROPERTY WAS DROPPED. This file used to assert
 * that a missing credential is "an ordinary no". That was true while the
 * desktop forced -no-auth: the server never wrote the file, so its absence said
 * nothing. The desktop now starts its own server with authentication ON, so on
 * a local install the file is either there or something is wrong -- and
 * reporting those two the same way is exactly how an install ends up with no
 * authority and no explanation (P0-70, and P3-160 through a different door).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((val: string) => Buffer.from(`enc:${val}`)),
    decryptString: vi.fn((buf: Buffer) => buf.toString().replace('enc:', '')),
  },
  systemPreferences: { promptTouchID: vi.fn() },
}));

vi.mock('electron-store', () => {
  const store = new Map<string, string>();
  class MockStore {
    get(key: string) { return store.get(key); }
    set(key: string, value: string) { store.set(key, value); }
    delete(key: string) { return store.delete(key); }
    has(key: string) { return store.has(key); }
  }
  return { default: MockStore };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/security', () => ({ assertTrustedSender: vi.fn() }));
vi.mock('../constants', () => ({ getBackendBaseUrl: () => 'http://127.0.0.1:8787' }));

// P0-95(c): the login POST now goes through Electron's net.fetch so that
// certificate pinning actually covers it. This test's subject is the login
// flow, not the transport, so pinnedFetch is routed back to whatever
// `vi.stubGlobal('fetch', ...)` installed and the assertions below stay
// about the request that was made.
vi.mock('../net-fetch', () => ({
  pinnedFetch: (input: unknown, init?: unknown) =>
    (globalThis.fetch as unknown as (i: unknown, x?: unknown) => Promise<unknown>)(input, init),
}));

// The credential lives at <dataDir>/local-credential.json, so the test has to
// own what the resolver reports rather than writing into the developer's real
// profile. RIGRUN_DATA_DIR is cleared for the default cases so the ~/.rigrun
// fallback is what is under test; the P3-160 case below sets it deliberately. Done by moving the environment rather than by mocking node:os --
// os.homedir() reads USERPROFILE (Windows) / HOME (POSIX) on every call, and a
// module mock here collides with vitest hoisting the factory above the
// variable it would need to close over.
let fakeHome = '';
let realProfile: string | undefined;
let realHome: string | undefined;
let realDataDir: string | undefined;

async function loadHandlers() {
  handlers.clear();
  vi.resetModules();
  const mod = await import('../ipc/auth');
  const register =
    (mod as Record<string, unknown>).registerAuthHandlers ??
    (mod as Record<string, unknown>).default;
  (register as () => void)();
  return handlers;
}

function writeCredential(contents: unknown) {
  mkdirSync(join(fakeHome, '.rigrun'), { recursive: true });
  writeFileSync(
    join(fakeHome, '.rigrun', 'local-credential.json'),
    typeof contents === 'string' ? contents : JSON.stringify(contents),
    'utf8',
  );
}

describe('auth:login-local', () => {
  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'rigrun-home-'));
    realProfile = process.env.USERPROFILE;
    realHome = process.env.HOME;
    realDataDir = process.env.RIGRUN_DATA_DIR;
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    delete process.env.RIGRUN_DATA_DIR;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (realProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = realProfile;
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    if (realDataDir === undefined) delete process.env.RIGRUN_DATA_DIR;
    else process.env.RIGRUN_DATA_DIR = realDataDir;
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it('signs in using the credential the server provisioned, with no typing', async () => {
    writeCredential({ username: 'local-owner', password: 'a-generated-secret' });

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: 'access-abc',
        refresh_token: 'refresh-def',
        user_id: 'owner-1',
        role: 'admin',
        expires_at: 1234,
      }),
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchMock);

    const h = await loadHandlers();
    const handler = h.get('auth:login-local');
    expect(handler, 'auth:login-local is not registered').toBeDefined();

    const result = (await handler!({})) as {
      success: boolean;
      session?: { accessToken: string; role: string };
    };

    expect(result.success).toBe(true);
    expect(result.session?.accessToken).toBe('access-abc');

    // It must go through the ordinary login endpoint, so that sessions, refresh
    // rotation, revocation and MFA all apply to it exactly as they do to a
    // typed login. A side-channel would bypass all of that.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toContain('/auth/login');
    expect(JSON.parse(init.body)).toMatchObject({
      username: 'local-owner',
      password: 'a-generated-secret',
    });
  });

  it('never returns the credential to the renderer', async () => {
    writeCredential({ username: 'local-owner', password: 'a-generated-secret' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'access-abc', refresh_token: 'r', user_id: 'u', role: 'admin', expires_at: 1 }),
        text: async () => '',
      })),
    );

    const h = await loadHandlers();
    const result = await h.get('auth:login-local')!({});

    // A compromised renderer must not be able to walk away with a permanent
    // admin password.
    expect(JSON.stringify(result)).not.toContain('a-generated-secret');
  });

  it('says WHERE it looked when there is no local credential', async () => {
    // P0-112. Not "No local credential on this machine" any more: that message
    // is equally true of a machine whose credential is sitting in a directory
    // RIGRUN_DATA_DIR redirected, and that ambiguity is what let P3-160 hide.
    const h = await loadHandlers();
    const result = (await h.get('auth:login-local')!({})) as {
      success: boolean;
      error?: string;
      reason?: string;
    };

    expect(result.success).toBe(false);
    expect(result.reason).toBe('missing');
    expect(result.error, result.error).toContain(
      join(fakeHome, '.rigrun', 'local-credential.json'),
    );
  });

  it('reads the credential from RIGRUN_DATA_DIR, not from the home directory', async () => {
    // P3-160, end to end through the handler. The server writes to
    // envutil.DataDir(); this used to hardcode homedir()/.rigrun and would
    // therefore have found nothing here -- while a credential sat in the
    // directory the server was actually told to use.
    const redirected = mkdtempSync(join(tmpdir(), 'rigrun-datadir-'));
    process.env.RIGRUN_DATA_DIR = redirected;
    try {
      writeFileSync(
        join(redirected, 'local-credential.json'),
        JSON.stringify({ username: 'local-owner', password: 'redirected-secret' }),
        'utf8',
      );

      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'access-abc',
          refresh_token: 'r',
          user_id: 'u',
          role: 'admin',
          expires_at: 1,
        }),
        text: async () => '',
      }));
      vi.stubGlobal('fetch', fetchMock);

      const h = await loadHandlers();
      const result = (await h.get('auth:login-local')!({})) as { success: boolean };

      expect(result.success, 'the handler did not look in RIGRUN_DATA_DIR').toBe(true);
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
      expect(JSON.parse(init.body).password).toBe('redirected-secret');
    } finally {
      rmSync(redirected, { recursive: true, force: true });
    }
  });

  it('logs a missing credential at error level, not as information', async () => {
    // "Loud" is the whole point of P0-112: an install with no authority must
    // not be indistinguishable, in the log, from an ordinary startup.
    const h = await loadHandlers();
    await h.get('auth:login-local')!({});

    const logModule = (await import('electron-log')).default as unknown as {
      error: { mock: { calls: unknown[][] } };
    };
    const errors = logModule.error.mock.calls.map((c) => String(c[0]));
    expect(errors.some((line) => line.includes('auth:login-local'))).toBe(true);
  });

  it('does not attempt a login with a half-written credential file', async () => {
    writeCredential({ username: 'local-owner' }); // no password
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const h = await loadHandlers();
    const result = (await h.get('auth:login-local')!({})) as { success: boolean };

    expect(result.success).toBe(false);
    expect(fetchMock, 'a login was attempted with no password').not.toHaveBeenCalled();
  });

  it('survives a corrupt credential file, and says it is corrupt', async () => {
    writeCredential('{ not json at all');
    const h = await loadHandlers();
    const result = (await h.get('auth:login-local')!({})) as {
      success: boolean;
      reason?: string;
      error?: string;
    };
    expect(result.success).toBe(false);
    // Distinguishable from "missing": one means the server never provisioned
    // one, the other means the file on disk needs deleting.
    expect(result.reason).toBe('malformed');
    expect(result.error).toContain('Delete it and restart');
  });
});
