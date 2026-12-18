// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-45 / P3-54 — "the list reaches every conversation".
 *
 * The round trip this file asserts is the one the ledger row states: **with N
 * conversations on the server, the list can reach the Nth.** Not "a second
 * fetch fired" — a second fetch fired under the old code too, and loaded
 * nothing.
 *
 * Three things are proven here and each fails on its own when reverted:
 *
 * 1. **The parameter name.** `loadMoreConversations` sent `cursor=<id>`. The
 *    handler behind `/api/v1/conversations` reads `after` and `before` and has
 *    never read `cursor` (go-server/internal/server/chat_handlers.go:39-55), so
 *    every "load more" re-requested page one, `dedupeById` dropped all 50
 *    duplicates, and the cursor advanced to the id it already held. The fake
 *    server below implements the REAL rule and therefore reproduces that.
 * 2. **`next_cursor` omission.** Go tags it `omitempty`, so the key is ABSENT
 *    on the last page; the client type declares it non-optional, so the old
 *    `result.next_cursor !== null` read `undefined !== null` and was `true`.
 *    The fake server omits the key, like the real one.
 * 3. **The caller.** `loadMoreConversations` had zero production callers. The
 *    list now has a trailing row that calls it, and an IntersectionObserver
 *    that presses it when it scrolls into view.
 *
 * The fake server is a port of `paginateMetas`
 * (go-server/internal/chat/store.go:633-680). `pins-the-real-server-contract`
 * at the bottom of this file reads that Go source and fails if the port stops
 * being true — a cross-module assumption is gated, not assumed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import fs from 'fs';
import path from 'path';
import type { ConversationMeta, PagedResult } from '@rigrun/chat-engine';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

import { useConversationStore } from '@/stores/conversationStore';
import { ConversationList } from '../conversation-list';

// ---------------------------------------------------------------------------
// The corpus, and the fake server that pages it the way go-server does.
// ---------------------------------------------------------------------------

/** The count the round trip is measured against. 60 > PAGE_SIZE (50). */
const CORPUS = 60;

function corpus(n: number): ConversationMeta[] {
  const base = Date.UTC(2026, 0, 1, 12, 0, 0);
  return Array.from({ length: n }, (_, i) => ({
    id: `conv-${String(i).padStart(3, '0')}`,
    title: `Conversation ${i + 1}`,
    model: 'test-model',
    preview: '',
    classification: 'unclassified',
    pinned: false,
    archived: false,
    project_id: null,
    message_count: 1,
    total_tokens: 0,
    total_cost: 0,
    // Descending updated_at, matching the server's own ordering.
    created_at: new Date(base - i * 1000).toISOString(),
    updated_at: new Date(base - i * 1000).toISOString(),
  })) as unknown as ConversationMeta[];
}

interface ServerLog {
  urls: string[];
}

/**
 * A faithful port of go-server/internal/chat/store.go `paginateMetas`:
 *
 *   - the forward cursor query parameter is `after`, and it is a conversation
 *     ID; `cursor` is not a parameter this server has;
 *   - `next_cursor` is set to the last item's ID **only if** `endIdx < total`,
 *     and is OMITTED (not null, not "") otherwise, because Go tags it
 *     `json:"next_cursor,omitempty"`;
 *   - `total` is the size of the whole corpus and is always present.
 */
function installFakeServer(items: ConversationMeta[]): ServerLog {
  const log: ServerLog = { urls: [] };
  mockApiFetch.mockImplementation(async (rawPath: string) => {
    log.urls.push(rawPath);
    const url = new URL(rawPath, 'http://127.0.0.1:8787/api/v1/');
    if (!url.pathname.endsWith('/conversations')) {
      throw new Error(`fake server got an unexpected path: ${rawPath}`);
    }
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '20') || 20, 100);
    const after = url.searchParams.get('after') ?? '';

    let startIdx = 0;
    if (after !== '') {
      const at = items.findIndex((m) => m.id === after);
      if (at >= 0) startIdx = at + 1;
    }
    const total = items.length;
    const endIdx = Math.min(startIdx + limit, total);
    if (startIdx >= total) {
      // `omitempty` — no next_cursor key at all.
      return { items: [], total } as unknown as PagedResult<ConversationMeta>;
    }
    const page = items.slice(startIdx, endIdx);
    const result: Record<string, unknown> = { items: page, total };
    if (endIdx < total) result.next_cursor = page[page.length - 1].id;
    return result as unknown as PagedResult<ConversationMeta>;
  });
  return log;
}

