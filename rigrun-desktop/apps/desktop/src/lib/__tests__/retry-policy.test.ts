// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-203 + P3-206 — one retry policy, and it does not retry a 501.
//
// P3-206: `isRetryableStatus` was implemented in apps/desktop/src/lib/api.ts AND
// in packages/network/src/retry.ts, and the two disagreed. retry.ts enumerates
// [500, 502, 503, 504]; api.ts tested `status >= 500 && status <= 599`. So an
// unimplemented endpoint was re-requested three times at 1s/2s/4s -- ~7s of
// backoff spent on a request that could not succeed. 35.5D had to put
// `{ timeout: 15_000 }` on two discovery-transport tests to work around it.
//
// (packages/network/src/index.ts and client.ts are the other two of the "four"
// P3-206 counts. Verified at HEAD: index.ts RE-EXPORTS from retry.js and
// client.ts IMPORTS from it. Two definitions, not four -- reported, not
// silently corrected.)
//
// WHAT MAKES THIS FAIL WHEN REVERTED
// ----------------------------------
// The assertion is the CALL COUNT, not the thrown message. Both the old and new
// code end in the same rejection; the difference is how many times the request
// was sent first. Asserting the error would pass either way.
//
// SAFETY
// ------
// A live backend of the developer's may listen on :8787. `fetch` is replaced
// with a recorder that returns REFUSALS (501/500/404) and never a fabricated
// success, so nothing here can rest on an invented answer, and no request
// leaves the process. The last case re-asserts that the recorder saw every
// attempt, which is only true if nothing bypassed it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, invalidateBearerTokenCache } from '../api';
import { DEFAULT_RETRY_CONFIG, isRetryableStatus } from '@rigrun/network';

let seen: string[] = [];

/** Answers every request with `status`, recording the URL. Never succeeds. */
function installRefusingFetch(status: number) {
  seen = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      seen.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      return {
        ok: false,
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ detail: 'refused by test' }),
        text: async () => JSON.stringify({ detail: 'refused by test' }),
        clone() { return this; },
      } as unknown as Response;
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
  invalidateBearerTokenCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  invalidateBearerTokenCache();
});

describe('the retry policy has exactly one definition (P3-206)', () => {
  it('is the enumeration in packages/network, not a 5xx range', () => {
    expect(DEFAULT_RETRY_CONFIG.retryableStatuses).toEqual([500, 502, 503, 504]);
    // The statuses that a range would have swept in and a retry cannot fix.
    for (const status of [501, 505, 506, 507, 508, 510, 511]) {
      expect(isRetryableStatus(status, DEFAULT_RETRY_CONFIG), `${status}`).toBe(false);
    }
  });
});

describe('apiFetch and a 501 (P3-203)', () => {
  it('sends an unimplementable request exactly once', async () => {
    installRefusingFetch(501);

    // GET, so `isRetryableMethod` permits retries -- the method is not what
    // stops this, the status is.
    await expect(apiFetch('/does-not-exist')).rejects.toBeInstanceOf(Error);

    // THE assertion. Four attempts (1 + 3 retries) before the fix, ~7s apart.
    expect(seen).toHaveLength(1);
  }, 20_000);

  it('still retries a 500, which a retry can plausibly fix', async () => {
    installRefusingFetch(500);

    await expect(apiFetch('/boom')).rejects.toBeInstanceOf(Error);

    // Narrowing the retryable set must not have turned retries off entirely.
    expect(seen).toHaveLength(1 + DEFAULT_RETRY_CONFIG.maxRetries);
  }, 30_000);

  it('does not retry a 404 either, and every attempt went through the recorder', async () => {
    installRefusingFetch(404);

    await expect(apiFetch('/missing')).rejects.toBeInstanceOf(Error);

    expect(seen).toHaveLength(1);
    // Nothing reached an address the recorder did not see, and the recorder
    // never returned a success -- so no assertion above rests on one.
    expect(seen.every((u) => u.includes('/missing'))).toBe(true);
  }, 20_000);
});
