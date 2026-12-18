// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AuthState, AuthEvent, AuthSession } from './types.js';

export interface AuthContext {
  state: AuthState;
  session: AuthSession | null;
  error: string | null;
  mfaToken: string | null;
}

export type AuthListener = (context: AuthContext) => void;

/**
 * Pure state machine for authentication flow.
 * No side effects -- transitions are synchronous and deterministic.
 */
export class AuthStateMachine {
  private context: AuthContext;
  private listeners: Set<AuthListener> = new Set();

  constructor(initialState: AuthState = 'unauthenticated') {
    this.context = {
      state: initialState,
      session: null,
      error: null,
      mfaToken: null,
    };
  }

  getState(): AuthState {
    return this.context.state;
  }

  getContext(): Readonly<AuthContext> {
    return { ...this.context };
  }

  subscribe(listener: AuthListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispatch(event: AuthEvent): void {
    const prev = this.context;
    this.context = this.transition(prev, event);

    if (this.context !== prev) {
      this.notify();
    }
  }

  private notify(): void {
    const snapshot = { ...this.context };
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private transition(ctx: AuthContext, event: AuthEvent): AuthContext {
    // LOGOUT from any state resets to unauthenticated
    if (event.type === 'LOGOUT') {
      return {
        state: 'unauthenticated',
        session: null,
        error: null,
        mfaToken: null,
      };
    }

    switch (ctx.state) {
      case 'unauthenticated':
        return this.fromUnauthenticated(ctx, event);
      case 'authenticating':
        return this.fromAuthenticating(ctx, event);
      case 'mfa_required':
        return this.fromMfaRequired(ctx, event);
      case 'mfa_enrolling':
        return this.fromMfaEnrolling(ctx, event);
      case 'authenticated':
        return this.fromAuthenticated(ctx, event);
      case 'session_locked':
        return this.fromSessionLocked(ctx, event);
      case 'session_expired':
        return this.fromSessionExpired(ctx, event);
      default:
        // F-25: Unknown states fail-safe to unauthenticated
        return {
          state: 'unauthenticated',
          session: null,
          error: `Unknown auth state: ${ctx.state}`,
          mfaToken: null,
        };
    }
  }

  private fromUnauthenticated(_ctx: AuthContext, event: AuthEvent): AuthContext {
    if (event.type === 'LOGIN_START') {
      // AUTH-C01: Build a completely clean context -- never spread previous
      // context which could carry stale session data or leaked fields.
      // Only the email is accepted from LOGIN_START (password is NEVER part of the event).
      return {
        state: 'authenticating',
        session: null,
        error: null,
        mfaToken: null,
      };
    }
    return _ctx;
  }

  private fromAuthenticating(ctx: AuthContext, event: AuthEvent): AuthContext {
    switch (event.type) {
      case 'LOGIN_SUCCESS':
        // F-19: Populate session from JWT claims; route to mfa_required if needed
        if (event.mfaRequired) {
          return {
            state: 'mfa_required',
            session: {
              accessToken: event.accessToken,
              refreshToken: event.refreshToken,
              expiresAt: event.expiresAt,
              userId: event.userId,
              role: event.role,
              mfaVerified: false,
            },
            error: null,
            mfaToken: null,
          };
        }
        return {
          state: 'authenticated',
          session: {
            accessToken: event.accessToken,
            refreshToken: event.refreshToken,
            expiresAt: event.expiresAt,
            userId: event.userId,
            role: event.role,
            mfaVerified: false,
          },
          error: null,
          mfaToken: null,
        };
      case 'MFA_REQUIRED':
        return {
          ...ctx,
          state: 'mfa_required',
          mfaToken: event.mfaToken,
          error: null,
        };
      case 'LOGIN_FAILURE':
        return {
          ...ctx,
          state: 'unauthenticated',
          error: event.error,
        };
      default:
        return ctx;
    }
  }

  private fromMfaRequired(ctx: AuthContext, event: AuthEvent): AuthContext {
    switch (event.type) {
      case 'MFA_SUBMIT':
        // Stays in mfa_required (caller handles async verification)
        return {
          ...ctx,
          error: null,
        };
      case 'MFA_SUCCESS':
        // F-20: Populate session with MFA-verified tokens from event payload
        return {
          ...ctx,
          state: 'authenticated',
          session: ctx.session
            ? {
                ...ctx.session,
                accessToken: event.accessToken,
                refreshToken: event.refreshToken,
                mfaVerified: true,
              }
            : null,
          error: null,
          mfaToken: null,
        };
      case 'MFA_FAILURE':
        return {
          ...ctx,
          state: 'mfa_required',
          error: event.error,
        };
      case 'MFA_ENROLL_START':
        return {
          ...ctx,
          state: 'mfa_enrolling',
          error: null,
        };
      default:
        return ctx;
    }
  }

  private fromMfaEnrolling(ctx: AuthContext, event: AuthEvent): AuthContext {
    if (event.type === 'MFA_ENROLL_COMPLETE') {
      // F-21: Transition to mfa_required to verify the enrolled device works
      return {
        ...ctx,
        state: 'mfa_required',
        error: null,
      };
    }
    return ctx;
  }

  private fromAuthenticated(ctx: AuthContext, event: AuthEvent): AuthContext {
    switch (event.type) {
      case 'SESSION_LOCK':
        // AUTH-H03: Clear ALL tokens from memory during session_locked state.
        // Only preserve userId and role (needed for lock screen display).
        // Tokens will be re-derived from secure storage on unlock.
        return {
          state: 'session_locked',
          session: ctx.session
            ? {
                accessToken: '',
                refreshToken: '',
                expiresAt: 0,
                userId: ctx.session.userId,
                role: ctx.session.role,
                mfaVerified: ctx.session.mfaVerified,
              }
            : null,
          error: null,
          mfaToken: null,
        };
      case 'SESSION_EXPIRE':
        return {
          ...ctx,
          state: 'session_expired',
          error: null,
        };
      case 'TOKEN_REFRESH':
        // F-24: Update expiresAt from the new token's claims
        return {
          ...ctx,
          session: ctx.session
            ? {
                ...ctx.session,
                accessToken: event.accessToken,
                refreshToken: event.refreshToken,
                expiresAt: event.expiresAt,
              }
            : null,
        };
      default:
        return ctx;
    }
  }

  private fromSessionLocked(ctx: AuthContext, event: AuthEvent): AuthContext {
    switch (event.type) {
      case 'SESSION_UNLOCK':
        // AUTH-C01/C02: SESSION_UNLOCK is intentionally a no-op in the state machine.
        // The caller (useAuth hook) MUST verify credentials via IPC first,
        // then dispatch SESSION_UNLOCK_SUCCESS or SESSION_UNLOCK_FAILURE.
        // This prevents bypass of credential verification.
        return ctx;
      case 'SESSION_UNLOCK_SUCCESS':
        // AUTH-C02 + AUTH-H03: Credential verification succeeded via IPC.
        // Tokens will be re-populated by the caller from secure storage.
        // Build clean authenticated context preserving only identity fields.
        //
        // SECURITY: Race window — the session transitions to `authenticated`
        // with empty tokens. The caller (useAuth hook) MUST immediately
        // dispatch a TOKEN_REFRESH event with re-derived tokens from secure
        // storage. Any API calls between this transition and TOKEN_REFRESH
        // will fail with 401 — callers should gate on accessToken !== ''.
        return {
          state: 'authenticated',
          session: ctx.session
            ? {
                accessToken: '',
                refreshToken: '',
                expiresAt: ctx.session.expiresAt,
                userId: ctx.session.userId,
                role: ctx.session.role,
                mfaVerified: ctx.session.mfaVerified,
              }
            : null,
          error: null,
          mfaToken: null,
        };
      case 'SESSION_UNLOCK_FAILURE':
        return {
          ...ctx,
          error: event.error,
        };
      case 'BIOMETRIC_UNLOCK':
        // AUTH-C02: Only transition if biometric verification was confirmed
        // by the server/main process (verified === true).
        if (!event.verified) {
          return {
            ...ctx,
            error: 'Biometric verification failed',
          };
        }
        // Build clean authenticated context -- same as SESSION_UNLOCK_SUCCESS
        return {
          state: 'authenticated',
          session: ctx.session
            ? {
                ...ctx.session,
              }
            : null,
          error: null,
          mfaToken: null,
        };
      default:
        return ctx;
    }
  }

  private fromSessionExpired(_ctx: AuthContext, event: AuthEvent): AuthContext {
    if (event.type === 'LOGIN_START') {
      // AUTH-C01: Build a completely clean context on re-login from expired state.
      // Never spread previous context which could carry stale tokens.
      return {
        state: 'authenticating',
        session: null,
        error: null,
        mfaToken: null,
      };
    }
    return _ctx;
  }
}
