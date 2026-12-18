// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * THE FIRST TEST FILE `useAuth.ts` HAS EVER HAD -- FINISH.md P0-1745, P0-1760.
 *
 * BE HONEST ABOUT WHAT THIS COVERS, because a file named after a module invites
 * the reader to assume the module is covered. It is not. `useAuth` is a 750-line
 * module owning a shared state machine, a token-refresh scheduler, login, MFA,
 * lock, unlock, biometric unlock and sign-out. THIS FILE COVERS ONE FUNCTION,
 * `loginLocal`, and two properties of it:
 *
 *   1. the outcome it returns carries the main process's REASON (P0-1760);
 *   2. it lands a new session even when the machine still believes it is
 *      authenticated, which is the P0-1762 restart case.
 *
 * Thirteen other test files already exercise `useAuth` INDIRECTLY, through
 * `page.tsx` and `LockScreen` -- `shared-auth-machine.test.tsx` is the closest,
 * and it is about P3-37's single machine rather than about this hook's API. So
 * "no test file" was true and "no coverage" was not, and the gap this closes is
 * specifically: nothing drove the hook's own surface directly, so a change to
 * what `loginLocal` RETURNS could only be caught by a component test noticing a
 * different screen.
 *
 * SAFETY. No bridge unless a case installs one; `fetch` is never called on
 * these paths and is stubbed to throw if it ever is.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import {
  useAuth,
  getSharedAuthMachine,
  __resetSharedAuthMachineForTests,
} from '../useAuth';

type LoginLocalAnswer = {
  success: boolean;
  session?: {
    accessToken: string;
    refreshToken: string;
    userId: string;
    role: string;
    expiresAt: number;
    mfaRequired: boolean;
  };
  reason?: string;
  error?: string;
};

let answer: LoginLocalAnswer = { success: false };
let calls = 0;

function session(tag: string) {
  return {
    accessToken: `access-${tag}`,
    refreshToken: `refresh-${tag}`,
    userId: 'local-owner-id',
    role: 'admin',
    expiresAt: Date.now() + 3_600_000,
    mfaRequired: false,
  };
}

function installBridge() {
  calls = 0;
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
    auth: {
      loginLocal: async () => {
        calls += 1;
        return answer;
      },
      refreshToken: async () => ({ success: false }),
    },
  };
}

beforeEach(() => {
  __resetSharedAuthMachineForTests();
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('no request should leave this file');
    }),
  );
  installBridge();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  __resetSharedAuthMachineForTests();
});

describe('useAuth.loginLocal returns what happened, not whether it worked', () => {
  it('carries the reason and the sentence the main process wrote', async () => {
    answer = {
      success: false,
      reason: 'malformed',
      error: 'The local credential at C:/p/local-credential.json is not valid JSON.',
    };
    const { result } = renderHook(() => useAuth());

    let outcome: Awaited<ReturnType<typeof result.current.loginLocal>> | null = null;
    await act(async () => {
      outcome = await result.current.loginLocal();
    });

    expect(outcome).not.toBeNull();
    const o = outcome as unknown as { ok: boolean; reason?: string; message?: string };
    expect(o.ok).toBe(false);
    expect(
      o.reason,
      'the reason was computed by the main process, logged, and thrown away one ' +
        'layer before the screen. That is the whole of P0-1760.',
    ).toBe('malformed');
    expect(o.message).toContain('local-credential.json');
  });

  it('an answer with no reason stays without one, rather than inventing a likely one', async () => {
    answer = { success: false };
    const { result } = renderHook(() => useAuth());
    let outcome: unknown = null;
    await act(async () => {
      outcome = await result.current.loginLocal();
    });
    expect((outcome as { ok: boolean; reason?: string }).reason).toBeUndefined();
  });

  it('with no bridge at all it fails WITHOUT a reason -- a browser is not a credential failure', async () => {
    delete (window as unknown as Record<string, unknown>).rigrun;
    const { result } = renderHook(() => useAuth());
    let outcome: unknown = null;
    await act(async () => {
      outcome = await result.current.loginLocal();
    });
    const o = outcome as { ok: boolean; reason?: string };
    expect(o.ok).toBe(false);
    // P0-1639: this path must not blame a server nobody asked.
    expect(o.reason).toBeUndefined();
    expect(calls).toBe(0);
  });

  it('a success reports ok and authenticates the shared machine', async () => {
    answer = { success: true, session: session('one') };
    const { result } = renderHook(() => useAuth());
    let outcome: unknown = null;
    await act(async () => {
      outcome = await result.current.loginLocal();
    });
    expect((outcome as { ok: boolean }).ok).toBe(true);
    expect(getSharedAuthMachine().getContext().state).toBe('authenticated');
    expect(getSharedAuthMachine().getContext().session?.accessToken).toBe('access-one');
  });

  // -------------------------------------------------------------------------
  // P0-1762. The restart case, at the level it actually goes wrong.
  // -------------------------------------------------------------------------

  it('replaces a session the machine still believes in', async () => {
    answer = { success: true, session: session('process-1') };
    const { result } = renderHook(() => useAuth());
    await act(async () => {
      await result.current.loginLocal();
    });
    expect(getSharedAuthMachine().getContext().session?.accessToken).toBe('access-process-1');

    // The backend restarted. The token above is now unverifiable -- the server
    // minted a new RSA key on start -- but this machine has no idea.
    answer = { success: true, session: session('process-2') };
    await act(async () => {
      await result.current.loginLocal();
    });

    expect(
      getSharedAuthMachine().getContext().session?.accessToken,
      'loginLocal ran from the authenticated state, fetched a good session, and ' +
        'the machine discarded it: LOGIN_START is only accepted from ' +
        "'unauthenticated' and 'session_expired'. The window keeps the dead token " +
        'and the user finds out by losing a message.',
    ).toBe('access-process-2');
    expect(getSharedAuthMachine().getContext().state).toBe('authenticated');
  });

  it('and it does not leave the machine parked in session_expired on failure', async () => {
    answer = { success: true, session: session('process-1') };
    const { result } = renderHook(() => useAuth());
    await act(async () => {
      await result.current.loginLocal();
    });

    // A failed re-establish must not strand the app somewhere it cannot render
    // a way out of. A failure never reaches the SESSION_EXPIRE step at all --
    // it is dispatched only once a session is actually in hand.
    answer = { success: false, reason: 'unreachable', error: 'nothing answered' };
    await act(async () => {
      await result.current.loginLocal();
    });
    expect(getSharedAuthMachine().getContext().state).toBe('authenticated');
    expect(getSharedAuthMachine().getContext().session?.accessToken).toBe('access-process-1');
  });
});
