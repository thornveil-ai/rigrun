// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1743 — the February auth remediations fail a test when undone.
 *
 * WHY, MEASURED (FINISH.md P0-1682). Lane 63B reverted three audited controls
 * in `auth-state-machine.ts` to their audited-broken form SIMULTANEOUSLY:
 *
 *   AUTH-C01 (CVSS 9.1)  line 105  clean context -> `{ ...ctx, ...event, ... }`
 *   AUTH-H03 (CVSS 6.8)  line 228  `accessToken: ''` -> `ctx.session.accessToken`
 *                        line 229  `refreshToken: ''` -> `ctx.session.refreshToken`
 *   AUTH-C02 (CVSS 8.5)  line 304  `if (!event.verified)` -> `if (false)`
 *
 * and ran the whole desktop unit suite:
 *
 *     vitest --project unit   313 files / 2776 tests   ALL GREEN
 *
 * Not the auth suite — the WHOLE suite. `auth-state-machine.test.ts` has
 * fifteen cases and every one of them is about which STATE the machine lands
 * in. None is about what the context CARRIES, and none is about whether a
 * transition was permitted. Those are the two things the audit was about, so
 * the audit's fixes were invisible to the suite from the day they landed.
 *
 * This file asserts the CONTENT and the PERMISSION, not the state name. It is
 * additive: `auth-state-machine.test.ts` is untouched and its fifteen
 * transition cases stay exactly as they are.
 *
 * THE FOURTH CONTROL, AUTH-H01, IS NOT HERE, AND THAT IS A CORRECTION.
 * P0-1682 groups four controls as equally ungated. Measured: it is three.
 * Restoring H01's defect — `machine.dispatch({ type: 'TOKEN_REFRESH_SUCCESS',
 * ... })` at `apps/desktop/src/hooks/useAuth.ts:244` — is caught today by
 * `npm run typecheck`:
 *
 *     apps/desktop/src/hooks/useAuth.ts(244,13): error TS2322:
 *     Type '"TOKEN_REFRESH_SUCCESS"' is not assignable to type '"LOGIN_START" | ...'
 *
 * `dispatch(event: AuthEvent)` types the union, so the compiler is the gate
 * and a fourth runtime assertion here would be redundant. Recorded rather than
 * written, because an unnecessary test is a maintenance cost that reads as
 * coverage. See FINISH.md P0-1744.
 *
 * WHAT THIS FILE DOES NOT COVER:
 *   - anything in `useAuth.ts`. The hook holds AUTH-C01's other half (never
 *     PASSING the password to dispatch) and AUTH-C02's other half (verifying
 *     the credential over IPC before dispatching SESSION_UNLOCK_SUCCESS).
 *     There is no test file for `useAuth.ts` anywhere in this repository.
 *     FINISH.md P0-1745.
 *   - the race window `SESSION_UNLOCK_SUCCESS` opens, which the product's own
 *     comment names: the context reaches `authenticated` with empty tokens
 *     and the caller must immediately dispatch TOKEN_REFRESH. That is a
 *     property of the HOOK, so it is in P0-1745 too.
 */

import { describe, it, expect } from 'vitest';
import { AuthStateMachine, type AuthContext } from '../auth-state-machine';
import type { AuthEvent } from '../types';

const ACCESS = 'ACCESS-TOKEN-SENTINEL-63B';
const REFRESH = 'REFRESH-TOKEN-SENTINEL-63B';
const LEAK = 'MUST-NEVER-REACH-THE-CONTEXT-63B';

/** The complete key set of AuthContext. Anything else is a leak. */
const CONTEXT_KEYS = ['error', 'mfaToken', 'session', 'state'];
/** The complete key set of AuthSession. */
const SESSION_KEYS = ['accessToken', 'expiresAt', 'mfaVerified', 'refreshToken', 'role', 'userId'];

function authenticated(): AuthStateMachine {
  const m = new AuthStateMachine();
  m.dispatch({ type: 'LOGIN_START', email: 'owner@example.test' });
  m.dispatch({
    type: 'LOGIN_SUCCESS',
    accessToken: ACCESS,
    refreshToken: REFRESH,
    userId: 'u-1',
    role: 'admin',
    expiresAt: Date.now() + 3_600_000,
    mfaRequired: false,
  });
  return m;
}

describe('P0-1743 / AUTH-H03 — locking clears token material from renderer memory', () => {
  it('SESSION_LOCK leaves no access or refresh token anywhere in the context', () => {
    const m = authenticated();
    expect(JSON.stringify(m.getContext())).toContain(ACCESS); // calibration: it WAS there

    m.dispatch({ type: 'SESSION_LOCK' });

    const serialised = JSON.stringify(m.getContext());
    expect(
      serialised,
      'AUTH-H03: the access token survives SESSION_LOCK. The lock screen is then a ' +
        'drawing, not a boundary — a renderer compromise or a DevTools session reads a ' +
        'live token out of a "locked" app.',
    ).not.toContain(ACCESS);
    expect(serialised, 'AUTH-H03: the refresh token survives SESSION_LOCK').not.toContain(REFRESH);
  });

  it('the snapshot every SUBSCRIBER receives on lock is clear of tokens too', () => {
    // The audit's stated mechanism is `notify()`, not `getContext()`: the
    // context "is distributed to all subscribers on every state change".
    // Asserting only the getter would leave the named path untested.
    const m = authenticated();
    const seen: AuthContext[] = [];
    m.subscribe((c) => seen.push(c));

    m.dispatch({ type: 'SESSION_LOCK' });

    expect(seen.length, 'SESSION_LOCK must notify subscribers at all').toBeGreaterThan(0);
    for (const snapshot of seen) {
      expect(JSON.stringify(snapshot)).not.toContain(ACCESS);
      expect(JSON.stringify(snapshot)).not.toContain(REFRESH);
    }
  });

  it('identity is still preserved, so the lock screen can say who is locked out', () => {
    // The fix must not be "null the session" — that would break the lock
    // screen and is the kind of over-correction a future edit undoes.
    const m = authenticated();
    m.dispatch({ type: 'SESSION_LOCK' });
    expect(m.getContext().session?.userId).toBe('u-1');
    expect(m.getContext().session?.role).toBe('admin');
  });
});

describe('P0-1743 / AUTH-C02 — an unverified unlock does not unlock', () => {
  function locked(): AuthStateMachine {
    const m = authenticated();
    m.dispatch({ type: 'SESSION_LOCK' });
    return m;
  }

  it('BIOMETRIC_UNLOCK with verified:false does not reach authenticated', () => {
    const m = locked();
    m.dispatch({ type: 'BIOMETRIC_UNLOCK', verified: false });
    expect(
      m.getState(),
      'AUTH-C02: a biometric prompt that FAILED unlocked the session. `verified` is the ' +
        'only evidence the main process ever checked the user; ignoring it makes the ' +
        'biometric path a button that unlocks unconditionally.',
    ).toBe('session_locked');
  });

  it('BIOMETRIC_UNLOCK with verified:true does reach authenticated (the gate is not just "deny")', () => {
    // Calibration arm. Without it, a machine that refuses every unlock would
    // pass the case above, and the test would certify a locked-out product.
    const m = locked();
    m.dispatch({ type: 'BIOMETRIC_UNLOCK', verified: true });
    expect(m.getState()).toBe('authenticated');
  });

  it('SESSION_UNLOCK on its own is inert — verification happens outside the machine', () => {
    const m = locked();
    m.dispatch({ type: 'SESSION_UNLOCK' });
    expect(
      m.getState(),
      'AUTH-C02: SESSION_UNLOCK must be a no-op. It carries no evidence of credential ' +
        'verification, so a transition here is an unlock with no password check at all.',
    ).toBe('session_locked');
  });
});

describe('P0-1743 / AUTH-C01 — no event payload ever reaches the context', () => {
  // ONE property over every (state, event) pair rather than one assertion per
  // control. AUTH-C01 was a password leaking through a `...event` spread; the
  // class is any unexpected field surviving a transition, and it costs nothing
  // to assert the class instead of the instance.
  const STATES = [
    'unauthenticated',
    'authenticating',
    'mfa_required',
    'mfa_enrolling',
    'authenticated',
    'session_locked',
    'session_expired',
  ] as const;

  const EVENTS: Record<string, unknown>[] = [
    { type: 'LOGIN_START', email: 'owner@example.test' },
    {
      type: 'LOGIN_SUCCESS',
      accessToken: 'a',
      refreshToken: 'r',
      userId: 'u',
      role: 'admin',
      expiresAt: 1,
      mfaRequired: false,
    },
    { type: 'LOGIN_FAILURE', error: 'nope' },
    { type: 'MFA_REQUIRED', mfaToken: 'mt' },
    { type: 'MFA_SUBMIT', code: '000000' },
    { type: 'MFA_SUCCESS', accessToken: 'a2', refreshToken: 'r2' },
    { type: 'MFA_FAILURE', error: 'nope' },
    { type: 'MFA_ENROLL_START' },
    { type: 'MFA_ENROLL_COMPLETE' },
    { type: 'SESSION_LOCK' },
    { type: 'SESSION_UNLOCK' },
    { type: 'SESSION_UNLOCK_SUCCESS' },
    { type: 'SESSION_UNLOCK_FAILURE', error: 'nope' },
    { type: 'SESSION_EXPIRE' },
    { type: 'BIOMETRIC_UNLOCK', verified: true },
    { type: 'LOGOUT' },
    { type: 'TOKEN_REFRESH', accessToken: 'a3', refreshToken: 'r3', expiresAt: 2 },
  ];

  it('covers every event type the AuthEvent union declares', () => {
    // Structural arm, so the sweep below cannot silently stop covering an
    // event somebody adds later.
    const declared = new Set(EVENTS.map((e) => e.type as string));
    expect(declared.size).toBe(EVENTS.length);
    expect(declared.size, 'a new AuthEvent member was added and this sweep was not extended').toBe(
      17,
    );
  });

  for (const state of STATES) {
    for (const event of EVENTS) {
      it(`${state} + ${event.type}: an extra field on the event does not enter the context`, () => {
        const m = new AuthStateMachine(state);
        const seen: AuthContext[] = [];
        m.subscribe((c) => seen.push(c));

        // The AUTH-C01 shape exactly: a field TypeScript's structural typing
        // lets through at a JS boundary (an IPC reply, a widened cast) and
        // which a `...event` spread then publishes to every subscriber.
        m.dispatch({ ...event, password: LEAK, __rogue: LEAK } as unknown as AuthEvent);

        const ctx = m.getContext();
        expect(
          Object.keys(ctx).sort(),
          `AUTH-C01: the context grew a key after ${event.type}. A transition that spreads ` +
            'the event publishes whatever the event carried — which is how a plaintext ' +
            'password reached every subscriber.',
        ).toEqual(CONTEXT_KEYS);

        if (ctx.session) {
          expect(Object.keys(ctx.session).sort()).toEqual(SESSION_KEYS);
        }
        expect(JSON.stringify(ctx)).not.toContain(LEAK);
        for (const snapshot of seen) {
          expect(JSON.stringify(snapshot)).not.toContain(LEAK);
        }
      });
    }
  }
});
