// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-209 -- a refusal was retried three more times.
//
// `SSEClient.handleDisconnect` asked exactly one question of every failure:
// how many reconnect attempts are left. A dropped socket and a non-OK HTTP
// status took the identical path, so the routing refusal P0-197 taught the
// server to state precisely -- two facts and two in-app actions -- arrived at
// the user AFTER four identical POSTs and three backoff sleeps. The server made
// the same routing decision four times, and the user waited ~7 seconds to be
// told the first one.
//
// THE RULE: a refusal is a verdict, a drop is a transport failure. Retry the
// second, never the first. What separates them is not the status code -- five
// of the seven routing refusals are 503, and a bare 503 from a proxy is a
// capacity fact that may stop being true -- but the RFC 7807 `type` URN, which
// is exactly why P0-197 troubled itself to rescue it.
//
// SAFETY
// ------
// `fetch` is replaced wholesale with a RECORDER. Every response in this file is
// manufactured here, so nothing can reach the owner's backend on :8787 or
// anywhere else. The attempt COUNT -- the measurement this whole file exists to
// make -- is read off the recorder rather than inferred, and the one URL ever
// passed to it is a discard port on loopback.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SSEClient, SSEHttpError, isRetriableSSEFailure } from '../sse-client';

/** The body the Go server writes for the flagship routing refusal. */
const NO_PROVIDER_BODY = {
  type: 'urn:rigrun:error:routing:no_provider_available',
  title: 'No Model Available',
  status: 503,
  detail:
    'no provider available. Settings -> Models installs and starts a local model ' +
    'for you, and Settings -> Cloud takes an OpenRouter API key.',
};

let attempted: string[] = [];

function stubFetch(make: () => Response) {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      attempted.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      return make();
    }),
  );
}

/** A fetch that never yields a response at all -- the transport half. */
function stubThrowingFetch() {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      attempted.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error('Failed to fetch');
    }),
  );
}

function problemResponse(body: unknown, status: number, statusText = 'Refused'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/problem+json' },
  });
}

function bareResponse(status: number, statusText = 'Bare'): Response {
  return new Response('upstream is having a moment', {
    status,
    statusText,
    headers: { 'content-type': 'text/plain' },
  });
}

interface Run {
  /** How many times fetch was actually called. */
  attempts: number;
  /** Which reconnect attempt numbers the client announced. */
  reconnects: number[];
  error: unknown;
  state: string;
}

/**
 * Drive one connection with the PRODUCTION chat reconnect budget.
 *
 * `maxReconnectAttempts: 3` is `STREAM_RECONNECT_ATTEMPTS` from
 * useStreamingChat -- the number that made the refusal cost four POSTs. The
 * delays are squashed to ~0 so this file measures the number of REQUESTS, not
 * the wall clock; the seven seconds are a consequence of the requests, and it
 * is the requests that are the defect.
 */
