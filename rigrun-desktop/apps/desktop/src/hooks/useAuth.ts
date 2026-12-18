// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useCallback, useSyncExternalStore } from 'react';
// FINISH.md P0-1760. Type-only, and deliberately reaching across to the IPC
// contract file rather than re-spelling the union here: a second copy of the
// reason names is exactly how four reasons became one bit. `src/types/global.d.ts`
// already imports RigrunElectronAPI from the same place, so this is the
// established direction and it is erased at compile time.
import type { LocalSignInFailureReason } from '../../../../electron/preload/api';
import {
  AuthStateMachine,
  type AuthState,
  type AuthSession,
  type AuthContext,
} from '@rigrun/auth';
import { resetAllStores } from '@/lib/store-registry';
import { apiFetch } from '@/lib/api';
import {
  clearDeliberateSignOut,
  rememberDeliberateSignOut,
} from '@/lib/local-owner-signout';

// ---------------------------------------------------------------------------
// FINISH.md P0-981 -- sign-out that ends the session on the SERVER
// ---------------------------------------------------------------------------
//
// `POST /api/v1/auth/logout` is registered twice in authapi/service.go and
// had ZERO callers in the desktop. Sign-out was `machine.dispatch(LOGOUT)`
// plus `resetAllStores()`: entirely local. The refresh token and the
// server-side auth.Session record both outlived it, until natural expiry --
// 24 hours for the session, longer for the refresh token. Somebody who
// signed out on a shared machine had stopped seeing their data and had not
// ended their session.
//
// WHY THIS IS A SECOND FUNCTION AND NOT A FLAG ON `logout`.
// `logout` is also the 401 force-logout handler: api-init.tsx installs it
// with `setOnUnauthorized(() => logout())`. Making that path POST would send
// a request with the credential the server has JUST REFUSED, whose 401 runs
// the unauthorized handler again -- a recursion, on the error path, in the
// renderer. A forced sign-out has nothing to revoke and must stay local; a
// sign-out the USER asked for has a live credential and must not.
// ---------------------------------------------------------------------------

/**
 * Drop the "signed out deliberately" record, because somebody has just signed
 * in. FINISH.md P0-1200.
 *
 * One function rather than the call repeated at each sign-in, so the failure is
 * described once. A failure is LOGGED and not returned: unlike a failed write
 * on the way out, it does not change what the user is looking at — they are
 * signed in — but it does mean this machine will show the signed-out screen on
 * its next launch, which is worth a line in the console when someone asks why.
 */
async function forgetDeliberateSignOut(): Promise<void> {
  if (await clearDeliberateSignOut()) return;
  console.warn(
    '[auth] Signed in, but the "signed out deliberately" record could not be cleared ' +
      '(FINISH.md P0-1200). This machine will show the signed-out screen on its next ' +
      'launch until "Sign back in on this computer" succeeds with a writable store.',
  );
}

/** What a user-initiated sign-out established. */
export interface SignOutOutcome {
  /**
   * True only when the server answered that it ended the session.
   *
   * False means the local session is gone but something may still be live on
   * the server. The caller SAYS so; it does not decide the difference does
   * not matter.
   */
  serverAcknowledged: boolean;
  error?: string;
  /**
   * True only when the "this owner signed out deliberately" record reached the
   * durable store — i.e. this sign-out will still be in force after a restart.
   *
   * FINISH.md P0-1200. False means the sign-out is real but lasts only as long
   * as this window, which IS the defect that item was filed for, and a caller
   * that cannot tell is a caller that will claim otherwise. Same rule as
   * `serverAcknowledged` above: the caller says so, it does not decide the
   * difference does not matter.
   */
  persisted: boolean;
}

