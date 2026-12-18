// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useSyncExternalStore, type ReactElement } from 'react';
import { useTranslation } from '@/lib/use-translation';

/**
 * FINISH.md P0-1640 — skipping the gate is not passing it.
 *
 * WHAT WAS ON SCREEN, AND WHAT WAS TRUE
 * -------------------------------------
 * `page.tsx` computes `isDevBrowser` — a browser with no Electron IPC, built
 * in development — and folds it into `skipAuth`. `skipAuth` suppresses the
 * sign-in FORM. It obtains no session. Every branch that would otherwise have
 * explained the state (the backend-starting screen, the local-owner gate, the
 * login form itself) is guarded by `!skipAuth`, so all three are skipped too
 * and the final `state === 'authenticated'` return renders — for a renderer
 * whose auth state is `unauthenticated`.
 *
 * The result is a complete, unmarked RigRun: greeting, suggestion chips,
 * composer, a model picker reading 'Auto'. Behind it, 48 console errors
 * recording that conversations, folders, local models, cloud models, routing
 * config, health and /v1/models all answered 401. Nothing on screen said so,
 * and this is the surface every `next dev` harness in this repository
 * measures — which makes it a vacuous-pass generator by construction.
 *
 * WHY A MARK RATHER THAN DELETING `isDevBrowser`
 * ----------------------------------------------
 * Deleting it is the right eventual fix and it is not a one-line change: the
 * Playwright suite seeds a bearer token into localStorage
 * (`e2e/helpers/authenticated-route.ts`) but never drives the auth state
 * machine, so every spec would meet the sign-in form on the first navigation.
 * That migration is filed separately. This closes the half that is a lie
 * rather than a convenience: the surface now states what it is.
 *
 * WHY IT DOES NOT FIRE FOR `auth_enabled: false`
 * ----------------------------------------------
 * The other half of `skipAuth` is `authProbe.status === 'not-required'`, which
 * is a POSITIVE statement from a running server that authentication is off.
 * That is a real deployment, not a bypass, and marking it would be the
 * `"Ready"` mistake in the other direction (P0-1650). Only the dev-browser
 * branch is marked.
 *
 * CONSTRUCTION NOTES
 * ------------------
 * - `position: fixed` + `pointer-events: none`, so it adds no layout shift and
 *   intercepts no click. A DOM-querying harness is unaffected; a person, and
 *   any judgement lane that looks at a screenshot, cannot miss it.
 * - No controls. It cannot be dismissed, and `qa-dead-controls` has nothing to
 *   find in it.
 * - The credential clause is computed rather than assumed, because the two
 *   cases behave completely differently and both arrive here: a raw `next dev`
 *   tab has no token and 401s on everything, while a Playwright spec that
 *   called `seedAuthToken()` sends a Bearer header and mostly succeeds. A
 *   banner that said "every call will fail" in the second case would be its
 *   own small vacuous claim.
 */

/** The localStorage key `getToken()` falls back to outside Electron. */
const FALLBACK_TOKEN_KEY = 'rigrun_backend_bearer_token';

/**
 * True when this render is the dev-browser bypass: a browser with no Electron
 * preload, in a development build.
 *
 * Exported and used by `page.tsx` for `isDevBrowser` itself, so the banner and
 * the bypass cannot drift apart into two predicates that disagree — the
 * defect class this repository has filed a dozen times. One predicate, two
 * readers.
 */
export function isDevBrowserBypass(): boolean {
  return (
    typeof window !== 'undefined' &&
    !('rigrun' in window) &&
    process.env.NODE_ENV === 'development'
  );
}

/**
 * There is nothing to subscribe to: a seeded token is written by a harness
 * before the app loads and does not change under it. Returning a no-op
 * unsubscribe is the honest shape -- a `storage` listener would imply this
 * banner tracks a value that moves, and it does not.
 */
function subscribeToNothing(): () => void {
  return () => {};
}

/** Whether a harness seeded a bearer token. A browser that refuses
 *  localStorage cannot have one, so the refusal answers the question. */
function readSeededToken(): boolean {
  try {
    return !!window.localStorage.getItem(FALLBACK_TOKEN_KEY);
  } catch {
    return false;
  }
}

export function DevAuthBypassBanner({ authState }: { authState: string }): ReactElement | null {
  const { t } = useTranslation('common');
  // Read on the client only. Rendering this on the server and then again on the
  // client with a different answer is a hydration mismatch, and a warning in
  // the console is the last place this particular message should end up.
  // `useSyncExternalStore`, not `useEffect` + `setState`.
  //
  // The requirement is a CLIENT-ONLY read that does not produce a hydration
  // mismatch, and the effect-then-set shape is the old way of spelling it --
  // it renders once with a value it knows is wrong, then corrects it, which is
  // what `react-hooks/set-state-in-effect` is pointing at. This hook takes a
  // server snapshot and a client snapshot as separate arguments, so the wrong
  // value is never rendered and there is no second pass to schedule.
  const token = useSyncExternalStore(subscribeToNothing, readSeededToken, () => null);

  if (!isDevBrowserBypass()) return null;
  // An actual session outranks everything here: nothing was bypassed.
  if (authState === 'authenticated') return null;

  return (
    <div
      data-testid="dev-auth-bypass-banner"
      role="status"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 2147483647,
        pointerEvents: 'none',
        padding: '4px 12px',
        // Tokens on both sides. The first draft used literal hex, on the
        // reasoning that a deliberately jarring non-brand colour is harder to
        // mistake for product chrome — and `literal-colour-pairs` (P3-15)
        // caught it, correctly: a literal pair is theme-blind, so the contrast
        // test structurally cannot check it, and a warning nobody can read in
        // one theme is a warning that is not there. `--c-danger` is already
        // distinct from every brand surface, and it follows the theme.
        backgroundColor: 'var(--c-danger)',
        color: 'var(--c-bg-primary)',
        fontFamily: 'var(--font-jetbrains-mono), ui-monospace, monospace',
        fontSize: '11px',
        lineHeight: 1.5,
        letterSpacing: '0.02em',
        textAlign: 'center',
        borderBottom: '1px solid var(--c-danger-hover)',
      }}
    >
      {t('devBypass.gateSkipped', { state: authState })}{' '}
      {token === null
        ? t('devBypass.credentialUnknown')
        : token
          ? t('devBypass.credentialSeeded')
          : t('devBypass.credentialAbsent')}
    </div>
  );
}