async function run(): Promise<Run> {
  const reconnects: number[] = [];
  let error: unknown;
  const client = new SSEClient(
    {
      // Discard port on loopback. Nothing is listening and nothing is
      // contacted -- `fetch` is stubbed before every run -- but if a stub ever
      // failed to install, this is the address that would fail rather than a
      // real backend.
      url: 'http://127.0.0.1:9/v1/chat/completions',
      method: 'POST',
      maxReconnectAttempts: 3,
      reconnectDelay: 1,
      maxReconnectDelay: 1,
      jitterFactor: 0,
    },
    {
      onEvent: () => {},
      onError: (e) => {
        error = e;
      },
      onReconnect: (n) => {
        reconnects.push(n);
      },
    },
  );
  await client.connect();
  return { attempts: attempted.length, reconnects, error, state: client.getState() };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('P0-209 -- a refusal is a verdict, not a transport failure', () => {
  it('POSTs the refused request EXACTLY ONCE, not four times', async () => {
    stubFetch(() => problemResponse(NO_PROVIDER_BODY, 503, 'Service Unavailable'));
    const r = await run();

    // THE assertion. Before the fix this was 4.
    expect(r.attempts).toBe(1);

    // And no "Reconnecting..." banner was ever raised for a decision that will
    // not change: `onReconnect` is what drives it, and it must not have fired.
    expect(r.reconnects).toEqual([]);
    expect(r.state).toBe('failed');
  });

  it('hands the renderer the problem body on that first response', async () => {
    stubFetch(() => problemResponse(NO_PROVIDER_BODY, 503, 'Service Unavailable'));
    const r = await run();

    expect(r.error).toBeInstanceOf(SSEHttpError);
    const err = r.error as SSEHttpError;
    expect(err.status).toBe(503);
    expect(err.problem?.type).toBe('urn:rigrun:error:routing:no_provider_available');
    // `humanizeStreamError` prefers the refusal over every status bucket, so
    // this is the fact that becomes the sentence -- one response in.
    expect(err.problem?.detail).toContain('Settings -> Models');
  });

  it.each([
    ['402 session budget', 'urn:rigrun:error:routing:session_budget_exceeded', 402],
    ['402 daily budget', 'urn:rigrun:error:routing:budget_exceeded', 402],
    ['503 cloud not configured', 'urn:rigrun:error:routing:cloud_not_configured', 503],
    ['503 no eligible tier', 'urn:rigrun:error:routing:no_eligible_tier', 503],
    ['503 circuit open', 'urn:rigrun:error:routing:circuit_open', 503],
    ['503 routing failed', 'urn:rigrun:error:routing:failed', 503],
  ])('%s is refused once, never retried', async (_label, type, status) => {
    stubFetch(() => problemResponse({ type, title: 't', status }, status as number));
    const r = await run();
    expect(r.attempts).toBe(1);
    expect(r.reconnects).toEqual([]);
  });

  it('a routing refusal type this build has never heard of is still a verdict', async () => {
    // The seven are not a closed set -- the server may mint an eighth. The
    // PREFIX is the contract, so an unrecognised routing refusal must not fall
    // back to hammering the server.
    stubFetch(() =>
      problemResponse({ type: 'urn:rigrun:error:routing:invented_tomorrow', status: 503 }, 503),
    );
    const r = await run();
    expect(r.attempts).toBe(1);
  });

  it.each([
    ['401 Unauthorized', 401],
    ['403 Forbidden', 403],
    ['404 Not Found', 404],
    ['413 Payload Too Large', 413],
    ['422 Unprocessable', 422],
  ])('%s is a statement about THIS request and is not retried', async (_label, status) => {
    // No problem body at all: the 4xx class alone decides. A second identical
    // request cannot acquire different credentials, a different address or a
    // different body.
    stubFetch(() => bareResponse(status as number));
    const r = await run();
    expect(r.attempts).toBe(1);
    expect(r.reconnects).toEqual([]);
  });
});

describe('P0-209 -- a transport failure is still retried to the budget', () => {
  it('a dropped connection still gets the full budget: 1 + 3', async () => {
    stubThrowingFetch();
    const r = await run();
    expect(r.attempts).toBe(4);
    expect(r.reconnects).toEqual([1, 2, 3]);
    expect(r.state).toBe('failed');
  });

  it('a BARE 503 -- a proxy, not the router -- is still retried', async () => {
    // This is the line the status code alone could not draw. Same 503 as the
    // flagship refusal; no routing type, so it is a capacity fact that may stop
    // being true.
    stubFetch(() => bareResponse(503, 'Service Unavailable'));
    const r = await run();
    expect(r.attempts).toBe(4);
    expect(r.reconnects).toEqual([1, 2, 3]);
  });

  it('the generic server:unavailable problem is retried, not refused', async () => {
    stubFetch(() =>
      problemResponse({ type: 'urn:rigrun:error:server:unavailable', status: 503 }, 503),
    );
    const r = await run();
    expect(r.attempts).toBe(4);
  });

  it.each([
    ['408 Request Timeout', 408],
    ['425 Too Early', 425],
    ['429 Too Many Requests', 429],
  ])('%s is the 4xx that means "not now", so it IS retried', async (_label, status) => {
    stubFetch(() => bareResponse(status as number));
    const r = await run();
    expect(r.attempts).toBe(4);
  });

  it('a 500 is retried', async () => {
    stubFetch(() => bareResponse(500, 'Internal Server Error'));
    const r = await run();
    expect(r.attempts).toBe(4);
  });
});

describe('P0-209 -- the policy itself, read off .status and .problem', () => {
  const refusal = (status: number, type?: string) =>
    new SSEHttpError(status, 'x', type ? { type, status } : null);

  it('reads the verdict off SSEHttpError rather than re-parsing anything', () => {
    expect(isRetriableSSEFailure(refusal(503, 'urn:rigrun:error:routing:circuit_open'))).toBe(false);
    expect(isRetriableSSEFailure(refusal(402, 'urn:rigrun:error:routing:budget_exceeded'))).toBe(
      false,
    );
    expect(isRetriableSSEFailure(refusal(401))).toBe(false);
    expect(isRetriableSSEFailure(refusal(404))).toBe(false);

    expect(isRetriableSSEFailure(refusal(503))).toBe(true);
    expect(isRetriableSSEFailure(refusal(500))).toBe(true);
    expect(isRetriableSSEFailure(refusal(502))).toBe(true);
    expect(isRetriableSSEFailure(refusal(429))).toBe(true);
    expect(isRetriableSSEFailure(refusal(408))).toBe(true);
    expect(isRetriableSSEFailure(refusal(425))).toBe(true);
  });

  it('anything that is not an HTTP answer is retriable -- the server never spoke', () => {
    expect(isRetriableSSEFailure(new Error('Failed to fetch'))).toBe(true);
    expect(isRetriableSSEFailure(new Error('SSE stream ended unexpectedly'))).toBe(true);
    expect(isRetriableSSEFailure(new Error('SSE heartbeat timeout'))).toBe(true);
    expect(isRetriableSSEFailure(undefined)).toBe(true);
  });
});