// ---------------------------------------------------------------------------
// Electron IPC bridge type for auth operations
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// FINISH.md P0-162 -- what an unlock attempt established, as data
// ---------------------------------------------------------------------------
//
// The lock screen used to infer this by watching the `error` STRING change.
// Two consequences, both measured:
//
//   1. A slow backend produced `This operation was aborted`, and the screen
//      counted it as a failed attempt -- three armed a backoff, five signed the
//      user out. The user was punished for a question nobody answered.
//   2. Two wrong passwords in a row produce the SAME string, so the diff saw no
//      change and the counter did not move. Eight consecutive wrong passwords
//      were measured to produce zero backoff and zero forced sign-outs: the
//      AUTH-H02 rate limiter was inert against the only thing it exists to stop.
//
// `judged` is the fact the screen actually needs, carried rather than guessed.
// FINISH.md P3-1210. Declared in electron/preload/api.ts, beside every other
// shape that crosses this bridge, and re-exported here so existing importers
// of '@/hooks/useAuth' keep working. Before this, the same name was declared
// here with SEVEN members and in electron/main/ipc/auth.ts with SIX; the one
// that differed -- 'service-unavailable' -- is produced only by the direct
// fetch path a few hundred lines below, which is now said in the contract file
// rather than being discoverable by diffing two declarations nobody compared.
export type { UnlockFailureReason } from '../../../../electron/preload/api';
import type { UnlockFailureReason } from '../../../../electron/preload/api';

export interface UnlockOutcome {
  ok: boolean;
  /** True only when the backend itself accepted or rejected the password. */
  judged: boolean;
  reason?: UnlockFailureReason;
  /** The sentence to show the user, produced by the layer that observed it. */
  message?: string;
}

/**
 * What a silent local-owner sign-in established. FINISH.md P0-1760.
 *
 * This used to be `boolean`, and that is the whole of the defect. The main
 * process computes one of seven named reasons, logs it, and returns it across
 * the bridge; `loginLocal` threw it away and `page.tsx` rendered the sentence
 * written for `missing` -- "Trying again usually works once the server has
 * finished provisioning" -- for all of them. For a MALFORMED credential that
 * sentence is false and the Try again button beside it can never succeed,
 * which is [[P0-162]]'s defect one function away: a caller that can only read a
 * bit cannot tell "wait" from "this will never work".
 *
 * Exactly the same shape as UnlockOutcome above, for exactly the same reason.
 */
export type LocalSignInOutcome =
  | { ok: true }
  | {
      ok: false;
      /** Absent when the main process did not say -- an older build, or no bridge at all. */
      reason?: LocalSignInFailureReason;
      /** The sentence produced by the layer that observed the failure. */
      message?: string;
    };

interface AuthIPC {
  /** Send credentials to main process for authentication. Returns session on success. */
  login: (email: string, password: string) => Promise<{
    success: boolean;
    session?: { accessToken: string; refreshToken: string; userId: string; role: string; expiresAt: number; mfaRequired: boolean };
    error?: string;
  }>;
  /**
   * Sign in as this machine's owner using the credential the server provisions
   * on first run. Takes no arguments: the password stays in the main process.
   *
   * P0-1760: `reason` and `error` are OPTIONAL because a build older than this
   * change does not send them, and an absent reason must read as "not stated"
   * rather than as any particular one. Both have always crossed the bridge from
   * `auth:login-local`; nothing on this side declared them.
   */
  loginLocal: () => Promise<{
    success: boolean;
    session?: { accessToken: string; refreshToken: string; userId: string; role: string; expiresAt: number; mfaRequired: boolean };
    reason?: LocalSignInFailureReason;
    error?: string;
  }>;
  /**
   * Verify password for session unlock in main process.
   *
   * P0-162: `judged` says whether the BACKEND evaluated the password. It is
   * absent on builds older than this change, and `judged ?? false` below reads
   * that absence as "nothing was established", which is the safe direction: an
   * unknown outcome must not be counted as a wrong password.
   */
  verifyPassword: (password: string) => Promise<{
    success: boolean;
    judged?: boolean;
    reason?: UnlockFailureReason;
    error?: string;
  }>;
  /** Verify biometric authentication result with the server. */
  verifyBiometric: (challengeToken: string) => Promise<{ success: boolean; error?: string }>;
  /** Request token refresh from main process. */
  refreshToken: () => Promise<{
    success: boolean;
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
  }>;
  /** Retrieve stored tokens from secure storage. */
  getStoredTokens: () => Promise<{
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
  } | null>;
}

