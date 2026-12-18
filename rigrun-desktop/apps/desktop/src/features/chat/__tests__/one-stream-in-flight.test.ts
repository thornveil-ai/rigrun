// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-27 + P3-31 + P3-102 — the streaming hook against a REAL
// StreamMultiplexer and a REAL SSEClient.
//
// WHY THIS FILE REPLACED THE OLD ONE (P3-210 / P4-20)
// ----------------------------------------------------
// `useStreamingChat.test.ts` is DELETED as of Wave 37. It mocked
// `@rigrun/network` wholesale with a class carrying an `on`/`off`/`emit`
// pub-sub and `connect`/`disconnect` — five members the real
// `StreamMultiplexer` does not have (it has createStream, cancelStream,
// cancelAll, getActiveCount, getStream, and nothing else). Its `@/lib/api`
// mock exported only `getToken`, and `sendMessage` awaits
// `refreshRollingMemoryCache()` before it does anything else, so under those
// mocks a real send dies at useStreamingChat.ts:731 with
// `No "refreshRollingMemoryCache" export is defined on the "@/lib/api" mock`.
// 37D ran exactly that probe to confirm it rather than infer it.
//
// All six of its cases therefore stopped at the idle hook: two `typeof === 'function'`
// checks, two `not.toThrow()` on a no-op, one `onError not called` on mount,
// and one clean unmount. Not thin coverage of streaming — coverage of a
// fiction, under a file name that the coverage report counted as the hook's
// test. Nothing here is mocked below the hook except `fetch`, so the
// multiplexer's concurrency accounting, the SSE client's abort wiring and the
// hook's stream bookkeeping are all the real ones.
//
// WHAT WAS WRONG (P3-27)
// ----------------------
// `useStreamingChat.ts` carried a comment reading "BUG FIX: Abort the previous
// AbortController before creating a new one" describing a fix that did not
// work. `SSEClientOptions` accepts a `signal` and honours it, but the options
// object passed to `mux.createStream` never contained one -- so the controller
// was attached to nothing. Only `mux.cancelStream(id)` stops a stream, and it
// was not called: `currentStreamIdRef.current = streamId` ran at the top of
// `sendMessage`, so the previous id was already gone by the time the abort
// block executed. Two streams ran at once, their deltas interleaved in one
// bubble through the shared `contentRef`, and leaked handles accumulated
// against `maxConcurrent = 3` -- three of which permanently degrade the hook to
// non-streaming.
//
// SAFETY
// ------
// A live backend of the developer's may listen on :8787. `fetch` is replaced
// with a recorder that returns a body which NEVER emits (so a stream stays
// open, which is the state these cases are about) and never a completed
// response. No request leaves the process; the URLs the recorder saw are
// asserted at the end, so a request that bypassed it would show up as a
// missing record rather than as a pass.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { StreamMultiplexer } from '@rigrun/network';
import { useStreamingChat } from '../useStreamingChat';

interface Recorded {
  url: string;
  signal: AbortSignal | null;
}

let recorded: Recorded[] = [];

/**
 * A fetch that opens a stream and then says nothing.
 *
 * The body is a ReadableStream that never enqueues and never closes, which is
 * what an SSE connection looks like between events -- exactly the window in
 * which a second send used to start a second stream.
 */
function installHangingFetch() {
  recorded = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      recorded.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        signal: init?.signal ?? null,
      });
      return new Response(
        new ReadableStream<Uint8Array>({ start() { /* silence */ } }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }),
  );
}

const MESSAGES = [{ role: 'user' as const, content: 'hello', id: 'm1', timestamp: 0 }];

