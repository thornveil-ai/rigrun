// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2960 -- the fix for P0-2580 was a branch nothing could reach.
//
// P0-2609 added a fourth failure kind, `timeout`, because a client that
// abandons a request was rendering `failure.unreachable`: "Nothing answered at
// {{url}}. Check the address, and that the server is running and reachable
// from this computer." -- to a user whose server was answering. P0-2760 then
// recorded that half of that fix as right and standing.
//
// It was not standing. `classifyBackendFailure` decides `timeout` by SHAPE,
// `name === 'AbortError' || name === 'TimeoutError'`, which is the correct way
// to ask. `apiFetch` and `apiFetchRaw` read that same `name`, and then threw
// `new Error('The request timed out. Please try again.')` -- name `'Error'`.
// Every onboarding request goes through those wrappers, so no value reaching
// `classifyBackendFailure` could ever satisfy the branch written for it.
//
// This test is the ROUND TRIP rather than the unit: it drives the real
// `apiFetch` against a transport that times out, takes whatever object comes
// out, and asks the real classifier what it is. A test that built a
// `DOMException('', 'TimeoutError')` by hand would have passed on the day the
// defect shipped.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiFetch, apiFetchRaw } from '@/lib/api';
import { classifyBackendFailure } from '../onboarding';

const realFetch = globalThis.fetch;

/** What the platform raises when an AbortSignal.timeout() fires. */
function nativeTimeout(): Error {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  return e;
}

describe('P0-2960 a deadline is still a deadline after the fetch wrapper', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn().mockRejectedValue(nativeTimeout()) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('apiFetch: the abandoned request classifies as timeout, not unreachable', async () => {
    let thrown: unknown;
    try {
      await apiFetch('/v1/chat/completions', {
        baseUrl: 'http://127.0.0.1:65500',
        method: 'POST',
        body: '{}',
        timeoutMs: 50,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown, 'the wrapper resolved a request whose transport rejected').toBeDefined();

    const failure = classifyBackendFailure(thrown);
    expect(
      failure.kind,
      'a client-side deadline is being reported as a server that is not there',
    ).toBe('timeout');
  });

  it('apiFetchRaw: the same, because the probe path uses the raw wrapper', async () => {
    let thrown: unknown;
    try {
      await apiFetchRaw('/v1/chat/completions', {
        baseUrl: 'http://127.0.0.1:65500',
        method: 'POST',
        body: '{}',
        timeoutMs: 50,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(classifyBackendFailure(thrown).kind).toBe('timeout');
  });

  it('a transport that genuinely failed is still unreachable, not timeout', async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;
    let thrown: unknown;
    try {
      await apiFetch('/v1/models', {
        baseUrl: 'http://127.0.0.1:65500',
        method: 'POST',
        body: '{}',
        timeoutMs: 50,
      });
    } catch (err) {
      thrown = err;
    }
    expect(classifyBackendFailure(thrown).kind).toBe('unreachable');
  });
});
