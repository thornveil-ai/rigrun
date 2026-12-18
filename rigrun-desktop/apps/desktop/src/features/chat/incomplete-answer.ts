// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// incomplete-answer — FINISH.md P0-215.
//
// THE MEASUREMENT THIS EXISTS FOR
// -------------------------------
// The whole truncation chain is built and correct. `llamacpp_translate.go`
// sets DoneReason from the upstream; the synthesised `[DONE]` no longer
// overwrites it with "stop"; `server.go` publishes WHICH limit ended the answer
// rather than a boolean; `openapi.yaml` declares `truncated`;
// `internal/backend/done_reason.go` exports `IsIncompleteDoneReason`, the
// predicate every reader wanted. On this side the SSE translator lifts
// `finish_reason` into a `content_stop` event and `useStreamingChat` writes it
// onto `ChatMessage.finishReason` at two sites.
//
// And `ChatMessage.finishReason` was READ BY NOBODY. `useSendMessage.onComplete`
// destructures the token counts, the model, the latency telemetry and the
// routing reason off that same object and never touches the one field that says
// whether the text is finished. So a half-answer was persisted, reloaded and
// rendered as a complete one — which is the exact defect P0-211 fixed at the
// server and the exact reason it was worth fixing.
//
// This is the fifth consecutive wave to find a correct signal dying at its
// final consumer: `detail` dropped at the IPC, eight unread bridge fields, the
// problem type destroyed in a catch block, `rolling_alias` ignored in favour of
// port arithmetic, and now this. So the rule this module encodes is that a
// signal is not "handled" until something a USER can see changes.
//
// WHY THIS FILE RETURNS TOKENS AND NOT SENTENCES
// ----------------------------------------------
// Same rule as `parseChatFailureOffers` / `ChatErrorOffers` (P0-194): the
// decision travels as `'continue'` and `'length'`, never as "Answer was cut
// off". Labels are resolved in the component through `t()`, so the Arabic build
// renders Arabic, and so a value persisted on a message envelope by one build
// is still readable by a build in another language.
//
// WHY THE OFFER DIFFERS BY REASON
// -------------------------------
// server.go says it in its own words: "'length' means the reply budget ran out
// and continuing is possible; 'truncated' means nobody said why and continuing
// may not be." That distinction is the whole reason P0-211 carried the REASON
// instead of a boolean, and throwing it away here would waste it a second time.
//
//   length          the reply budget ran out mid-word. The conversation is
//                   intact and the model can pick the sentence back up, so the
//                   product offers to CONTINUE — a real follow-up turn, not a
//                   badge.
//   truncated       something ended the stream without saying why: a policy
//                   gate, a crashed worker, a proxy timeout. Asking the model
//                   to continue from a severed answer may hit the same wall, so
//                   the honest offer is to REGENERATE the turn.
//   content_filter  an upstream filter stopped it. Neither continuing nor
//                   regenerating is a fix and offering one would be a lie about
//                   what the product can do, so there is NO action — only the
//                   statement that the text is a fragment.
//
// WHY THE RESERVE MARKER SUPPRESSES ALL OF IT
// -------------------------------------------
// P0-210 (43A) already handles ONE specific case in band: when a thinking model
// spends its whole budget reasoning, the reserve pass answers and, if the
// reserve also runs out, the server APPENDS a marker to the message text —
// "Answer cut short. `model` spent its whole reasoning budget…" — and publishes
// finish_reason "length" so this plumbing sees it too.
//
// Both things firing on one turn would tell the user the same thing twice in
// two different voices, one of them inside the answer. The marker is more
// specific (it names the model, the reserve size and the depth control that
// would fix it), so the marker wins and the general notice stands down.
//
// The suppression is a text match, and that is a deliberate compromise with a
// named cost. The server does not distinguish reserve-partial from an ordinary
// budget overrun on the wire — both are finish_reason "length" — so the only
// available evidence that 43A already spoke is 43A's own words. The sentinel is
// therefore the invariant PREFIX of the marker (no format verbs in it), and
// `__tests__/p0-215-truncation-is-rendered.test.ts` reads reply_reserve.go and
// fails if the Go format string stops starting with these bytes. If a model
// ever emits the sentinel itself the cost is one suppressed badge on a message
// that already says it was cut short — the conservative direction.
// ---------------------------------------------------------------------------

/**
 * The done reasons that mean the text already on screen is UNFINISHED.
 *
 * Mirrors `backend.IsIncompleteDoneReason` in
 * go-server/internal/backend/done_reason.go, member for member.
 * `tool_calls` is deliberately absent there and absent here: the turn
 * continues, but the emitted text is a whole unit.
 */