beforeEach(() => {
  localStorage.clear();
  installHangingFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('only one stream is in flight (P3-27)', () => {
  it('hands the AbortController to the SSE client', async () => {
    // THE line P3-27 says is missing. The options object built for
    // `createStream` listed url/method/headers/body/maxReconnectAttempts/
    // heartbeatTimeout and no `signal`, so the controller created two lines
    // above it was attached to nothing and every `abortController.abort()` in
    // this hook was a no-op.
    //
    // Asserted at the seam rather than through behaviour, and deliberately so:
    // every path in this hook that aborts ALSO calls `mux.cancelStream(id)` or
    // `cancelAll()`, so the signal is redundant with them TODAY. It is here
    // because the comment beside the controller claims it is the stop
    // mechanism, and a stop mechanism that is wired to nothing is how P3-27
    // stayed live through a "BUG FIX" comment. This assertion is what stops it
    // being quietly deleted again.
    const spy = vi.spyOn(StreamMultiplexer.prototype, 'createStream');
    try {
      const { result } = renderHook(() => useStreamingChat({ apiUrl: '' }));
      await act(async () => {
        await result.current.sendMessage(MESSAGES, 'test-model');
      });

      await waitFor(() => expect(spy).toHaveBeenCalled());
      const options = spy.mock.calls[0][1];
      expect(options.signal, 'createStream received no AbortSignal').toBeInstanceOf(AbortSignal);
      expect(options.signal!.aborted).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('cancels the first stream when a second send starts', async () => {
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '' }));

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });
    await waitFor(() => expect(recorded).toHaveLength(1));
    const first = recorded[0].signal!;

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });
    await waitFor(() => expect(recorded).toHaveLength(2));

    // THE finding. Two live streams appended into one shared content ref
    // before this; the old stream's content_stop then cancelled the NEW one.
    await waitFor(() => expect(first.aborted).toBe(true));
    expect(recorded[1].signal!.aborted).toBe(false);
    expect(result.current.activeStreams).toBe(1);
  });

  it('does not exhaust the multiplexer after four consecutive sends', async () => {
    // `StreamMultiplexer` throws at maxConcurrent = 3, and three throws trip
    // MAX_SSE_FAILURES, which degrades this hook to non-streaming for the rest
    // of the session. Leaked handles got there in four messages.
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '' }));

    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await result.current.sendMessage(MESSAGES, 'test-model');
      });
      await waitFor(() => expect(recorded).toHaveLength(i + 1));
    }

    expect(result.current.activeStreams).toBe(1);
    // Only the last signal is live; every earlier one was actually cancelled.
    expect(recorded.slice(0, 3).every((r) => r.signal!.aborted)).toBe(true);
    expect(recorded[3].signal!.aborted).toBe(false);
  });

  it('sent every request through the recorder, at the same-origin path', async () => {
    // P3-102 through the REAL entry point: `apiUrl: ''` is browser mode, so
    // `getChatCompletionsBase()` returns '' and the hook builds a relative URL.
    // Before that fix, `new URL()` threw in SSEClient's constructor and nothing
    // was ever sent -- so this list would be empty and the user would have seen
    // "Failed to construct URL: Invalid URL".
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '' }));
    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });

    await waitFor(() => expect(recorded).toHaveLength(1));
    expect(recorded[0].url).toBe('/v1/chat/completions');
  });
});

describe('the reconnect banner counts to the real ceiling (P3-31)', () => {
  it('reports 3, which is what createStream actually passes', () => {
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '' }));
    // Was 5, hardcoded, with a comment claiming it mirrored sse-client.ts's
    // DEFAULT_MAX_RECONNECT_ATTEMPTS -- the one value this hook overrides on
    // every call. The user watched "Reconnecting (3/5)" and then the stream
    // died two attempts early.
    expect(result.current.reconnectMax).toBe(3);
  });

  it('reports 0 for a research stream, which cannot reconnect at all', async () => {
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '' }));
    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model', { researchMode: true });
    });
    // A research reconnect re-POSTs and starts a second multi-minute run, so
    // the budget is zero -- and a banner promising retries that will never
    // happen is the same lie in the other direction.
    await waitFor(() => expect(result.current.reconnectMax).toBe(0));
  });
});

/**
 * A fetch that sends ONE server `error` event and then closes the body.
 *
 * That is what a backend rejecting a message looks like on the wire: an SSE
 * `error` frame, then end-of-body. It is indistinguishable from a network drop
 * to `SSEClient` unless the hook stops the stream itself.
 */
function installErroringFetch() {
  recorded = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      recorded.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        signal: init?.signal ?? null,
      });
      const frame = 'event: error\ndata: {"code":"model_error","message":"boom"}\n\n';
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(frame));
            c.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }),
  );
}

describe('a server error ends the stream instead of being retried (P3-31)', () => {
  it('does not re-POST the failing request', async () => {
    // THE finding. An `error` event ends the SSE body; `SSEClient` sees the body
    // end, treats it as a disconnection and re-POSTs the whole request up to
    // `maxReconnectAttempts` more times -- so a backend that errored on a
    // message received that message three more times, each re-running whatever
    // produced the error. And `clearStreamTimeouts()` runs on the line above,
    // so those retries went out with the connection and safety watchdogs
    // already disarmed.
    //
    // The assertion is the REQUEST COUNT, not the error text: both the old and
    // new code surface the same error to the user. The difference is how many
    // times the server was asked to produce it.
    installErroringFetch();
    const onError = vi.fn();
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '', onError }));

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });

    await waitFor(() => expect(onError).toHaveBeenCalled());
    // Give the reconnect backoff (1s for attempt 1) room to fire if it is going
    // to; without this the assertion would pass before the first retry was due.
    await new Promise((r) => setTimeout(r, 1500));

    expect(recorded).toHaveLength(1);
    // One error surfaced, not one per attempt, and not a second one for the
    // AbortError our own cancel produces (`isCleanCloseRef`).
    expect(onError).toHaveBeenCalledTimes(1);
    expect(result.current.streamingState).toBe('error');
  }, 15_000);
});
