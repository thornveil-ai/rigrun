// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * GET /api/v1/conversations, paged the way THE GO SERVER pages it.
 *
 * FINISH.md P0-920. This file exists because two test fixtures had each
 * re-derived this endpoint by hand, and both of them derived it FROM THE
 * CLIENT:
 *
 *     // delete-all-conversations.test.tsx:62
 *     // export-all-and-secure-storage.test.tsx:83
 *     const cursor = /cursor=([^&]+)/.exec(p)?.[1];
 *
 * with the comment "the conversation list, paged exactly as the backend pages
 * it". The backend does not page it that way and never did: `parseChatCursor`
 * (`go-server/internal/server/chat_handlers.go:51`) reads **`after`**, and
 * nothing in the Go tree reads `cursor` on this route. A fake backend built to
 * agree with the caller cannot disagree with the caller, so a 63-conversation
 * fixture -- a fixture large enough to prove paging -- certified a loop that
 * fetched page one five hundred times.
 *
 * So this is written against the SERVER, and deliberately
 * BUG-FOR-BUG-FAITHFUL: a query parameter the Go handler does not read is
 * IGNORED here exactly as Go ignores it, rather than raising. Raising would be
 * a nicer fixture and a worse one -- the defect under test is precisely what a
 * real server does when it is handed a name it has never heard of, and a
 * fixture that throws tests the fixture's opinion instead of the product's
 * behaviour.
 *
 * @see paginateMetas, `go-server/internal/chat/store.go:640-682`
 */

/**
 * The forward-paging parameter, spelled as `parseChatCursor` reads it.
 *
 * This is a LITERAL on purpose. It must not import
 * `CONVERSATION_CURSOR_PARAM` from the product: the product constant is the
 * thing under test, and a fixture that imports it agrees with the client by
 * construction -- which is the exact failure this file was extracted to end.
 * Keeping the spelling in two independent places, with
 * `scripts/paging-contract-gate.mjs` pinning the PRODUCT one to the Go source,
 * is what makes disagreement possible.
 */
export const SERVER_CURSOR_PARAM = 'after';

/** `parseChatCursor`'s default when `limit` is absent or unparseable. */
export const SERVER_DEFAULT_LIMIT = 20;

/** `parseChatCursor`'s DoS cap: "if limit > 100 { limit = 100 }". */
export const SERVER_MAX_LIMIT = 100;

/** One page, in the JSON shape `chat.PagedResult[ConversationMeta]` marshals. */
export interface FakeConversationPage {
  items: { id: string }[];
  next_cursor?: string;
  prev_cursor?: string;
  total: number;
}

/**
 * Serve one page of `allIds` for the request path `requestPath`.
 *
 * `requestPath` is what the product passed to `apiFetch` -- e.g.
 * `/conversations?limit=50&after=conv_x`. Everything after `?` is parsed with
 * URLSearchParams, so a name the handler does not read simply has no effect,
 * as on the wire.
 */
export function serveConversationPage(
  requestPath: string,
  allIds: readonly string[],
): FakeConversationPage {
  const query = new URLSearchParams(requestPath.split('?')[1] ?? '');

  // parseChatCursor: a positive integer wins, anything else leaves the default.
  let limit = SERVER_DEFAULT_LIMIT;
  const rawLimit = query.get('limit');
  if (rawLimit) {
    const parsed = Number.parseInt(rawLimit, 10);
    if (Number.isFinite(parsed) && parsed > 0) limit = parsed;
  }
  if (limit > SERVER_MAX_LIMIT) limit = SERVER_MAX_LIMIT;

  const total = allIds.length;

  // paginateMetas: `after` names an id, and the page starts at the one AFTER
  // it. An `after` that names nothing leaves startIdx at 0 -- Go's loop simply
  // never matches -- which is why an ignored parameter yields page one forever
  // rather than an error.
  const after = query.get(SERVER_CURSOR_PARAM) ?? '';
  let startIdx = 0;
  if (after !== '') {
    const at = allIds.indexOf(after);
    if (at >= 0) startIdx = at + 1;
  }

  if (startIdx >= total) return { items: [], total };

  const endIdx = Math.min(startIdx + limit, total);
  const page = allIds.slice(startIdx, endIdx).map((id) => ({ id }));

  const out: FakeConversationPage = { items: page, total };
  // `NextCursor` is set IF AND ONLY IF `endIdx < total`, and it is the id of
  // the last item on this page. `omitempty` means the key is absent otherwise.
  if (endIdx < total) out.next_cursor = page[page.length - 1].id;
  if (startIdx > 0) out.prev_cursor = allIds[startIdx - 1];
  return out;
}

/** `conv_0000000000000000` .. -- ids that sort the way the store's do. */
export function fakeConversationIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `conv_${String(i).padStart(16, '0')}`);
}
