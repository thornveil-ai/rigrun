// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-920 -- "all" meant fifty, five hundred times.
//
// `listAllConversationIds` paged with `?limit=50&cursor=<id>`. The handler for
// GET /api/v1/conversations reads `after` (`parseChatCursor`,
// go-server/internal/server/chat_handlers.go:51); nothing in the Go tree reads
// `cursor` on that route, and `paginateMetas` leaves `startIdx` at 0 when its
// `after` is empty. So every request returned PAGE ONE with the same non-empty
// `next_cursor`, the loop ran its full 500-iteration bound -- 500 HTTP
// requests -- and handed back the same 50 ids 500 times.
//
// Its two callers are "Export all data" and "Delete all conversations".
// Somebody backing up before wiping a machine got 50 conversations and a
// success message.
//
// WHY THIS FILE, WHEN TWO TESTS ALREADY PAGED 63 CONVERSATIONS
// ============================================================
// Because both of those fixtures parsed `cursor=`. They were written from the
// CLIENT, so they could not disagree with it -- a 63-conversation corpus
// proved nothing at all. Those fixtures now serve
// `__tests__/fake-conversation-list.ts`, which is modelled on `paginateMetas`
// and IGNORES an unread parameter exactly as Go ignores it.
//
// This file drives the loop directly and asserts the two things a corpus
// smaller than a page cannot see: that it reaches the last id past several
// page boundaries, and that its two failure exits are LOUD. A loop that
// returns a short list from a function named "all" is the defect, whether the
// list is short because a parameter was ignored or because a bound ran out.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
  serveConversationPage,
  fakeConversationIds,
  SERVER_CURSOR_PARAM,
} from './fake-conversation-list';

/** Every list request the loop issued, in order. */
let requests: string[] = [];
/** The corpus the fake server holds for the current test. */
let corpus: string[] = [];
/** Replaces the fake server entirely, for the two pathological backends. */
let handler: ((path: string) => unknown) | null = null;

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: async (p: string) => {
      requests.push(p);
      if (handler) return handler(p);
      return serveConversationPage(p, corpus);
    },
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { listAllConversationIds, ConversationEnumerationError } from '../export-utils';
import { apiFetch } from '@/lib/api';

beforeEach(() => {
  requests = [];
  corpus = [];
  handler = null;
});

describe('P0-920: listAllConversationIds enumerates every conversation', () => {
  // 137 is THREE pages of 50 plus a remainder. Two pages is not enough: a loop
  // that sends the right parameter name but reuses the FIRST cursor forever
  // passes a two-page test and fails this one.
  const THREE_PAGES = 137;

  it('returns every id, in order, across three page boundaries', async () => {
    corpus = fakeConversationIds(THREE_PAGES);

    const ids = await listAllConversationIds();

    expect(ids.length).toBe(THREE_PAGES);
    expect(ids).toEqual(corpus);
    // The named consequence: the fiftieth conversation is not the last one.
    expect(ids.length).toBeGreaterThan(50);
    expect(ids[136]).toBe(corpus[136]);
    expect(new Set(ids).size).toBe(THREE_PAGES);
  });

  it('issues exactly one request per page, each naming the parameter the handler reads', async () => {
    corpus = fakeConversationIds(THREE_PAGES);

    await listAllConversationIds();

    expect(requests).toEqual([
      '/conversations?limit=50',
      `/conversations?limit=50&${SERVER_CURSOR_PARAM}=${corpus[49]}`,
      `/conversations?limit=50&${SERVER_CURSOR_PARAM}=${corpus[99]}`,
    ]);
    // The defect's signature was 500 requests for one page of data.
    expect(requests.length).toBe(3);
    for (const r of requests.slice(1)) expect(r).not.toContain('cursor=');
  });

  it('enumerates a 600-conversation corpus in twelve requests', async () => {
    // The bound question asked directly: 600 conversations is 12 pages, well
    // inside MAX_CONVERSATION_PAGES, so the cap is not what a real user meets.
    corpus = fakeConversationIds(600);

    const ids = await listAllConversationIds();

    expect(ids.length).toBe(600);
    expect(ids[599]).toBe(corpus[599]);
    expect(requests.length).toBe(12);
  });

  it('stops after one request when the whole corpus fits on a page', async () => {
    // `next_cursor` is omitted entirely on the last page (`omitempty`), so the
    // predicate has to read an ABSENT key as "no more". Reading it as
    // `!== null` is how a single-page corpus used to page forever.
    corpus = fakeConversationIds(7);

    const ids = await listAllConversationIds();

    expect(ids).toEqual(corpus);
    expect(requests.length).toBe(1);
  });

  it('returns an empty list, not an error, for a user with no conversations', async () => {
    corpus = [];

    expect(await listAllConversationIds()).toEqual([]);
    expect(requests.length).toBe(1);
  });
});

