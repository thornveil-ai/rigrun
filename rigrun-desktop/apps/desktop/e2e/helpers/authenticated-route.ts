// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Page, Route } from '@playwright/test';

/**
 * Everything Playwright's `page.route` accepts as a matcher. The predicate form
 * is not decoration: helpers/chat-backend.ts matches on `url.pathname`, and a
 * helper that only took a glob would have quietly left that whole family of
 * mocks -- the main chat turn -- outside this rule.
 */
export type RouteMatcher = string | RegExp | ((url: URL) => boolean);

// ---------------------------------------------------------------------------
// FINISH.md P0-251 — A MOCK REFUSES WHAT THE SERVER REFUSES
//
// THE MEASUREMENT THAT OPENED THIS
// --------------------------------
// 85 route registrations across this directory, counted from HEAD's tree
// (`grep -oE '\b[A-Za-z_$][A-Za-z0-9_$]*\.route\(' `, 88 raw hits minus 3 that
// are the words "page.route()" inside a file header). Exactly ONE of them
// looked at the Authorization header — the `/v1/files/**` mock that P0-241 had
// already had to fix, for exactly this reason. The rest answered 200 to any
// caller, including a caller sending no credential at all.
//
// That is not a cosmetic gap. Every RigRun route except the handful named in
// `publicPaths` (go-server/internal/server/auth_middleware.go:48) is behind the
// JWT middleware, so the real server answers 401 to an unauthenticated
// `/v1/models`, `/v1/conversations`, `/v1/tools`, `/v1/memory/*`,
// `/v1/projects`, `/v1/research/**` or `/v1/imagegen/**`. A mock that answers
// 200 to the same request certifies an unauthenticated client as working —
// which is precisely what happened in P0-241: the suite was green while the
// product's image rendering was broken by a missing Bearer token, and the
// cheap instrument that was proposed to catch it ("assert every visible <img>
// has naturalWidth > 0") would have PASSED the bug and FAILED the fix.
//
// THIS IS THE PACKAGED-SMOKE LESSON, ONE LAYER IN
// ----------------------------------------------
// Waves 37.5–45 established that unit-green proves nothing about the packaged
// app. This establishes the sibling: e2e-green proves nothing when the mock is
// more permissive than the server. The fix is not "check auth in the one mock
// that bit us" — it is to make the permissive shape unwritable, which is what
// `routeAuthenticated` plus the gate in
// `src/lib/__tests__/p0-251-e2e-mock-auth.test.ts` do together.
//
// WHY WRAP AT THE REGISTRATION SITE RATHER THAN AT EACH `route.fulfill`
// --------------------------------------------------------------------
// Several of these handlers branch on the URL and fulfil in three or four
// places (feature-imagegen.spec.ts's `/v1/imagegen/**` is one). Editing every
// fulfil means 100+ edits and one missed branch is a silent hole. Wrapping the
// registration is one edit per mock and leaves the handler body byte-identical,
// so the auth decision cannot be forgotten in a branch.
// ---------------------------------------------------------------------------

/**
 * The 401 the Go server actually sends. Copied from
 * `go-server/internal/httputil` problem+json shape and from the string in
 * `auth_middleware.go`, so a client that reads `detail` sees what it would see
 * in production rather than a placeholder.
 */
export const UNAUTHENTICATED_PROBLEM = {
  type: 'urn:rigrun:error:authentication:missing',
  title: 'Authentication Required',
  status: 401,
  detail:
    'No authentication credentials provided. Include a Bearer token in the Authorization header.',
} as const;

/**
 * Seed the bearer token the renderer sends on every backend request.
 *
 * In the packaged app this comes from the local-owner login. In a plain browser
 * `getToken()` (apps/desktop/src/lib/api.ts:705) falls back to this exact
 * localStorage key, which is why seeding it here makes `apiFetch` attach an
 * `Authorization: Bearer …` header for the rest of the run.
 *
 * A spec that uses `routeAuthenticated` and does NOT call this gets 401s — and
 * that is correct, not a bug in the helper: it is the state the product is in
 * for an unauthenticated user, and the whole point of P0-251 is that the suite
 * should be able to tell the difference.
 */