function getAuthIPC(): AuthIPC | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { rigrun?: { auth?: AuthIPC } };
  return win.rigrun?.auth ?? null;
}

// ---------------------------------------------------------------------------
// The auth machine -- ONE of them, owned by this module
// ---------------------------------------------------------------------------

/**
 * FINISH.md P3-37. `useAuth` used to build its machine with `useRef`, so every
 * component that called the hook got a PRIVATE state machine of its own. Only
 * the one inside `page.tsx` ever received LOGIN_SUCCESS, because that is the
 * only component that calls `login`/`loginLocal`. Every other holder observed a
 * machine permanently stuck in 'unauthenticated' and could not tell that from
 * a real signed-out session.
 *
 * That is not a hypothetical: `useSendMessage.ts:352` carries the comment
 * "SSE-AUTH FIX: Removed useAuth() -- it created a separate AuthStateMachine
 * that never received LOGIN_SUCCESS", i.e. the class was diagnosed once and
 * worked around in one file rather than fixed here. `api-init.tsx` installs
 * `setTokenAccessor(() => session?.accessToken ?? null)` from such a machine
 * into the same module-level global `page.tsx` writes, and only won or lost by
 * accident of effect ordering. Four more components -- the two context menus,
 * the account settings tab and the template editor -- still read session state
 * from private machines.
 *
 * One machine, module-scoped, is the fix. Everything downstream then agrees by
 * construction rather than by ordering.
 */
let sharedMachine: AuthStateMachine | null = null;

/**
 * The latest context, cached so it has a STABLE identity between transitions.
 * `AuthStateMachine.getContext()` allocates a fresh object on every call, which
 * `useSyncExternalStore` reads as "changed" and re-renders forever.
 */
let sharedSnapshot: AuthContext | null = null;

/**
 * The single pending token-refresh timer. It lives out here for the same reason
 * the machine does: with a shared machine EVERY mounted consumer of the hook
 * sees the authenticated context, so an in-hook timer would arm once per
 * consumer and fire N concurrent refreshes against the server.
 */
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleTokenRefresh(machine: AuthStateMachine, ctx: AuthContext): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (ctx.state !== 'authenticated' || !ctx.session) return;

  const { expiresAt } = ctx.session;
  if (expiresAt <= 0) return; // expiresAt not set -- skip auto-refresh

  // Refresh 60 seconds before expiry
  const delay = expiresAt - 60_000 - Date.now();
  if (delay <= 0) {
    machine.dispatch({ type: 'SESSION_EXPIRE' });
    return;
  }

  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    // AUTH-H01: TOKEN_REFRESH is the event the machine handles; the old
    // TOKEN_REFRESH_SUCCESS never existed.
    try {
      const authIPC = getAuthIPC();
      if (authIPC) {
        const result = await authIPC.refreshToken();
        if (result?.success && result.accessToken && result.refreshToken && result.expiresAt) {
          machine.dispatch({
            type: 'TOKEN_REFRESH',
            accessToken: result.accessToken,
            refreshToken: result.refreshToken,
            expiresAt: result.expiresAt,
          });
          return;
        }
      }
      machine.dispatch({ type: 'SESSION_EXPIRE' });
    } catch {
      machine.dispatch({ type: 'SESSION_EXPIRE' });
    }
  }, delay);
}

/**
 * The one AuthStateMachine in the renderer. Its side effects -- the CUI store
 * wipe and the refresh schedule -- are installed here, once, rather than in the
 * hook body where they would run once per mounted consumer.
 */
