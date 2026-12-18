// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Accumulation state for a streaming assistant answer.
 */
export interface ContentAccumulator {
  content: string;
  /**
   * How many content_delta EVENTS have been folded in. Not a token count.
   *
   * FINISH.md P3-280. This field was called `tokens`, and useStreamingChat used
   * it as the fallback whenever the server's usage block was absent -- so a
   * count of SSE frames was rendered under the label "N tokens" in the message
   * footer. A frame is not a token: the backend coalesces, the adapter splits
   * reasoning from content, and a reconnect resets the run. The server goes out
   * of its way to send NOTHING rather than a zero when it does not know the
   * usage (streamUsage returns nil, "absent means unknown"), and this was the
   * value that filled the hole it deliberately left.
   *
   * Renamed so it cannot be mistaken for a measurement again.
   */
  deltas: number;
  /** Upstream response id of the generation these bytes belong to. */
  generationId?: string;
}

/**
 * Fold one content delta into the accumulator.
 *
 * Reconnect duplication guard.
 *
 * The SSE client re-POSTs the ORIGINAL request body when it reconnects, so the
 * server has no idea a partial answer was already delivered and generates a
 * fresh one from the top. The server does keep a replay buffer, but it is keyed
 * on a response id the client never sends back, so it never matches and never
 * replays.
 *
 * The accumulator used to be a bare `+=`. A dropped connection therefore
 * produced the answer twice, concatenated, with the seam somewhere mid-sentence
 * — and the longer the answer, the likelier the drop.
 *
 * A change in upstream response id means a different generation. What came
 * before is superseded, not continued, so it is discarded: the new generation
 * is complete in itself while the partial by definition is not. Keeping the
 * partial would corrupt a correct answer; dropping it costs only tokens already
 * shown.
 *
 * Deltas with no generation id (older servers, or events synthesized locally)
 * append as before, so this can never make a working stream worse.
 */
export function applyContentDelta(
  acc: ContentAccumulator,
  delta: { content: string; generation_id?: string },
): ContentAccumulator {
  const genId = delta.generation_id;
  const restarted = Boolean(genId && acc.generationId && genId !== acc.generationId);

  const base = restarted
    ? { content: '', deltas: 0 }
    : { content: acc.content, deltas: acc.deltas };

  return {
    content: base.content + delta.content,
    deltas: base.deltas + 1,
    generationId: genId ?? acc.generationId,
  };
}

/** A fresh accumulator for a new send. */
export function newContentAccumulator(): ContentAccumulator {
  return { content: '', deltas: 0, generationId: undefined };
}
