// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from 'vitest';
import { AuthStateMachine } from '../auth-state-machine';
import type { AuthState } from '../types';

describe('AuthStateMachine', () => {
  it('starts in unauthenticated state', () => {
    const sm = new AuthStateMachine();
    expect(sm.getState()).toBe('unauthenticated');
  });

  it('accepts custom initial state', () => {
    const sm = new AuthStateMachine('authenticated');
    expect(sm.getState()).toBe('authenticated');
  });

  it('transitions unauthenticated → authenticating on LOGIN_START', () => {
    const sm = new AuthStateMachine();
    sm.dispatch({ type: 'LOGIN_START', email: 'user@example.com' });
    expect(sm.getState()).toBe('authenticating');
  });

  it('transitions authenticating → authenticated on LOGIN_SUCCESS (no MFA)', () => {
    const sm = new AuthStateMachine('authenticating');
    sm.dispatch({
      type: 'LOGIN_SUCCESS',
      accessToken: 'tok', refreshToken: 'ref',
      userId: 'u1', role: 'user',
      expiresAt: Date.now() + 3600_000,
      mfaRequired: false,
    });
    expect(sm.getState()).toBe('authenticated');
  });

  it('transitions authenticating → mfa_required on LOGIN_SUCCESS (MFA required)', () => {
    const sm = new AuthStateMachine('authenticating');
    sm.dispatch({
      type: 'LOGIN_SUCCESS',
      accessToken: 'tok', refreshToken: 'ref',
      userId: 'u1', role: 'user',
      expiresAt: Date.now() + 3600_000,
      mfaRequired: true,
    });
    expect(sm.getState()).toBe('mfa_required');
  });

  it('transitions authenticating → unauthenticated on LOGIN_FAILURE', () => {
    const sm = new AuthStateMachine('authenticating');
    sm.dispatch({ type: 'LOGIN_FAILURE', error: 'bad credentials' });
    expect(sm.getState()).toBe('unauthenticated');
    expect(sm.getContext().error).toBe('bad credentials');
  });

  it('transitions authenticated → session_locked on SESSION_LOCK', () => {
    const sm = new AuthStateMachine('authenticated');
    sm.dispatch({ type: 'SESSION_LOCK' });
    expect(sm.getState()).toBe('session_locked');
  });

  it('transitions session_locked → authenticated on SESSION_UNLOCK_SUCCESS', () => {
    const sm = new AuthStateMachine('session_locked');
    sm.dispatch({ type: 'SESSION_UNLOCK_SUCCESS' });
    expect(sm.getState()).toBe('authenticated');
  });

  it('transitions authenticated → unauthenticated on LOGOUT', () => {
    const sm = new AuthStateMachine('authenticated');
    sm.dispatch({ type: 'LOGOUT' });
    expect(sm.getState()).toBe('unauthenticated');
    expect(sm.getContext().session).toBeNull();
  });

  it('transitions authenticated → session_expired on SESSION_EXPIRE', () => {
    const sm = new AuthStateMachine('authenticated');
    sm.dispatch({ type: 'SESSION_EXPIRE' });
    expect(sm.getState()).toBe('session_expired');
  });

  it('notifies subscribers on state change', () => {
    const sm = new AuthStateMachine();
    const listener = vi.fn();
    sm.subscribe(listener);
    sm.dispatch({ type: 'LOGIN_START', email: 'u@x.com' });
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0].state).toBe('authenticating');
  });

  it('unsubscribe stops notifications', () => {
    const sm = new AuthStateMachine();
    const listener = vi.fn();
    const unsub = sm.subscribe(listener);
    unsub();
    sm.dispatch({ type: 'LOGIN_START', email: 'u@x.com' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('getContext returns a snapshot (not live reference)', () => {
    const sm = new AuthStateMachine();
    const ctx1 = sm.getContext();
    sm.dispatch({ type: 'LOGIN_START', email: 'u@x.com' });
    const ctx2 = sm.getContext();
    expect(ctx1.state).toBe('unauthenticated');
    expect(ctx2.state).toBe('authenticating');
  });

  it('TOKEN_REFRESH updates session tokens while authenticated', () => {
    const sm = new AuthStateMachine('authenticated');
    sm.dispatch({
      type: 'TOKEN_REFRESH',
      accessToken: 'new-tok',
      refreshToken: 'new-ref',
      expiresAt: Date.now() + 7200_000,
    });
    expect(sm.getState()).toBe('authenticated');
  });
});
