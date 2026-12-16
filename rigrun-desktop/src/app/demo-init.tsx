// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { DEMO_MODE } from '@/lib/demo-mode';
import { installDemoFetchInterceptor } from '@/lib/demo-fetch-interceptor';

// Module-scope side effect: install the fetch interceptor before any component
// mounts. This runs synchronously at import time, so the very first fetch() the
// app makes is already intercepted.
//
// FINISH.md P0-242. It did NOT before. This block was an awaited DYNAMIC import
// —
//
//     import('@/lib/demo-fetch-interceptor').then(({ install… }) => install…())
//
// — under a comment asserting the opposite ("Dynamic import would be async —
// use require-style inline import instead"). webpack gave that import its own
// async chunk, and hydration does not wait for an async chunk. Registration
// that happens after the first fetch is not registration.
//
// Measured, on a real `NEXT_PUBLIC_DEMO_MODE=true` export served over HTTP with
// that one chunk (2169.*.js) delayed 1500 ms — a cold first visit to GitHub
// Pages, not a pathological case. NINE API calls escaped to the network:
// /health, /api/v1/folders, /api/v1/routing/config, /api/v1/models/local,
// /api/v1/models/cloud, /api/v1/health, /api/v1/conversations?limit=50 and
// /v1/models. The sidebar footer read "Backend unreachable" where the
// same build served from disk read "All systems connected". A stranger on a
// slow connection therefore met a broken product; a reviewer on localhost did
// not, which is why this survived.
//
// Static import, therefore, and not a queue/await wrapper around the dynamic
// one: a wrapper still has to decide what to do with a fetch that arrives
// before the chunk, and every answer to that is either a fabricated response or
// a refusal the demo cannot explain. A module that is already in the page's own
// chunk has no such moment. The cost is that a NON-demo build carries the
// interceptor and demo-data bytes; demo-mount.tsx already takes exactly that
// trade for the badge and the welcome modal, and states why.
if (typeof window !== 'undefined' && DEMO_MODE) {
  installDemoFetchInterceptor();
  localStorage.setItem('rigrun_onboarding_completed', 'true');
}

/** No-op component — the side effect above does all the work at import time. */
export function DemoInit() {
  return null;
}
