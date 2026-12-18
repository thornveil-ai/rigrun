// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md [[P3-1893]] -- the one defect in that row that is NOT in dead code.
//
// `resetHeartbeatTimer` fired `onError` the instant the watchdog expired and
// THEN aborted the connection, so the consumer was handed a hard error before
// anything had decided whether a reconnect was coming. `doConnect`'s own catch
// forbids exactly that, in words, at the site: "do NOT propagate the error to
// the consumer here. handleDisconnect decides whether we're going to retry; if
// so the UI should see 'reconnecting' state, not an error."
//
// The consequence is the "Backend unreachable" banner that goes away on its
// own -- on a stream whose only fault was one quiet interval, which is exactly
// what research and extended-thinking runs produce (useStreamingChat raises
// `heartbeatTimeout` for both because the quiet is EXPECTED).
//
// SAFETY: `fetch` is replaced with a stub that returns a body stream which
// never yields. No live socket is opened.
//
// THE STUB HONOURS `signal`, AND THAT IS NOT DECORATION. The first version of
// this file returned a plain `new Response(stream)`, which ignores the abort --
// so `abortController.abort()` did nothing, the read never rejected, and the
// test reported "no reconnect was attempted" for a fix that reconnects. A
// transport double that cannot be aborted cannot judge a change whose whole
// mechanism is an abort.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SSEClient } from '../sse-client';

function silentStreamFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: unknown, init?: { signal?: AbortSignal }) => {
      // A body that opens and then says nothing -- the watchdog's whole
      // subject -- until the caller's signal fires, which is what real `fetch`
      // does to an in-flight body read.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const signal = init?.signal;
          if (!signal) return;
          const fail = () => {
            const e = new Error('The operation was aborted.');
            e.name = 'AbortError';
            controller.error(e);
          };
          if (signal.aborted) fail();
          else signal.addEventListener('abort', fail, { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  silentStreamFetch();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SSE heartbeat timeout and the reconnect decision ([[P3-1893]])', () => {
  it('does not call onError while a reconnect is still on the budget', async () => {
    const errors: string[] = [];
    const reconnects: number[] = [];
    const states: string[] = [];

    const client = new SSEClient(
      {
        url: 'http://localhost:8787/v1/chat/completions',
        method: 'POST',
        heartbeatTimeout: 1000,
        reconnectDelay: 10,
        jitterFactor: 0,
        maxReconnectAttempts: 3,
      },
      {
        onEvent: () => {},
        onError: (e) => errors.push(e.message),
        onReconnect: (n) => reconnects.push(n),
        onStateChange: (s) => states.push(s),
      },
    );

    void client.connect();
    // let the fetch resolve and the stream open
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toContain('open');

    // The watchdog expires. Budget is 3 and zero attempts have been made, so a
    // reconnect is coming -- and the consumer must be told 'reconnecting',
    // not handed an Error.
    await vi.advanceTimersByTimeAsync(1001);
    await vi.advanceTimersByTimeAsync(0);

    expect(errors, `onError fired before the reconnect decision: ${JSON.stringify(errors)}`).toEqual([]);
    expect(reconnects.length, 'no reconnect was attempted').toBeGreaterThan(0);
    expect(states).toContain('reconnecting');

    client.disconnect();
  });

  it('DOES surface the heartbeat sentence once the budget is exhausted', async () => {
    // The other arm, and the reason the fix is not simply deleting the call:
    // when nothing more is coming, the consumer must still learn WHY, and the
    // word must be the watchdog's, not `AbortError`.
    const errors: string[] = [];
    const client = new SSEClient(
      {
        url: 'http://localhost:8787/v1/chat/completions',
        method: 'POST',
        heartbeatTimeout: 1000,
        reconnectDelay: 1,
        jitterFactor: 0,
        maxReconnectAttempts: 0,
      },
      { onEvent: () => {}, onError: (e) => errors.push(e.message) },
    );

    void client.connect();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1001);
    await vi.advanceTimersByTimeAsync(0);

    expect(errors).toEqual(['SSE heartbeat timeout']);

    client.disconnect();
  });
});
