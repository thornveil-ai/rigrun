// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// web-search-provenance — FINISH.md P0-1642.
//
// THE MEASUREMENT THIS EXISTS FOR
// -------------------------------
// Packaged app, egress blocked. The user switched Web search on and asked for
// the latest JWST news. The server logged
//
//     STREAM_WEB_SEARCH_ERROR | ... proxyconnect tcp: dial tcp 127.0.0.1:1 ... refused
//
// and the screen showed the Web search badge lit for the whole turn above a
// confident, uncited answer out of the model's training data. Nothing said the
// search had not happened, because nothing on the wire said it.
//
// The Go half now emits `web_search_status` once per turn. This module is the
// one place that turns that record into a UI decision, so the composer pill and
// the message notice cannot disagree about what happened.
//
// WHY THIS RETURNS TOKENS AND NOT SENTENCES
// -----------------------------------------
// Same rule as `incomplete-answer.ts` (P0-215) and `parseChatFailureOffers`
// (P0-194): the decision travels as `'error'` and `'regenerate'`, never as
// "The web search did not run". Labels resolve in the component through `t()`,
// so the Arabic build renders Arabic and a status persisted on a message
// envelope by one build stays readable by a build in another language.
//
// WHY `ok` PRODUCES NO NOTICE
// ---------------------------
// A banner under every successful turn is a banner nobody reads, and this
// repository has filed that failure twice already as "a gate that is usually
// red is one people learn to ignore". The successful case is already visible:
// the answer carries links. The event still ARRIVES on success -- that is what
// lets a client tell "the search worked" from "this server is too old to say" --
// it simply does not produce a notice.
//
// WHY THE OFFER DIFFERS BY STATUS
// -------------------------------
// The same discipline P0-1646 is about: do not offer a control that cannot
// work.
//
//   error     the search was attempted and the transport failed. Retrying is a
//             real remedy, so the notice offers to regenerate the turn.
//   empty     the search ran and the chain returned nothing. Retrying the same
//             query against the same chain is the definition of no remedy, so
//             there is NO offer -- only the statement that the answer is
//             unsourced.
//   blocked   policy refused it. Retrying is refused identically. No offer.
//   skipped   the server declined to search this query. Retrying is declined
//             identically. No offer.
// ---------------------------------------------------------------------------

import type { WebSearchStatusEvent } from '@rigrun/network';
import type { ToolCall } from '@/stores/toolsStore';

/** The statuses the server can report. Mirrors `websearch_status.go`. */
export type WebSearchStatus = WebSearchStatusEvent['status'];

export interface WebSearchProvenance {
  /** Which sentence the component renders. */
  status: Exclude<WebSearchStatus, 'ok'>;
  /** Why, as a machine token. Rendered only when a label for it exists. */
  reason: string;
  /** The transport error verbatim, when there was one. Never translated. */
  detail: string | null;
  /** The only action that can help, or null when none can. */
  offer: 'regenerate' | null;
}

/** Every status this build knows how to render. */
const KNOWN: readonly WebSearchStatus[] = ['ok', 'empty', 'skipped', 'blocked', 'error'];

/**
 * Read a turn's web-search record off a message envelope.
 *
 * Returns null when there is nothing to say: the turn never asked for a search,
 * the search succeeded, or the record is a shape this build does not recognise.
 * That last case is deliberate and it is the P3-159 rule applied to a payload
 * rather than an event name -- rendering a status token we do not have a
 * sentence for would put a raw identifier in front of a user.
 */
export function describeWebSearch(
  metadata: unknown,
): WebSearchProvenance | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as Record<string, unknown>).web_search_status;
  if (!raw || typeof raw !== 'object') return null;

  const record = raw as Record<string, unknown>;
  const status = record.status;
  if (typeof status !== 'string') return null;
  if (!KNOWN.includes(status as WebSearchStatus)) return null;
  if (status === 'ok') return null;

  const reason = typeof record.reason === 'string' ? record.reason : '';
  const detail = typeof record.detail === 'string' && record.detail !== ''
    ? record.detail
    : null;

  return {
    status: status as Exclude<WebSearchStatus, 'ok'>,
    reason,
    detail,
    offer: status === 'error' ? 'regenerate' : null,
  };
}

/**
 * Whether the composer's web-search pill should retract its claim.
 *
 * The pill says "your message text will be sent to an external search engine".
 * After a turn where that did not happen, the pill is the only thing on screen
 * still asserting the capability, and the best evidence about the next send is
 * what the last send actually did.
 *
 * `null` in, `false` out: no turn has asked for a search yet, so there is
 * nothing to retract. An unmeasured capability is not a failed one.
 */
export function webSearchPillIsRetracted(
  last: WebSearchStatusEvent | null | undefined,
): boolean {
  if (!last) return false;
  if (!KNOWN.includes(last.status)) return false;
  return last.status === 'error' || last.status === 'empty';
}

/**
 * R1(b): inspect agentic tool calls on an assistant turn and return the
 * failure reason if WebSearch ran and failed without any later WebSearch
 * call succeeding.
 *
 * Returns null when no WebSearch tool call was made, when any WebSearch call
 * in the turn succeeded, or while a search call is still pending/running.
 */
export function failedWebSearchToolReason(
  calls: ReadonlyArray<ToolCall> | null | undefined,
): string | null {
  if (!calls || calls.length === 0) return null;
  const searchCalls = calls.filter(
    (tc) => tc.toolName === 'WebSearch' || tc.toolName === 'web_search',
  );
  if (searchCalls.length === 0) return null;

  const anySucceeded = searchCalls.some(
    (tc) =>
      !tc.isError &&
      tc.status === 'complete' &&
      (!tc.outcome || tc.outcome === 'ok'),
  );
  if (anySucceeded) return null;

  let lastFailure: ToolCall | null = null;
  for (const tc of searchCalls) {
    if (tc.outcome === 'rejected' || tc.outcome === 'approval_timeout') {
      continue;
    }
    if (
      tc.isError ||
      tc.status === 'error' ||
      tc.outcome === 'failed' ||
      tc.outcome === 'blocked'
    ) {
      lastFailure = tc;
    }
  }
  if (!lastFailure) return null;

  const raw = typeof lastFailure.output === 'string' ? lastFailure.output : '';
  const cleaned = raw
    .replace(/^(?:search failed|web search error):\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  if (!cleaned) return 'search provider unavailable';
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}