describe('P0-920: a short list is reported, never returned', () => {
  it('refuses rather than looping when the server ignores the paging parameter', async () => {
    // THE DEFECT, REPRODUCED AS A SERVER. This backend behaves exactly as the
    // real one did for the old client: it never advances, and it keeps saying
    // there is more. The old loop's answer was 500 requests and 50 ids
    // returned as "all".
    const all = fakeConversationIds(137);
    handler = () => ({
      items: all.slice(0, 50).map((id) => ({ id })),
      next_cursor: all[49],
      total: all.length,
    });

    await expect(listAllConversationIds()).rejects.toThrow(ConversationEnumerationError);

    // It costs two requests to detect, not five hundred.
    expect(requests.length).toBe(2);
    // And it says which request stalled, naming the parameter -- the thing a
    // reader needs to find the cause.
    await expect(listAllConversationIds()).rejects.toThrow(
      `GET /conversations?limit=50&${SERVER_CURSOR_PARAM}=${all[49]}`,
    );
  });

  it('refuses rather than truncating when the page bound runs out', async () => {
    // A backend that always advances and never ends. The old loop fell out of
    // the `for` and returned 25,000 ids from a function whose contract is
    // "every conversation" -- silently short, which is the same harm one order
    // of magnitude up.
    let n = 0;
    handler = () => {
      const items = Array.from({ length: 50 }, () => ({ id: `conv_${n++}` }));
      return { items, next_cursor: items[items.length - 1].id, total: 10_000_000 };
    };

    await expect(listAllConversationIds()).rejects.toThrow(ConversationEnumerationError);
    // The bound is real: it stops, and it stops where it says it does.
    expect(requests.length).toBe(500);
  });

  it('stops without error when the server reports more but returns nothing', async () => {
    // An empty page ends the walk. It cannot be a stall -- there is nothing to
    // have already seen -- and treating it as one would turn an ordinary
    // boundary into a user-visible failure.
    let call = 0;
    const all = fakeConversationIds(50);
    handler = () => {
      call++;
      if (call === 1) return { items: all.map((id) => ({ id })), next_cursor: all[49], total: 99 };
      return { items: [], next_cursor: all[49], total: 99 };
    };

    expect(await listAllConversationIds()).toEqual(all);
    expect(requests.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// THE DEFECT ITSELF, MEASURED
// ---------------------------------------------------------------------------

/**
 * `listAllConversationIds` exactly as it stood at 0ad2f002, verbatim.
 *
 * Kept because the harm is a NUMBER and a number is worth more than a
 * paragraph: run against a fake that pages the way `paginateMetas` pages, this
 * body issues 500 requests and returns the same 50 ids, and reports no error
 * at all. The two fixtures that were supposed to cover it could not see any of
 * that, because both of them parsed the client's `cursor=`.
 *
 * It is not dead code: the assertions below are the only place in the tree
 * that states, as a measurement, what "Export all data" and "Delete all
 * conversations" actually did.
 */
async function listAllConversationIdsAsShipped(): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 500; page++) {
    const path: string = cursor
      ? `/conversations?limit=50&cursor=${encodeURIComponent(cursor)}`
      : '/conversations?limit=50';
    const result = await apiFetch<{ items: { id: string }[]; next_cursor: string | null }>(path);
    const items = result.items ?? [];
    for (const item of items) if (item?.id) ids.push(item.id);
    cursor = result.next_cursor ?? null;
    if (!cursor || items.length === 0) break;
  }
  return ids;
}

describe('P0-920: what the shipped loop did, as a measurement', () => {
  it('made 500 requests and returned the same 50 conversations, silently', async () => {
    corpus = fakeConversationIds(137);

    const ids = await listAllConversationIdsAsShipped();

    // 500 HTTP requests for one page of data.
    expect(requests.length).toBe(500);
    // Every request after the first asked for page one again, because the
    // server does not read `cursor` on this route and `paginateMetas` leaves
    // startIdx at 0.
    for (const r of requests.slice(1)) {
      expect(r).toBe(`/conversations?limit=50&cursor=${corpus[49]}`);
    }
    // 25,000 ids, 50 distinct -- the first page, five hundred times.
    expect(ids.length).toBe(25_000);
    expect(new Set(ids).size).toBe(50);
    // 87 of 137 conversations were never named. Someone backing up before
    // wiping a machine kept 50 of them, and was told it worked.
    expect(new Set(ids).size).toBeLessThan(corpus.length);
    for (const missing of corpus.slice(50)) expect(ids).not.toContain(missing);
  });

  it('is the same corpus the corrected loop enumerates in three requests', async () => {
    // Side by side on ONE fixture, so the difference is the loop and nothing
    // else: 500 requests and 50 distinct ids, against 3 requests and 137.
    corpus = fakeConversationIds(137);

    const shipped = await listAllConversationIdsAsShipped();
    const shippedRequests = requests.length;
    requests = [];
    const fixed = await listAllConversationIds();

    expect(new Set(shipped).size).toBe(50);
    expect(shippedRequests).toBe(500);
    expect(fixed.length).toBe(137);
    expect(requests.length).toBe(3);
  });
});