/**
 * FINISH.md P0-239. The one reason in this list that is NOT a server verdict.
 *
 * The other three arrive on the wire as `finish_reason`; this one is written by
 * `useSendMessage.cancel()` when the user presses Stop and the partial text is
 * persisted. It exists because persisting a stopped answer WITHOUT it would
 * reintroduce P0-215 through the back door: a fragment that reloads looking
 * like a finished reply. None of the three server reasons could be borrowed
 * honestly — `length` claims a budget ran out, `truncated` claims nobody said
 * why, `content_filter` names a filter — and all three would be lies about a
 * deliberate act by the person reading.
 *
 * It is a distinct token rather than a boolean for the same reason the others
 * are: the decision travels as data and the words are resolved through `t()`.
 */
export const STOPPED_BY_USER_FINISH_REASON = 'stopped';

export const INCOMPLETE_FINISH_REASONS = [
  'length',
  'content_filter',
  'truncated',
  STOPPED_BY_USER_FINISH_REASON,
] as const;

export type IncompleteFinishReason = (typeof INCOMPLETE_FINISH_REASONS)[number];

/** What RigRun can offer to DO about a cut-off answer, as a token. */
export type IncompleteOffer = 'continue' | 'regenerate';

export interface IncompleteAnswer {
  /** Which limit ended the answer. Never widened to a boolean. */
  reason: IncompleteFinishReason;
  /** The action to offer, or null when nothing this product can do would help. */
  offer: IncompleteOffer | null;
}

/**
 * The invariant leading bytes of `server.ReplyReservePartialMarker`.
 *
 * Deliberately short and verb-free: everything after this point in the Go
 * format string interpolates the model, the reserve size and the depth.
 */
export const REPLY_RESERVE_MARKER_SENTINEL = '_Answer cut short.';

/** True when P0-210's in-band reserve marker is already in the message text. */
export function hasReplyReserveMarker(text: string | null | undefined): boolean {
  return typeof text === 'string' && text.includes(REPLY_RESERVE_MARKER_SENTINEL);
}

/**
 * True when `reason` says the rendered text stops mid-thought.
 *
 * Unknown values are NOT incomplete. A build that meets a reason minted by a
 * newer server degrades to saying nothing rather than to a warning it cannot
 * explain — the same degradation rule `parseChatFailureOffers` uses.
 */
export function isIncompleteFinishReason(reason: unknown): reason is IncompleteFinishReason {
  return (
    typeof reason === 'string' &&
    (INCOMPLETE_FINISH_REASONS as readonly string[]).includes(reason)
  );
}

/**
 * The state to render for one assistant message, or null when there is nothing
 * to say.
 *
 * Returns null for a finished answer, for an unknown reason, and for a turn
 * P0-210 already marked in band — the last one is what keeps the general notice
 * and the reserve marker from both firing on the same turn.
 */
export function describeIncompleteAnswer(
  finishReason: unknown,
  text: string | null | undefined,
): IncompleteAnswer | null {
  if (!isIncompleteFinishReason(finishReason)) return null;
  if (hasReplyReserveMarker(text)) return null;
  switch (finishReason) {
    case 'length':
      return { reason: 'length', offer: 'continue' };
    case 'truncated':
      return { reason: 'truncated', offer: 'regenerate' };
    case 'content_filter':
      return { reason: 'content_filter', offer: null };
    case STOPPED_BY_USER_FINISH_REASON:
      // P0-239. The user ended this on purpose, so the notice states the fact
      // rather than warning about it — and Continue is offered because the
      // conversation is intact and resuming is exactly what a person who
      // stopped early might want next. Regenerate would throw away the text
      // this row exists to keep.
      return { reason: STOPPED_BY_USER_FINISH_REASON, offer: 'continue' };
  }
}

/**
 * Read the finish reason off a persisted message envelope.
 *
 * It lives in `metadata`, beside `ttftMs` / `tokensPerSec` / `routing`, for the
 * reason `useSendMessage` gives for those: the chat-engine `Message` shape is a
 * backend-mirrored contract and metadata is its escape hatch for optional
 * per-message facts. Being in metadata is also what makes it survive a reload,
 * which matters here more than for a latency badge — a conversation reopened
 * tomorrow must still say which of its answers are fragments.
 */
export function finishReasonFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = (metadata as Record<string, unknown>).finishReason;
  return typeof value === 'string' && value.length > 0 ? value : null;
}