// ---------------------------------------------------------------------------
// A controllable IntersectionObserver. jsdom has none (measured: `typeof
// IntersectionObserver === 'undefined'`), so the component's observer branch is
// otherwise unreachable in this environment and the auto-load could ship
// unexercised.
// ---------------------------------------------------------------------------

type IOCallback = (entries: Array<{ isIntersecting: boolean; target: Element }>) => void;

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  observed: Element[] = [];
  disconnected = false;
  constructor(
    public cb: IOCallback,
    public options?: { root?: Element | null; rootMargin?: string },
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.observed.push(el);
  }
  unobserve() {}
  disconnect() {
    this.disconnected = true;
  }
  /** Fire as if every observed element had scrolled into view. */
  enter() {
    this.cb(this.observed.map((target) => ({ isIntersecting: true, target })));
  }
}

function liveObserver(): FakeIntersectionObserver | undefined {
  return FakeIntersectionObserver.instances.filter((o) => !o.disconnected).at(-1);
}

// ---------------------------------------------------------------------------
// Harness: the same wiring sidebar.tsx has — the store is the source of rows.
// ---------------------------------------------------------------------------

function Harness({ sortMatchesServerOrder = true }: { sortMatchesServerOrder?: boolean }) {
  const conversations = useConversationStore((s) => s.conversations);
  return (
    <ConversationList
      conversations={conversations}
      activeConversationId={null}
      focusedIndex={-1}
      focusOffset={0}
      isPendingDelete={() => false}
      onSelect={() => {}}
      onContextAction={() => {}}
      sortMatchesServerOrder={sortMatchesServerOrder}
      isFilteredView={false}
    />
  );
}

/**
 * The reachability instrument, and it is the auditor's own. The list is
 * virtualized: at a jsdom viewport height of 0 the virtualizer renders ZERO
 * rows regardless of how many it holds, so counting DOM rows measures the test
 * environment rather than the product. The scroll spacer's height is what says
 * how far the list can be scrolled, and it is exactly what the live audit
 * measured ("the virtual spacer is exactly 2428px = 28px header + 50 x 48px").
 *
 * Returns the number of 48px conversation rows the spacer accounts for.
 */
function reachableRows(container: HTMLElement): number {
  const spacer = container.querySelector('[role="listbox"]') as HTMLElement | null;
  if (!spacer) return 0;
  const px = parseFloat(spacer.style.height);
  // Spacer height = (#date-header rows x 28) + (#conversation rows x 48). The
  // load-more footer is a SIBLING of the listbox, not a row inside it, so it
  // does not enter this sum.
  const withHeader = (px - 28) / 48;
  return Number.isInteger(withHeader) ? withHeader : px / 48;
}

