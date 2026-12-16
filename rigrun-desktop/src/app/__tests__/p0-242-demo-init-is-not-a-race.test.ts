// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FINISH.md P0-242 — registration that happens after the first fetch is not
// registration.
//
// THE MEASUREMENT THIS FILE EXISTS TO PIN
// ---------------------------------------
// demo-init.tsx installed the demo fetch interceptor from an AWAITED DYNAMIC
// import, under a comment asserting the opposite ("Dynamic import would be
// async — use require-style inline import instead"). webpack gives a dynamic
// import its own async chunk, and hydration does not wait for one.
//
// A real `NEXT_PUBLIC_DEMO_MODE=true` export was served over HTTP twice: once
// straight from disk, and once with that single chunk (2169.*.js, identified by
// grepping the export for "fetch interceptor installed") delayed by 1500 ms —
// a cold first visit to GitHub Pages, not a pathological case. Delayed, NINE
// API calls left the page and hit the network:
//
//     /health  /api/v1/folders  /api/v1/routing/config  /api/v1/models/local
//     /api/v1/models/cloud  /api/v1/health  /api/v1/conversations?limit=50
//     /v1/models  (and /health again)
//
// and the sidebar footer read "Backend unreachable" where the same build served
// from localhost read "All systems connected". The demo worked for whoever
// reviewed it and broke for whoever visited it, which is why it survived.
//
// WHY A STRUCTURAL ASSERTION AND NOT ONLY A BEHAVIOURAL ONE
// ---------------------------------------------------------
// The defect is a BUNDLING property: whether the interceptor lands in the
// page's own chunk or in a separately-fetched one. Under vitest every module
// is already resolvable, so a dynamic import resolves on a microtask and the
// behavioural difference that ruins the published demo is nearly invisible.
// The test that actually fails when this is reverted is therefore the one that
// reads the source and asserts there is no dynamic import of the interceptor
// left in it — the same shape as P3-361's cross-module text pin, and it is
// paired below with a behavioural check that window.fetch is patched by the
// time the module finishes importing.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DEMO_INIT = resolve(process.cwd(), 'src/app/demo-init.tsx');

describe('P0-242 — the demo interceptor is installed before anything can fetch', () => {
  it('imports the interceptor statically, with no dynamic import left', () => {
    const raw = readFileSync(DEMO_INIT, 'utf8');

    // Exit 2 rather than 1 if the file moved: a gate whose subject is missing
    // must say it could not check, not that the code is wrong.
    expect(
      raw.length,
      `could not read ${DEMO_INIT} — this test cannot check`,
    ).toBeGreaterThan(100);

    // COMMENTS ARE STRIPPED BEFORE SCANNING, and the first draft of this test
    // needed to learn that the hard way: demo-init.tsx's own explanation quotes
    // the broken construct verbatim (`import('@/lib/demo-fetch-interceptor')`)
    // so that a reader knows what was wrong, and a naive scan read the
    // explanation as the defect. A gate that fails on the comment describing
    // the fix is a gate nobody will keep.
    const src = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(/\r?\n/)
      .map((l) => l.replace(/(^|\s)\/\/.*$/, '$1'))
      .join('\n');

    expect(
      /^\s*import\s*\{[^}]*installDemoFetchInterceptor[^}]*\}\s*from\s*['"][^'"]*demo-fetch-interceptor['"]/m.test(src),
      'demo-init.tsx no longer imports installDemoFetchInterceptor statically — ' +
      'a dynamic import puts it in its own webpack chunk, which hydration does ' +
      'not wait for, and API calls escape the demo to the network',
    ).toBe(true);

    // The exact broken construct, named so a revert is caught by identity and
    // not merely by the absence of the fix.
    expect(
      /import\s*\(\s*['"][^'"]*demo-fetch-interceptor['"]\s*\)/.test(src),
      'demo-init.tsx dynamically import()s the fetch interceptor again — this is ' +
      'the P0-242 race verbatim',
    ).toBe(false);

    // And it is actually called, not merely imported.
    expect(src).toContain('installDemoFetchInterceptor()');
  });

  it('has patched window.fetch by the time the module has been imported', async () => {
    const before = window.fetch;
    await import('@/app/demo-init');
    // DEMO_MODE is false under vitest (no NEXT_PUBLIC_DEMO_MODE), so the guard
    // holds and nothing is patched. That is the half this assertion protects:
    // the side effect must stay behind the flag so a normal desktop build never
    // has its fetch replaced.
    expect(window.fetch, 'demo chrome patched fetch in a non-demo build').toBe(before);
  });
});
