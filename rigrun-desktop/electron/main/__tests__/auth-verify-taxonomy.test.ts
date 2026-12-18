// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-162 -- what `auth:verify-password` establishes, and what it does
// not.
//
// The handler had exactly two answers. Any non-2xx status was 'Incorrect
// password'; any thrown error was that error's own `.message`, which is how
// `This operation was aborted` -- the text of an AbortError -- reached a user's
// screen as the explanation for why their correct password did not work.
//
// Both are the same defect: a state the handler could not distinguish, rendered
// as one it had not established. So each case below pins BOTH the sentence and
// the `judged` flag, because the flag is what stops the lock screen counting a
// non-answer as a wrong password.
//
// NO REQUEST LEAVES THIS PROCESS. `getBackendBaseUrl` is mocked to the port a
// real backend may be listening on, so `pinnedFetch` is replaced by a recorder
// that THROWS unless a case has explicitly scripted a reply. A stub that
// returned a blanket success would make every case here pass while testing
// nothing, and would be the same defect in the test that the test is about.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((val: string) => Buffer.from(`enc:${val}`)),
    decryptString: vi.fn((buf: Buffer) => buf.toString().replace('enc:', '')),
  },
  systemPreferences: { promptTouchID: vi.fn() },
}));

const storeBacking = new Map<string, string>();
vi.mock('electron-store', () => {
  class MockStore {
    get(key: string) { return storeBacking.get(key); }
    set(key: string, value: string) { storeBacking.set(key, value); }
    delete(key: string) { return storeBacking.delete(key); }
    has(key: string) { return storeBacking.has(key); }
  }
  return { default: MockStore };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/security', () => ({ assertTrustedSender: vi.fn() }));
vi.mock('../constants', () => ({ getBackendBaseUrl: () => 'http://127.0.0.1:8787' }));
vi.mock('../local-credential', () => ({
  loadLocalCredential: () => ({ ok: false, reason: 'missing' }),
  describeLocalCredentialFailure: () => 'no local credential',
}));

/** Every attempted request, recorded. Asserted on, never ignored. */
const requests: { url: string; init?: RequestInit }[] = [];
/** Set per case. `null` means "this case did not script a reply" -> throw. */
let scripted: (() => Promise<Response>) | null = null;

vi.mock('../net-fetch', () => ({
  pinnedFetch: (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    if (!scripted) {
      // Deliberately loud. Reaching here means a case expected a network round
      // trip it did not describe, and the one thing that must never happen is
      // for it to quietly succeed against a port the owner may be using.
      return Promise.reject(
        new Error(`unscripted request to ${url} -- the test did not say what should happen`),
      );
    }
    return scripted();
  },
}));

type VerifyResult = {
  success: boolean;
  judged: boolean;
  reason?: string;
  error?: string;
};

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

async function getVerifyHandler(): Promise<(password: string) => Promise<VerifyResult>> {
  const { ipcMain } = await import('electron');
  const { registerAuthHandlers } = await import('../ipc/auth');
  registerAuthHandlers();
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === 'auth:verify-password',
  );
  if (!call) throw new Error('auth:verify-password was never registered');
  const handler = call[1] as Handler;
  return (password: string) => handler({}, password) as Promise<VerifyResult>;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  requests.length = 0;
  scripted = null;
  storeBacking.clear();
});

/** The stored sign-in the handler checks a password against. */
function withStoredUsername(name = 'rigrun-owner') {
  storeBacking.set('username', Buffer.from(`enc:${name}`).toString('base64'));
}

describe('P0-162: auth:verify-password reports what it established', () => {
  it('no stored sign-in is not a wrong password, and never reaches the network', async () => {
    const verify = await getVerifyHandler();

    const result = await verify('anything');

    expect(result.success).toBe(false);
    expect(result.judged).toBe(false);
    expect(result.reason).toBe('no-stored-session');
    expect(result.error).toMatch(/no saved sign-in/i);
    // It also must not claim the password was wrong.
    expect(result.error).not.toMatch(/incorrect/i);
    // Nothing to ask, so nothing was asked.
    expect(requests).toEqual([]);
  });

  it('a 401 IS a judged rejection', async () => {
    withStoredUsername();
    scripted = async () => jsonResponse(401, { error: 'invalid credentials' });
    const verify = await getVerifyHandler();

    const result = await verify('wrong');

    expect(result.success).toBe(false);
    expect(result.judged).toBe(true);
    expect(result.reason).toBe('incorrect-password');
    expect(result.error).toMatch(/does not match/i);
  });

  it('a 500 is NOT a judged rejection, though it used to say "Incorrect password"', async () => {
    withStoredUsername();
    scripted = async () => jsonResponse(500, { error: 'database is locked' });
    const verify = await getVerifyHandler();

    const result = await verify('the-real-credential');

    expect(result.success).toBe(false);
    // The half that matters: the backend never looked at the password.
    expect(result.judged).toBe(false);
    expect(result.reason).toBe('server-error');
    expect(result.error).toMatch(/HTTP 500/);
    expect(result.error).toMatch(/not a rejected password/i);
    expect(result.error).not.toMatch(/incorrect password/i);
  });

  it('a 503 is not a judged rejection either', async () => {
    withStoredUsername();
    scripted = async () => jsonResponse(503, { error: 'starting up' });
    const verify = await getVerifyHandler();

    const result = await verify('the-real-credential');

    expect(result.judged).toBe(false);
    expect(result.reason).toBe('server-error');
  });

  it('a transport failure names what was observed, not the exception text', async () => {
    withStoredUsername();
    scripted = async () => {
      const err = new TypeError('fetch failed');
      (err as unknown as { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      throw err;
    };
    const verify = await getVerifyHandler();

    const result = await verify('the-real-credential');

    expect(result.success).toBe(false);
    expect(result.judged).toBe(false);
    expect(result.reason).toBe('unreachable');
    expect(result.error).toMatch(/ECONNREFUSED/);
    expect(result.error).toMatch(/not a rejected password/i);
    // The literal string the user was shown before this change.
    expect(result.error).not.toMatch(/This operation was aborted/);
  });

  it('POSITIVE CONTROL: a correct password succeeds, and the request is the one intended', async () => {
    withStoredUsername('rigrun-owner');
    scripted = async () =>
      jsonResponse(200, {
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 3600,
        user: { id: 'u1', username: 'rigrun-owner', role: 'admin' },
      });
    const verify = await getVerifyHandler();

    const result = await verify('the-real-47-character-credential');

    expect(result.success).toBe(true);
    expect(result.judged).toBe(true);
    expect(result.error).toBeUndefined();

    // The scripted reply is only meaningful if the request it answered was the
    // real one, so it is checked rather than assumed.
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://127.0.0.1:8787/v1/auth/login');
    expect(requests[0].init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0].init?.body))).toEqual({
      username: 'rigrun-owner',
      password: 'the-real-47-character-credential',
    });

    // And the fresh tokens were written back, which is what makes the unlock
    // survive past the next API call.
    expect(storeBacking.has('access_token')).toBe(true);
    expect(storeBacking.has('refresh_token')).toBe(true);
  });
});
