// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-71(3) — the auth probe must tell 401 from unreachable.
//
// WHAT HAPPENED
// -------------
// `page.tsx` asked `GET /v1/desktop/config` whether authentication was on. Only
// `resp.ok` was inspected, and EVERY other outcome -- a 401, a 500, a refused
// connection, five timeouts in a row -- fell out of the loop into
// `setAuthRequired(false)`: "authentication is not required". `skipAuth` then
// made the entire LoginForm branch unreachable.
//
// The 401 case is not hypothetical, it is the DEFAULT once the backend stops
// being started with `-no-auth`: `/v1/desktop/config` is not in the server's
// `publicPaths` (go-server/internal/server/auth_middleware.go:44), so a server
// with auth on answers this probe with exactly the status the old code read as
// "no auth needed". A remote operator-run server -- the deployment onboarding
// recommends -- therefore rendered a shell with no way to sign in short of
// editing localStorage.
//
// Unreachable is a third thing again. It is UNKNOWN, and the standing rule is
// that unknown is not rendered as either success or refusal, so it keeps the
// sign-in form AND says why signing in may not work.
//
// SAFETY
// ------
// :8787 on this machine may be the developer's live backend. `fetch` is stubbed
// with a recorder; every URL is captured and answered locally or thrown. The
// final case asserts the recorder saw nothing it was not pointed at.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import Home from '../page';
import { __resetSharedAuthMachineForTests } from '@/hooks/useAuth';

let attempted: string[] = [];

type ProbeAnswer =
  | { kind: 'throw' }
  | { kind: 'status'; status: number }
  | { kind: 'config'; authEnabled: boolean };

function installProbeFetch(answer: ProbeAnswer) {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempted.push(url);

      if (!url.includes('/v1/desktop/config')) {
        // Nothing else in this file is under test, and nothing may leave jsdom.
        throw new Error(`network blocked in tests: ${url}`);
      }
      if (answer.kind === 'throw') throw new Error(`connection refused: ${url}`);
      if (answer.kind === 'status') {
        return new Response('{}', { status: answer.status });
      }
      return new Response(JSON.stringify({ auth_enabled: answer.authEnabled }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

/** jsdom ships no matchMedia; the theme code in the real tree calls it. */
function installMatchMedia() {
  if (typeof window.matchMedia === 'function') return;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

function resetWorld() {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  __resetSharedAuthMachineForTests();
}

/**
 * Is the sign-in form on screen? Queried by the password input rather than by
 * label text, because /password/i also matches the "Forgot Password?" button.
 */
function signInFormPresent(): boolean {
  return document.querySelector('input[type="password"]') !== null;
}

/** Past the wizard, so the auth gate is what renders. */
function markOnboarded() {
  localStorage.setItem('rigrun_onboarding_completed', 'true');
}

describe('the auth probe distinguishes refusal from silence (P0-71)', () => {
  beforeEach(() => {
    resetWorld();
    installMatchMedia();
    markOnboarded();
    vi.useRealTimers();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  it('treats a 401 from the probe as "authentication IS required" and shows the sign-in form', async () => {
    // The state every install lands in the moment `-no-auth` is removed.
    installProbeFetch({ kind: 'status', status: 401 });
    render(<Home />);

    // THE finding. `resp.ok` is false for a 401, so the old code fell through to
    // setAuthRequired(false) and this form was unreachable.
    await waitFor(() => expect(signInFormPresent()).toBe(true), { timeout: 4000 });

    // ...and it STAYS. The form is also what renders while the probe is still
    // in flight, so a snapshot taken early proves nothing: the pre-fix code
    // burned five one-second attempts and only THEN set authRequired=false and
    // tore the form down. Six seconds is past that window.
    await new Promise((r) => setTimeout(r, 6000));
    expect(signInFormPresent(), 'a 401 must SETTLE on "sign-in required"').toBe(true);

    // The probe stopped at the first 401 rather than retrying a definitive
    // answer four more times.
    expect(attempted.filter((u) => u.includes('/v1/desktop/config'))).toHaveLength(1);

    // ...and it did NOT decide the backend was down. That message belongs to a
    // different failure and would send the user to restart a healthy server.
    expect(screen.queryByText(/Could not reach the backend/i)).toBeNull();
  }, 20000);

  it('says so, and still offers sign-in, when the probe cannot reach anything', async () => {
    installProbeFetch({ kind: 'throw' });
    render(<Home />);

    // Unknown, named as unknown. The old code rendered this state as
    // "no authentication required" and dropped the user into a dead shell.
    await waitFor(() => expect(screen.queryByText(/Could not reach the backend/i)).not.toBeNull(), {
      timeout: 15000,
    });
    expect(signInFormPresent()).toBe(true);
  }, 20000);

  it('skips sign-in only when the backend explicitly says auth_enabled: false', async () => {
    installProbeFetch({ kind: 'config', authEnabled: false });
    render(<Home />);

    // The form renders while the probe is in flight, so this is a real
    // transition and not a vacuous "was never there".
    await waitFor(() => expect(attempted.length).toBeGreaterThan(0), { timeout: 4000 });
    await waitFor(() => expect(signInFormPresent()).toBe(false), { timeout: 4000 });
    expect(screen.queryByText(/Could not reach the backend/i)).toBeNull();
  });

  it('probed only the configured backend, and never the developer port', async () => {
    installProbeFetch({ kind: 'status', status: 401 });
    render(<Home />);
    await waitFor(() => expect(attempted.length).toBeGreaterThan(0), { timeout: 4000 });

    // Browser mode with nothing configured means SAME ORIGIN, i.e. a relative
    // path -- see the P0-61 note in apps/desktop/src/lib/api.ts.
    expect(attempted.filter((u) => u.includes('8787'))).toEqual([]);
    expect(attempted.filter((u) => /^[a-z]+:\/\//i.test(u))).toEqual([]);
  });
});