beforeEach(() => {
  mockApiFetch.mockReset();
  FakeIntersectionObserver.instances = [];
  (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver =
    FakeIntersectionObserver;
  useConversationStore.setState({
    conversations: [],
    hasMoreConversations: false,
    nextConversationCursor: null,
    loadingMoreConversations: false,
    totalConversations: null,
    error: null,
    isLoading: false,
  });
});

afterEach(() => {
  delete (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
});

// ---------------------------------------------------------------------------

describe('P3-45 — the list reaches every conversation', () => {
  it('drives the store from page 1 to conversation 60 against real server paging rules', async () => {
    const items = corpus(CORPUS);
    const log = installFakeServer(items);

    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });

    // The premise, measured rather than assumed: one page is 50 of 60.
    expect(useConversationStore.getState().conversations).toHaveLength(50);
    expect(useConversationStore.getState().totalConversations).toBe(CORPUS);
    expect(useConversationStore.getState().hasMoreConversations).toBe(true);

    // Drain. The loop is bounded so the pre-fix infinite no-op terminates as a
    // failed assertion rather than as a hung test.
    for (let i = 0; i < 10 && useConversationStore.getState().hasMoreConversations; i++) {
      await act(async () => {
        await useConversationStore.getState().loadMoreConversations();
      });
    }

    const state = useConversationStore.getState();
    expect(state.error).toBeNull();
    expect(state.conversations).toHaveLength(CORPUS);
    // THE round trip: the LAST conversation on the server is in hand.
    expect(state.conversations.at(-1)?.title).toBe(`Conversation ${CORPUS}`);
    expect(state.conversations.map((c) => c.id)).toContain('conv-059');
    expect(state.hasMoreConversations).toBe(false);

    // And the request that got it used the parameter the server actually reads.
    expect(log.urls[1]).toContain('after=conv-049');
    expect(log.urls.join(' ')).not.toContain('cursor=');
  });

  it("reaches conversation 1,594 — the owner's actual corpus size", async () => {
    // The ledger row is about a real number: "1,544 of Jesse's 1,594
    // conversations are unreachable from the sidebar". 60 proves the mechanism;
    // this proves it at the size that produced the row, across the 32 pages
    // that size requires.
    const OWNER = 1594;
    const log = installFakeServer(corpus(OWNER));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });
    let pages = 1;
    while (useConversationStore.getState().hasMoreConversations && pages < 200) {
      await act(async () => {
        await useConversationStore.getState().loadMoreConversations();
      });
      pages++;
    }
    const state = useConversationStore.getState();
    expect(state.error).toBeNull();
    expect(state.conversations).toHaveLength(OWNER);
    expect(state.conversations.at(-1)?.title).toBe(`Conversation ${OWNER}`);
    // 1594 / 50 = 31.88 -> 32 requests, no more.
    expect(pages).toBe(Math.ceil(OWNER / 50));
    expect(log.urls).toHaveLength(32);
  });

  it('stops claiming there is more when the server omits next_cursor (omitempty)', async () => {
    installFakeServer(corpus(3));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });
    // 3 of 3, and the key is absent from the payload — not null.
    expect(useConversationStore.getState().conversations).toHaveLength(3);
    expect(useConversationStore.getState().hasMoreConversations).toBe(false);
    expect(useConversationStore.getState().nextConversationCursor).toBeNull();
  });

  it('refuses to spin when a page adds nothing, naming the request', async () => {
    // A server that always claims more and always returns page one — the exact
    // behaviour the `cursor=` bug produced.
    const items = corpus(CORPUS);
    mockApiFetch.mockImplementation(async () => ({
      items: items.slice(0, 50),
      next_cursor: items[49].id,
      total: CORPUS,
    }));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });
    await act(async () => {
      await useConversationStore.getState().loadMoreConversations();
    });
    const state = useConversationStore.getState();
    expect(state.hasMoreConversations).toBe(false);
    expect(state.error).toMatch(/Pagination stalled/);
    expect(state.error).toContain('after=conv-049');
  });

  it('renders a reachable row for every loaded conversation, and grows to 60', async () => {
    installFakeServer(corpus(CORPUS));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });

    const { container } = render(<Harness />);
    expect(reachableRows(container)).toBe(50);

    // The joining: the trailing row exists and it is a real control.
    const button = screen.getByTestId('conversation-list-load-more');
    expect(button).toBeInTheDocument();

    await userEvent.click(button);
    await waitFor(() =>
      expect(useConversationStore.getState().conversations).toHaveLength(CORPUS),
    );

    // The list can now be scrolled to all 60.
    expect(reachableRows(container)).toBe(CORPUS);
    expect(screen.queryByTestId('conversation-list-load-more')).not.toBeInTheDocument();
    expect(screen.getByTestId('conversation-list-all-loaded')).toBeInTheDocument();
  });

  it('loads the next page when the trailing row scrolls into view', async () => {
    installFakeServer(corpus(CORPUS));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });
    render(<Harness />);

    const io = liveObserver();
    expect(io, 'the component must observe the trailing row').toBeDefined();
    expect(io!.observed).toHaveLength(1);
    expect(io!.observed[0]).toBe(screen.getByTestId('conversation-list-load-more'));
    // The observer's root is the scroll container, not the document.
    expect(io!.options?.root).toBe(
      document.querySelector('[data-testid="conversation-list-scroll"]'),
    );

    await act(async () => {
      io!.enter();
    });
    await waitFor(() =>
      expect(useConversationStore.getState().conversations).toHaveLength(CORPUS),
    );
  });

  it('still reaches page 2 with no IntersectionObserver in the environment', async () => {
    delete (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
    installFakeServer(corpus(CORPUS));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });
    render(<Harness />);
    // No silent nothing: the control is still there and still works.
    await userEvent.click(screen.getByTestId('conversation-list-load-more'));
    await waitFor(() =>
      expect(useConversationStore.getState().conversations).toHaveLength(CORPUS),
    );
  });
});

