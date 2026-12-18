// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1883 -- the 30-second connection timeout was INERT, and
// something else had been catching the hang.
//
// Two halves, both disarming at the same instant and neither of them the one
// the message describes:
//
//   * `onStateChange` cleared `connectionTimeoutRef` on `state === 'open'`.
//     That is the SOCKET handshake, not the first byte of the answer.
//   * the timer's own guard was `streamingStateRef.current === 'connecting'`,
//     and `mapClientState('open')` is `'streaming'` -- so even with the clear
//     removed, the callback would have returned without doing anything.
//
// And `resetResponseTimeout` is only reachable from `onEvent`, so the
// inter-chunk timer never armed either. An open-then-silent stream therefore
// had NO timer, and the thing actually ending it was the five-minute F-06
// safety net -- which is why nobody noticed: the stream did eventually fail,
// with the wrong message, ten times later than the control claimed.
//
// The row proved that by ELIMINATION: raising the network heartbeat to 99999s
// still errored, and disabling the safety timer produced `CALLS: []` with the
// stream hung. This file proves it by the clock instead, which is cheaper to
// re-run and harder to misread.
//
// THE HARNESS IS THE ROW'S OWN CASE. `one-stream-in-flight.test.ts` already
// installs a fetch that returns 200 with a `text/event-stream` body which
// never enqueues and never closes -- a connection that opens and then says
// nothing. That is exactly the shape under test, so it is reused rather than
// reinvented.
//
// WHAT THIS FILE CANNOT SEE: a stream that delivers ONE event and then goes
// silent. That is the inter-chunk timeout's job (`resetResponseTimeout`) and a
// different control with a different budget. It is named here because the two
// were conflated in the original wiring.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useStreamingChat } from '../useStreamingChat';

/** useStreamingChat.ts CONNECTION_TIMEOUT_MS. */
const CONNECTION_TIMEOUT_MS = 30_000;

let opened = 0;

/** 200 + text/event-stream + a body that never speaks. */
function installOpenThenSilentFetch() {
  opened = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      opened += 1;
      return new Response(
        new ReadableStream<Uint8Array>({ start() { /* silence, deliberately */ } }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }),
  );
}

const MESSAGES = [{ role: 'user' as const, content: 'hello', id: 'm1', timestamp: 0 }];

beforeEach(() => {
  localStorage.clear();
  installOpenThenSilentFetch();
  // BEFORE the hook runs, not after. A fake clock does not adopt timers that
  // were already scheduled on the real one, so installing it after
  // `sendMessage` advances a clock no timeout in this hook is attached to --
  // which reads exactly like the defect under test and would have had this
  // file reporting the fix broken. `shouldAdvanceTime` keeps `waitFor` and the
  // SSE reader's own microtask progression alive.
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('P3-1883 -- an open-then-silent stream arms a timer', () => {
  it('errors at the 30-second connection budget, not at the five-minute safety net', async () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '', onError }));

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });
    await waitFor(() => expect(opened).toBe(1));

    // CALIBRATION, and it is the arm that makes the rest mean something: the
    // socket has OPENED. Before the fix this is the exact moment the control
    // disarmed itself, so a test that advanced the clock without establishing
    // it would be measuring a stream that never connected -- a different
    // failure, which the old guard did handle.
    await waitFor(() => expect(result.current.streamingState).toBe('streaming'));
    expect(onError, 'the stream failed before the clock moved').not.toHaveBeenCalled();

    await act(async () => {
      // One millisecond past the budget. Not a minute past, so a pass here
      // cannot be the five-minute safety net (F-06) or either inter-chunk
      // timeout (2, 3 and 5 minutes) arriving early.
      await vi.advanceTimersByTimeAsync(CONNECTION_TIMEOUT_MS + 1);
    });

    expect(
      onError,
      'the stream opened, said nothing for 30 seconds and nothing fired. That is the '
        + 'state P3-1883 measured: the connection timeout cleared itself at socket-open '
        + 'and the inter-chunk timeout is only reachable from onEvent, so neither timer '
        + 'was armed.',
    ).toHaveBeenCalled();

    const err = onError.mock.calls[0][0] as Error;
    expect(
      err.message,
      `the stream ended, but with "${err.message}" -- the control that fired is not the `
        + 'control this row is about',
    ).toMatch(/did not respond within 30 seconds/);

    expect(result.current.streamingState).toBe('error');
  });

  it('a stream that is still short of the budget has not been touched', async () => {
    // The other direction. A control that fires too early is a worse product
    // than one that fires too late, and an off-by-one in the guard would pass
    // the case above while cutting off every slow first token.
    const onError = vi.fn();
    const { result } = renderHook(() => useStreamingChat({ apiUrl: '', onError }));

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });
    await waitFor(() => expect(result.current.streamingState).toBe('streaming'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECTION_TIMEOUT_MS - 1_000);
    });

    expect(onError, 'the connection timeout fired a second early').not.toHaveBeenCalled();
    expect(result.current.streamingState).toBe('streaming');
  });
});