export function getSharedAuthMachine(): AuthStateMachine {
  if (sharedMachine) return sharedMachine;

  const machine = new AuthStateMachine('unauthenticated');
  sharedMachine = machine;
  sharedSnapshot = machine.getContext();

  let prevState = machine.getContext().state;
  machine.subscribe((newContext) => {
    // STORES-F-V2-01: When transitioning to unauthenticated (from any
    // authenticated state), wipe all stores to prevent CUI persistence.
    // This covers 401 force-logout and session expiry paths.
    if (newContext.state === 'unauthenticated' && prevState !== 'unauthenticated') {
      resetAllStores();
    }
    prevState = newContext.state;
    scheduleTokenRefresh(machine, newContext);
  });

  return machine;
}

/** The current auth context, with a stable identity between transitions. */
export function getSharedAuthSnapshot(): AuthContext {
  if (!sharedSnapshot) getSharedAuthMachine();
  return sharedSnapshot as AuthContext;
}

/**
 * Subscribe to the shared machine, refreshing the cached snapshot BEFORE the
 * subscriber is told. Doing it here rather than in one privileged listener means
 * the result does not depend on which listener the machine happens to call
 * first.
 */
export function subscribeToSharedAuth(onChange: () => void): () => void {
  return getSharedAuthMachine().subscribe((ctx) => {
    sharedSnapshot = ctx;
    onChange();
  });
}

/**
 * Test-only. Module state outlives a `cleanup()`, so a suite that signs in
 * would otherwise leak an authenticated session into the next case.
 */
export function __resetSharedAuthMachineForTests(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  sharedMachine = null;
  sharedSnapshot = null;
}

// ---------------------------------------------------------------------------
// Hook return type
// ---------------------------------------------------------------------------

interface UseAuthReturn {
  state: AuthState;
  session: AuthSession | null;
  error: string | null;
  login: (email: string, password: string) => void;
  /**
   * Attempt a silent sign-in as the local owner.
   *
   * P0-1760: returns WHAT HAPPENED, not whether it worked. The caller has to
   * choose a sentence and decide whether to offer a retry at all, and a boolean
   * leaves it with neither. `{ ok: true }` means a session was established;
   * otherwise `reason` names which of the seven failures it was, when the main
   * process said.
   */
  loginLocal: () => Promise<LocalSignInOutcome>;
  logout: () => void;
  /**
   * P0-981: end the session on the server, then locally. Always clears local
   * state -- a user who pressed Sign out must not stay signed in because the
   * network was down -- and reports whether the server confirmed.
   */
  signOut: () => Promise<SignOutOutcome>;
  submitMFA: (code: string) => void;
  lock: () => void;
  /**
   * P0-162: returns what the attempt established. The caller needs the outcome
   * to decide whether the attempt COUNTS, and a void-returning unlock left it
   * with nothing but a string to compare.
   */
  unlock: (password: string) => Promise<UnlockOutcome>;
  biometricUnlock: () => void;
}

/**
 * React hook wrapping AuthStateMachine.
 *
 * Provides reactive auth state, login/logout actions, MFA submission,
 * session lock/unlock, and automatic token refresh integration.
 *
 * AUTH-C01: Passwords are NEVER stored in the state machine context.
 *           Login and unlock send credentials directly to the main process
 *           via IPC and only dispatch success/failure events.
 */
