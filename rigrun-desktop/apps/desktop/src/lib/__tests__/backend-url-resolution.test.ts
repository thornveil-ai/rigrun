// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-61 — the cheap half of the proof, so `npm run check` carries it.
//
// The expensive half is apps/desktop/e2e/backend-isolation.spec.ts: a real
// `next dev` pointed at a non-default backend, a real browser, and an assertion
// that :8787 was never addressed. That is the acceptance, and it needs its own
// Playwright config and its own dev server, so it is not in `npm run check`.
//
// This file checks the same property one layer down, where it costs
// milliseconds, and it checks the two ends of the chain that the e2e run proves
// end-to-end:
//
//   END 1  the client emits SAME-ORIGIN relative paths in the browser, so the
//          dev server's rewrites get to route them;
//   END 2  those rewrites forward to RIGRUN_SERVER_URL.
//
// Either end alone is satisfiable by the broken code. Before the fix END 2 was
// already true — next.config.mjs read the variable correctly — and the client
// bypassed it with absolute URLs. So the assertion that matters is END 1, and
// the reason END 2 is here at all is that a future edit "simplifying" the
// rewrites away would leave END 1 pointing at a proxy that no longer forwards.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/** The address the browser path must never invent for itself again. */
const DEFAULT_BACKEND = 'localhost:8787';

/**
 * Import api.ts fresh. It resolves the backend at MODULE LOAD, so a stale
 * module registry would test the previous case's environment.
 */
async function loadApi() {
  vi.resetModules();
  return import('@/lib/api');
}

describe('backend URL resolution in the browser (P0-61)', () => {
  beforeEach(() => {
    localStorage.clear();
    // Not Electron. `window.rigrun` is what api.ts keys on.
    delete (window as unknown as Record<string, unknown>).rigrun;
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('resolves every API base to a same-origin relative path when nothing is configured', async () => {
    const api = await loadApi();

    expect(api.getBackendUrl()).toBe('');
    expect(api.getApiBaseLive()).toBe('/api/v1');
    expect(api.getFileApiBase()).toBe('/v1');
    expect(api.getChatCompletionsBase()).toBe('');
    await expect(api.getBackendUrlAsync()).resolves.toBe('');
    await expect(api.getApiBaseAsync()).resolves.toBe('/api/v1');
  });

  it('names no host or port anywhere a request could be built from', async () => {
    const api = await loadApi();

    // Stated as "mentions no default backend" rather than as six equalities,
    // because the defect was not one wrong constant — it was one constant
    // reached through five different accessors, and the fifth
    // (getFileApiBase) was found months after the first was fixed.
    const bases = [
      api.getBackendUrl(),
      api.getApiBaseLive(),
      api.getFileApiBase(),
      api.getChatCompletionsBase(),
      await api.getBackendUrlAsync(),
      await api.getApiBaseAsync(),
      api.API_BASE,
    ];
    for (const base of bases) {
      expect(base, `"${base}" hardcodes the default backend`).not.toContain(DEFAULT_BACKEND);
      expect(base, `"${base}" is an absolute URL and would bypass the dev proxy`).not.toMatch(
        /^https?:\/\//,
      );
    }
  });

  it('does not fall back to the default backend when the configured one is unreachable', async () => {
    // There is no reachability input to this decision at all, and that IS the
    // guarantee: nothing in the resolution path can observe a failed request
    // and retry somewhere else. A dev server pointed at :8799 reaches :8799 or
    // it reaches nothing. Asserted as "the resolvers are pure and constant"
    // because a fallback would have to introduce state here to work.
    const api = await loadApi();
    const first = api.getApiBaseLive();
    api.setRollingMemoryHealth('unreachable');
    expect(api.getApiBaseLive()).toBe(first);
    expect(api.getChatCompletionsBase()).toBe('');
  });

  it('still honours an EXPLICIT localStorage backend, which is configuration and not an assumption', async () => {
    localStorage.setItem('rigrun_backend_url', 'http://127.0.0.1:8099');
    const api = await loadApi();

    // The static-export QA pass and the e2e stub-origin helpers depend on this
    // path: there is no proxy in front of them, so an absolute URL is the only
    // thing that can work.
    expect(api.getBackendUrl()).toBe('http://127.0.0.1:8099');
    expect(api.getApiBaseLive()).toBe('http://127.0.0.1:8099/api/v1');
    expect(api.getFileApiBase()).toBe('http://127.0.0.1:8099/v1');
  });

  it('is correct on the FIRST call, before any async preference read settles', async () => {
    // The old code seeded its cache from a promise and answered with the
    // hardcoded default until that promise resolved, so the earliest requests
    // of a cold page load — the ones that fill the sidebar — went to :8787
    // whatever the preference said. localStorage is synchronous; nothing is
    // allowed to need a tick.
    localStorage.setItem('rigrun_backend_url', 'http://127.0.0.1:8099');
    const api = await loadApi();
    expect(api.getBackendUrl()).toBe('http://127.0.0.1:8099');
  });
});

describe('the dev proxy the relative paths rely on (P0-61)', () => {
  const saved = process.env.RIGRUN_SERVER_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.RIGRUN_SERVER_URL;
    else process.env.RIGRUN_SERVER_URL = saved;
  });

  it('forwards /api/v1 and /v1 to RIGRUN_SERVER_URL', async () => {
    process.env.RIGRUN_SERVER_URL = 'http://127.0.0.1:8799';
    vi.resetModules();
    const config = (await import('../../../../../next.config.mjs')).default;

    expect(typeof config.rewrites, 'the dev proxy is gone').toBe('function');

    // rewrites() may return a flat array or the {beforeFiles, afterFiles,
    // fallback} form. Normalised rather than cast, so switching to the object
    // form is a passing test and not a silent one.
    const returned = await config.rewrites!();
    const rules: Array<{ source: string; destination: string }> = Array.isArray(returned)
      ? returned
      : [
          ...(returned.beforeFiles ?? []),
          ...(returned.afterFiles ?? []),
          ...(returned.fallback ?? []),
        ];

    const destinationFor = (source: string) =>
      rules.find((r) => r.source === source)?.destination;
    expect(destinationFor('/api/v1/:path*')).toBe('http://127.0.0.1:8799/api/v1/:path*');
    expect(destinationFor('/v1/:path*')).toBe('http://127.0.0.1:8799/v1/:path*');
    expect(destinationFor('/health')).toBe('http://127.0.0.1:8799/health');
  });
});
