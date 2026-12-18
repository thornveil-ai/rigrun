// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-197 — the first of the two boundaries a refusal died at.
//
// The Go server refuses a chat turn BEFORE the SSE stream opens, with an
// RFC 7807 body that distinguishes six routing refusals and names, per
// refusal, the screen that fixes it. This client read `response.status` and
// `response.statusText` and dropped the body on the floor, so the only fact
// that survived the transport was "503". Five of the six refusals are 503.
//
// This file holds the recovery in place. It is the TRANSPORT half; the
// renderer half is apps/desktop/src/features/chat/__tests__/
// p0-197-problem-type-reaches-the-screen.test.tsx.
//
// SAFETY
// ------
// `fetch` is replaced wholesale. Every response here is manufactured in this
// file, so nothing can reach the owner's backend on :8787 or anywhere else,
// and the recorder asserts which URL was attempted.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SSEClient, SSEHttpError } from '../sse-client';

/** The body the Go server actually writes for P0-186's two-fact refusal. */
const NO_PROVIDER_BODY = {
  type: 'urn:rigrun:error:routing:no_provider_available',
  title: 'No Model Available',
  status: 503,
  detail:
    'no provider available. Two different things fix this, and RigRun does both itself: ' +
    'Settings -> Models installs and starts a local model for you, ' +
    'and Settings -> Cloud takes an OpenRouter API key. Nothing was substituted.',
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

function problemResponse(body: unknown, status = 503): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: 'Service Unavailable',
    headers: { 'content-type': 'application/problem+json' },
  });
}

/**
 * Connect once with no reconnect budget and return whatever reached onError.
 *
 * maxReconnectAttempts: 0 so the single refusal is surfaced immediately rather
 * than after three more POSTs of a request the server has already declined.
 */
async function connectAndCatch(): Promise<unknown> {
  let captured: unknown;
  const client = new SSEClient(
    { url: '/v1/chat/completions', method: 'POST', maxReconnectAttempts: 0 },
    {
      onEvent: () => {},
      onError: (e) => {
        captured = e;
      },
    },
  );
  await client.connect();
  return captured;
}

beforeEach(() => {
  attempted = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('P0-197 — a refusal body survives the transport', () => {
  it('attaches the RFC 7807 problem to the error instead of discarding it', async () => {
    stubFetch(() => problemResponse(NO_PROVIDER_BODY));

    const err = await connectAndCatch();

    expect(attempted, 'the request never left this test').toEqual(['/v1/chat/completions']);
    expect(err, 'no error reached onError').toBeInstanceOf(SSEHttpError);
    const http = err as SSEHttpError;
    expect(
      http.problem,
      'the server sent a problem body naming two facts and two fixes, and the ' +
        'transport dropped it — which is the whole of P0-197',
    ).not.toBeNull();
    expect(http.problem?.type).toBe('urn:rigrun:error:routing:no_provider_available');
    expect(http.problem?.title).toBe('No Model Available');
    expect(http.problem?.detail).toContain('Settings -> Models');
    expect(http.problem?.detail).toContain('OpenRouter API key');
  });

  it('keeps the exact message it always threw, so no status branch downstream moves', async () => {
    stubFetch(() => problemResponse(NO_PROVIDER_BODY));
    const err = (await connectAndCatch()) as Error;
    // Byte-for-byte the pre-P0-197 string. Adding a field must not silently
    // reword the thing five humaniser branches already match on.
    expect(err.message).toBe('SSE connection failed: 503 Service Unavailable');
    expect((err as SSEHttpError).status).toBe(503);
  });

  it('reports the RESPONSE status, not the body\'s claim about it', async () => {
    // A body is free to say anything. The status line is what happened.
    stubFetch(() => problemResponse({ ...NO_PROVIDER_BODY, status: 200 }, 503));
    const err = (await connectAndCatch()) as SSEHttpError;
    expect(err.problem?.status).toBe(503);
  });

  it('carries a problem whose type this transport has never heard of', async () => {
    // The transport must not gate on a vocabulary. Deciding which types MEAN
    // something is the renderer's job (model-readiness.ts); deciding which
    // types are allowed to travel is nobody's.
    stubFetch(() =>
      problemResponse({ type: 'urn:rigrun:error:future:unheard_of', status: 503 }),
    );
    const err = (await connectAndCatch()) as SSEHttpError;
    expect(err.problem?.type).toBe('urn:rigrun:error:future:unheard_of');
  });

  it('still produces the status error when the body is not a problem at all', async () => {
    // An HTML error page from a proxy, a truncated body, no content type. A
    // transport failure reported as a parse failure would be worse than one
    // reported coarsely, so `problem` goes null and the error still arrives.
    for (const bad of [
      new Response('<html>502</html>', {
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'content-type': 'text/html' },
      }),
      new Response('{ not json', {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'content-type': 'application/problem+json' },
      }),
      new Response(JSON.stringify({ message: 'nope' }), {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'content-type': 'application/json' },
      }),
    ]) {
      stubFetch(() => bad.clone());
      const err = (await connectAndCatch()) as SSEHttpError;
      expect(err, `no error surfaced for ${bad.status}`).toBeInstanceOf(SSEHttpError);
      expect(err.problem, `a non-problem body was read as a problem (${bad.status})`).toBeNull();
      expect(err.message).toContain(String(bad.status));
    }
  });
});