export function useAuth(): UseAuthReturn {
  // P3-37: the machine is shared, not per-instance. `machine` is therefore a
  // module constant, which is why every `[machine]` dependency below is stable.
  const machine = getSharedAuthMachine();

  // useSyncExternalStore rather than useState + an effect: the machine is an
  // external store now, and this is the subscription React can tear correctly.
  // It also closes the window the effect version had, where a transition landing
  // between render and subscribe was missed.
  const context = useSyncExternalStore(
    subscribeToSharedAuth,
    getSharedAuthSnapshot,
    getSharedAuthSnapshot,
  );

  // Automatic token refresh is scheduled by the module-level owner above.

  // AUTH-C01: Password is NEVER dispatched to the state machine.
  // Instead, we send credentials directly to the main process via IPC,
  // and only dispatch LOGIN_SUCCESS or LOGIN_FAILURE afterwards.
  // Silent sign-in as the owner of this machine.
  //
  // The server provisions a credential on first run; the main process reads it
  // and performs the login, so nothing secret reaches here. This exists so that
  // authentication being ON does not mean a login form for a server running on
  // the user's own computer -- the absence of it is the reason authentication
  // was left off, and the API served real chat history to anyone who asked.
  //
  // Returns false rather than throwing when there is no local credential (a
  // server started with -no-auth, or one that has never run). That is an
  // ordinary state, not a failure, and the caller shows the sign-in form.
  const loginLocal = useCallback(async (): Promise<LocalSignInOutcome> => {
    const authIPC = getAuthIPC();
    if (!authIPC?.loginLocal) {
      // No bridge at all: a browser, not the Electron shell. NOT a credential
      // failure, and deliberately carries no `reason` -- P0-1639 is the row
      // about this path blaming a server that was never asked.
      return { ok: false };
    }

    // The call happens BEFORE any dispatch, so that a silent sign-in which does
    // not apply is a complete no-op. Dispatching LOGIN_START first and
    // LOGIN_FAILURE after would surface an error banner to someone who never
    // asked to log in -- on a -no-auth server, which is the common case, that
    // banner would be permanent and unactionable. It would also drive the
    // machine unauthenticated -> authenticating -> unauthenticated, and the
    // subscriber in this hook wipes every store on that last transition.
    //
    // LOGIN_SUCCESS is only accepted from 'authenticating', so the pair is
    // dispatched together once the session is actually in hand.
    try {
      const result = await authIPC.loginLocal();
      if (result.success && result.session) {
        // P0-1200. A machine credential that worked means this owner is signed
        // in, so the "signed out deliberately" record is no longer true.
        //
        // The automatic path is suppressed while that record stands
        // (page.tsx), so a success reaching here with a record in place can
        // only be a press of "Sign back in on this computer" -- a person, which
        // is the only thing entitled to clear it.
        await forgetDeliberateSignOut();

        // FINISH.md P0-1762, and it is the step the obvious fix does not have.
        //
        // `LOGIN_START` is accepted from 'unauthenticated' and 'session_expired'
        // ONLY (auth-state-machine.ts:101 and :327). From 'authenticated' it is
        // a no-op, and so is the `LOGIN_SUCCESS` that follows it, because that
        // one is only accepted from 'authenticating'. So re-establishing a
        // session while the machine still BELIEVES it is signed in -- which is
        // exactly the P0-1762 state, where the backend restarted under a window
        // holding a token signed by the dead process -- would fetch a perfectly
        // good new session and then silently discard it, leaving the stale
        // token in place and the user still one message away from a 401.
        //
        // Saying SESSION_EXPIRE first is not a workaround; it is the true
        // statement. The session HAS expired, by two independent mechanisms and
        // not the one this comment used to give (FINISH.md P1-2521, measured
        // against two real processes): `cmd/serve/main.go` mints a new RSA key
        // on every start, so no access token the previous process signed can be
        // verified -- AND the refresh token, which is an opaque random string
        // carrying no signature at all, is unknown to the new process because
        // `auth.NewRefreshTokenStore()` is an in-memory map that starts empty.
        // Neither half can be rescued by the other. The machine passes through
        // 'session_expired' for one dispatch and lands authenticated again with
        // the session actually in hand.
        if (machine.getContext().state === 'authenticated') {
          machine.dispatch({ type: 'SESSION_EXPIRE' });
        }

        machine.dispatch({ type: 'LOGIN_START', email: 'local-owner' });
        machine.dispatch({
          type: 'LOGIN_SUCCESS',
          accessToken: result.session.accessToken,
          refreshToken: result.session.refreshToken,
          userId: result.session.userId,
          role: result.session.role,
          expiresAt: result.session.expiresAt,
          mfaRequired: result.session.mfaRequired,
        });
        return { ok: true };
      }
      // P0-1760: carried, not collapsed. `reason` is whatever the main process
      // named -- 'missing', 'unreadable', 'malformed', 'incomplete',
      // 'rejected', 'timeout' or 'unreachable' -- and `message` is the sentence
      // it wrote, which already names the path and, when it is set, the
      // RIGRUN_DATA_DIR that chose it.
      return { ok: false, reason: result.reason, message: result.error };
    } catch (err) {
      // The bridge itself threw, which is not one of the seven and must not be
      // reported as any of them. No reason, so the caller says the least
      // confident thing it has.
      return {
        ok: false,
        message: err instanceof Error ? err.message : undefined,
      };
    }
  }, [machine]);

  const login = useCallback(
    async (email: string, password: string) => {
      // Transition to authenticating state (no password in event -- only email)
      machine.dispatch({ type: 'LOGIN_START', email });

      // AUTH-C01: Capture password in a local variable that we can null out
      // immediately after the IPC call completes. The password must never
      // persist beyond the IPC send boundary.
      let credential: string | null = password;

      try {
        const authIPC = getAuthIPC();
        if (!authIPC) {
          credential = null;
          // FINISH.md P0-1639. THIS SENTENCE USED TO BLAME THE SERVER FOR A
          // MISSING RUNTIME.
          //
          // It read "Authentication service unavailable", and it is reached
          // on exactly one condition: `getAuthIPC()` is null, which is true
          // for every page loaded in a browser rather than in the Electron
          // shell. Measured with the correct `local-owner` credential out of
          // the server's own local-credential.json: that sentence, and ZERO
          // network requests to any auth endpoint. The service it accused was
          // never asked. So a user reads "unavailable" and goes to check a
          // server that is fine, which is the most expensive kind of wrong
          // error message — one that is confident about the wrong component.
          //
          // The product already knows how to say this correctly one screen
          // away: the onboarding Engine step prints "Installing and starting
          // Ollama is something only the desktop app can do, so this step does
          // not apply here." Same fact, same voice.
          //
          // Distinct from P0-1629, which was the field type INSIDE Electron
          // and is fixed. Password sign-in crosses the preload bridge by
          // design (AUTH-C01: the credential must never travel through the
          // renderer's own network stack), so there is no browser path to
          // offer here and none is invented.
          machine.dispatch({
            type: 'LOGIN_FAILURE',
            error:
              'Signing in is something only the RigRun desktop app can do, because the '
              + 'password never leaves its shell. This page is open in a browser, so there '
              + 'is nothing here to sign in to.',
          });
          return;
        }

        // Send credentials directly to main process via IPC
        const result = await authIPC.login(email, credential);

        // AUTH-C01: Immediately clear the password reference after IPC send.
        // This is the earliest possible moment to release the credential.
        credential = null;

        if (result.success && result.session) {
          // P0-1200, the operator half. Someone typed a password and it was
          // accepted; whatever they chose last time, they have chosen this now.
          await forgetDeliberateSignOut();
          machine.dispatch({
            type: 'LOGIN_SUCCESS',
            accessToken: result.session.accessToken,
            refreshToken: result.session.refreshToken,
            userId: result.session.userId,
            role: result.session.role,
            expiresAt: result.session.expiresAt,
            mfaRequired: result.session.mfaRequired,
          });
        } else {
          machine.dispatch({
            type: 'LOGIN_FAILURE',
            error: result.error ?? 'Authentication failed',
          });
        }
      } catch (err) {
        credential = null;
        machine.dispatch({
          type: 'LOGIN_FAILURE',
          error: err instanceof Error ? err.message : 'Authentication failed',
        });
      }
    },
    [machine],
  );

  const logout = useCallback(() => {
    machine.dispatch({ type: 'LOGOUT' });
    // STORES-F-V2-01: Wipe all stores on logout to prevent CUI persistence
    resetAllStores();
  }, [machine]);

  // P0-981. The server call happens BEFORE the dispatch, because the dispatch
  // is what clears the access token this request has to carry.
  const signOut = useCallback(async (): Promise<SignOutOutcome> => {
    let serverAcknowledged = true;
    let error: string | undefined;
    try {
      await apiFetch('/auth/logout', { method: 'POST' });
    } catch (err) {
      serverAcknowledged = false;
      error = err instanceof Error ? err.message : String(err);
    }
    // FINISH.md P0-1200 -- THE THIRD LAYER. The server call and the signed-out
    // screen were both real, and a reload or a process restart signed the user
    // straight back in, because the only thing suppressing the silent
    // local-owner sign-in was a `useRef` that dies with the renderer.
    //
    // This is the DELIBERATE sign-out, which is why the record is written here
    // and not in `logout`. That distinction already exists for the reason given
    // at the top of this file: `logout` is the 401 force-logout handler, and a
    // session the SERVER ended is not a choice the user made. Persisting it
    // there would suppress auto-sign-in on a machine whose owner never asked
    // for that -- the opposite defect, and a worse one.
    const persisted = await rememberDeliberateSignOut();
    // Local teardown happens either way. Leaving the user signed in because
    // the server could not be reached would be the worse failure: they asked
    // to sign out of THIS device, and this device is the one thing we control.
    machine.dispatch({ type: 'LOGOUT' });
    resetAllStores();
    return { serverAcknowledged, error, persisted };
  }, [machine]);

  const submitMFA = useCallback(
    (code: string) => {
      machine.dispatch({ type: 'MFA_SUBMIT', code });
    },
    [machine],
  );

  // AUTH-H03: On lock, the state machine clears tokens from context.
  const lock = useCallback(() => {
    machine.dispatch({ type: 'SESSION_LOCK' });
  }, [machine]);

  // AUTH-C02 + AUTH-H03: Verify credentials via IPC, then dispatch
  // SESSION_UNLOCK_SUCCESS or SESSION_UNLOCK_FAILURE. Re-derive tokens
  // from secure storage on successful unlock.
  const unlock = useCallback(
    async (password: string): Promise<UnlockOutcome> => {
      // AUTH-C01: Capture password in a local variable for immediate clearing
      let credential: string | null = password;

      // P0-162: every exit from here reports BOTH the sentence and whether the
      // password was judged. `fail` exists so no branch can forget the second
      // half -- the old code had four exits and none of them carried it.
      const fail = (
        judged: boolean,
        reason: UnlockFailureReason,
        message: string,
      ): UnlockOutcome => {
        machine.dispatch({ type: 'SESSION_UNLOCK_FAILURE', error: message });
        return { ok: false, judged, reason, message };
      };

      try {
        const authIPC = getAuthIPC();
        if (!authIPC) {
          credential = null;
          return fail(
            false,
            'service-unavailable',
            'This build has no desktop authentication bridge, so your password ' +
              'could not be checked. Nothing was rejected.',
          );
        }

        // AUTH-C02: Verify password via IPC (main process checks against stored credential)
        const result = await authIPC.verifyPassword(credential);

        // AUTH-C01: Immediately clear the password reference after IPC send
        credential = null;

        if (!result.success) {
          // `judged ?? false`: an older main process does not send the flag,
          // and "I do not know whether it was judged" must not be counted as
          // "it was judged wrong".
          return fail(
            result.judged ?? false,
            result.reason ?? 'server-error',
            result.error ??
              'The unlock attempt failed without saying why. Your password was ' +
                'not necessarily rejected.',
          );
        }

        // AUTH-H03: Re-derive tokens from secure storage after successful verification
        const storedTokens = await authIPC.getStoredTokens();
        if (storedTokens) {
          // Transition to authenticated
          machine.dispatch({ type: 'SESSION_UNLOCK_SUCCESS' });
          // Re-populate tokens from secure storage
          machine.dispatch({
            type: 'TOKEN_REFRESH',
            accessToken: storedTokens.accessToken,
            refreshToken: storedTokens.refreshToken,
            expiresAt: storedTokens.expiresAt,
          });
          return { ok: true, judged: true };
        }

        // The password WAS correct -- the backend said so -- but the tokens it
        // just wrote cannot be read back. Forcing re-login is right; reporting
        // it as an unlock failure is not, so the outcome says what happened.
        machine.dispatch({ type: 'LOGOUT' });
        return {
          ok: false,
          judged: true,
          reason: 'storage-unavailable',
          message:
            'Your password was accepted, but the session could not be restored ' +
            'from secure storage. Signing in again.',
        };
      } catch (err) {
        credential = null;
        return fail(
          false,
          'service-unavailable',
          err instanceof Error
            ? `The unlock attempt did not complete: ${err.message}. Your password was not checked.`
            : 'The unlock attempt did not complete. Your password was not checked.',
        );
      }
    },
    [machine],
  );

  // AUTH-C02: Biometric unlock requires BOTH local biometric verification
  // AND server-side verification. The local biometric prompt confirms the user
  // is physically present; the server-side call validates the challenge token.
  const biometricUnlock = useCallback(async () => {
    try {
      const authIPC = getAuthIPC();
      if (!authIPC) {
        machine.dispatch({
          type: 'SESSION_UNLOCK_FAILURE',
          error: 'Biometric service unavailable',
        });
        return;
      }

      // Step 1: Local biometric verification (OS-level: Touch ID, Windows Hello, etc.)
      const win = window as unknown as { rigrun?: { biometric?: { authenticate: (reason: string) => Promise<boolean> } } };
      const biometric = win.rigrun?.biometric;

      if (!biometric) {
        machine.dispatch({
          type: 'SESSION_UNLOCK_FAILURE',
          error: 'Biometric authentication unavailable',
        });
        return;
      }

      const localVerified = await biometric.authenticate('Unlock RigRun session');

      if (!localVerified) {
        machine.dispatch({ type: 'BIOMETRIC_UNLOCK', verified: false });
        return;
      }

      // Step 2: Server-side biometric verification.
      // The main process verifyBiometric handler confirms the biometric challenge
      // with the backend server, preventing replay attacks and ensuring the
      // biometric result wasn't spoofed from the renderer process.
      const serverResult = await authIPC.verifyBiometric('biometric-unlock');

      if (!serverResult.success) {
        machine.dispatch({
          type: 'SESSION_UNLOCK_FAILURE',
          error: serverResult.error ?? 'Server-side biometric verification failed',
        });
        return;
      }

      // Both local and server verification passed
      machine.dispatch({ type: 'BIOMETRIC_UNLOCK', verified: true });

      // AUTH-H03: Re-derive tokens from secure storage after verified unlock
      const storedTokens = await authIPC.getStoredTokens();
      if (storedTokens) {
        machine.dispatch({
          type: 'TOKEN_REFRESH',
          accessToken: storedTokens.accessToken,
          refreshToken: storedTokens.refreshToken,
          expiresAt: storedTokens.expiresAt,
        });
      } else {
        // Tokens not available in secure storage -- force re-login
        machine.dispatch({ type: 'LOGOUT' });
      }
    } catch {
      machine.dispatch({
        type: 'SESSION_UNLOCK_FAILURE',
        error: 'Biometric authentication failed',
      });
    }
  }, [machine]);

  return {
    state: context.state,
    session: context.session,
    error: context.error,
    login,
    loginLocal,
    logout,
    signOut,
    submitMFA,
    lock,
    unlock,
    biometricUnlock,
  };
}