describe('P3-54 — sort does not silently reorder a window', () => {
  it('says the sort covers only what is loaded, and drops the date headers', async () => {
    installFakeServer(corpus(CORPUS));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });

    // updated_at descending IS the server's order: no notice, headers stand.
    const inOrder = render(<Harness sortMatchesServerOrder />);
    expect(
      inOrder.container.querySelector('[data-testid="conversation-list-sort-scope"]'),
    ).toBeNull();
    inOrder.unmount();

    // Title A-Z over 50 of 60 is an ordering of a window, and says so.
    const { container } = render(<Harness sortMatchesServerOrder={false} />);
    const notice = container.querySelector('[data-testid="conversation-list-sort-scope"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('list.sortCoversLoadedOnly');
    expect(notice!.textContent).toContain('"n":50');

    // And the date headers are withheld rather than left lying above rows that
    // are no longer in date order: the spacer no longer pays for a header row.
    const spacer = container.querySelector('[role="listbox"]') as HTMLElement;
    expect(parseFloat(spacer.style.height)).toBe(50 * 48);

    // The trailing control is a button, and it is NOT inside the listbox — a
    // listbox whose children include a button is the invalid pairing P3-55
    // removed from folder-tree.tsx.
    const button = container.querySelector('[data-testid="conversation-list-load-more"]')!;
    expect(spacer.contains(button)).toBe(false);
  });

  it('shrinks the corpus total when a conversation is deleted', async () => {
    installFakeServer(corpus(CORPUS));
    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });
    expect(useConversationStore.getState().totalConversations).toBe(CORPUS);
    mockApiFetch.mockImplementation(async () => undefined);
    await act(async () => {
      await useConversationStore.getState().deleteConversation('conv-000');
    });
    expect(useConversationStore.getState().totalConversations).toBe(CORPUS - 1);
    expect(useConversationStore.getState().conversations).toHaveLength(49);
  });
});

describe('pins-the-real-server-contract', () => {
  /**
   * The fake server above is a PORT, and a port is an assumption about another
   * module. This is the gate on it (WAVES.md, P3-361's model): it reads the Go
   * source and fails when the thing the port assumes stops being true, rather
   * than letting the suite go on certifying a client that talks to a server
   * that no longer exists.
   */
  const chatHandlers = path.resolve(
    __dirname,
    '../../../../../../../go-server/internal/server/chat_handlers.go',
  );

  it('the backend still reads `after` and still does not read `cursor`', () => {
    expect(fs.existsSync(chatHandlers), `expected go source at ${chatHandlers}`).toBe(true);
    const src = fs.readFileSync(chatHandlers, 'utf-8');
    const parse = src.slice(src.indexOf('func parseChatCursor'));
    const body = parse.slice(0, parse.indexOf('\n}'));
    expect(body).toContain('r.URL.Query().Get("after")');
    expect(body).not.toContain('Get("cursor")');
  });

  it('next_cursor is still omitempty, so absence is the last-page signal', () => {
    const types = path.resolve(
      __dirname,
      '../../../../../../../go-server/internal/chat/types.go',
    );
    expect(fs.existsSync(types), `expected go source at ${types}`).toBe(true);
    const src = fs.readFileSync(types, 'utf-8');
    expect(src).toContain('`json:"next_cursor,omitempty"`');
    expect(src).toContain('`json:"total"`');
  });
});