export async function seedBearerToken(page: Page, token = 'e2e-bearer-token'): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('rigrun_backend_bearer_token', t);
  }, token);
}

/**
 * Register a route mock that refuses an unauthenticated request the way the
 * server does, then hands the request to `handler`.
 *
 * Use this for every backend route EXCEPT the ones in `publicPaths`. For those,
 * use `routePublic`, which says so out loud.
 */
export async function routeAuthenticated(
  page: Page,
  pattern: RouteMatcher,
  handler: (route: Route) => unknown,
): Promise<void> {
  await page.route(pattern, (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (isPublicPath(pathname)) return handler(route);
    // `startsWith('Bearer ')` ALONE IS NOT ENOUGH, and finding that out is the
    // reason this helper has a falsification of its own. With the token seeding
    // deliberately switched off, feature-settings and feature-memory still
    // passed 19/19 -- because a test-side fetch that reads an absent token out
    // of localStorage sends the literal string `Bearer null`, which starts with
    // "Bearer " and sailed through. A mock that accepts `Bearer null` is the
    // permissive mock this whole item is about, wearing the fix as a disguise.
    // The server validates the token; the least this can do is require one.
    const auth = route.request().headers()['authorization'] ?? '';
    const presented = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    if (!presented || presented === 'null' || presented === 'undefined') {
      return route.fulfill({
        status: 401,
        contentType: 'application/problem+json',
        body: JSON.stringify(UNAUTHENTICATED_PROBLEM),
      });
    }
    return handler(route);
  });
}

/**
 * `publicPaths` from go-server/internal/server/auth_middleware.go:48, and
 * `publicPathPrefixes` below it.
 *
 * WHY THIS LIST IS HERE AND NOT INFERRED. `routeAuthenticated` has to be usable
 * on a CATCH-ALL — helpers/chat-backend.ts registers one that matches by port —
 * and a catch-all that 401s everything takes `/health` down with it, which puts
 * the app in its offline shell and breaks every spec for a reason that has
 * nothing to do with auth. Consulting the same list the middleware consults
 * makes the mock behave like the middleware instead of approximating it.
 *
 * `p0-251-e2e-mock-auth.test.ts` reads auth_middleware.go and fails when this
 * list and that one disagree, so it cannot quietly go stale.
 */
const PUBLIC_PATHS = new Set([
  '/health',
  '/v1/version',
  '/.well-known/jwks.json',
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/auth/password/reset-request',
  '/v1/auth/login',
  '/v1/auth/refresh',
  '/v1/auth/.well-known/jwks.json',
  '/favicon.ico',
  '/v1/desktop/config',
  '/v1/system/hardware',
  '/api/v1/system/hardware',
]);

const PUBLIC_PATH_PREFIXES = ['/share/'];

export function isPublicPath(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true;
  // The server also mounts an /api/v1 alias for most /v1 routes (Server.route),
  // so a public /v1 path is public under either spelling.
  if (pathname.startsWith('/api/v1/') && PUBLIC_PATHS.has(pathname.replace('/api/v1/', '/v1/'))) {
    return true;
  }
  return PUBLIC_PATH_PREFIXES.some((p) => pathname.startsWith(p));
}

/** The public paths this helper knows about, for the gate to compare. */
export const PUBLIC_PATHS_FOR_GATE: readonly string[] = [...PUBLIC_PATHS];

/**
 * Register a route mock for a genuinely public route.
 *
 * `reason` is required and must name the entry in `publicPaths` that makes it
 * public. That is the difference between a considered exception and a mock
 * nobody got round to: the gate reads these call sites, and a reason that does
 * not correspond to a real public path is a finding rather than a licence.
 */
export async function routePublic(
  page: Page,
  pattern: RouteMatcher,
  reason: string,
  handler: (route: Route) => unknown,
): Promise<void> {
  if (!reason.trim()) {
    throw new Error(`routePublic(${String(pattern)}) needs a reason naming the publicPaths entry.`);
  }
  await page.route(pattern, handler);
}
