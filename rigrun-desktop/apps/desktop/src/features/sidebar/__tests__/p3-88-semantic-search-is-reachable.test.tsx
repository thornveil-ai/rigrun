// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-88 (2) and P3-51 (1)(2) — two locks in series, both openable
// only from inside.
//
// Semantic memory search was fully built and completely unreachable:
//
//   Lock 1: the only writer of the 'semantic' mode was a ModeToggle rendered
//           INSIDE SemanticSearchResults, and SemanticSearchResults mounts
//           only when the mode is already 'semantic'.
//
//   Lock 2: `showSemanticResults` also requires a non-empty
//           `sidebarStore.searchQuery`, and `setSearchQuery` had ZERO
//           production callers -- ConversationSearch, the input the user
//           actually types into, kept its query in local state and never told
//           the store. The same dead field also drove the sidebar's own
//           title/preview filter, so that was dead for the same reason.
//
// These tests drive the REAL sidebar: they find the toggle by its rendered
// label, click it, type into the real search box, and assert the semantic
// results region actually mounts. Neither step is reachable on the pre-fix
// tree, which is the point.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';

/**
 * FINISH.md P0-214. Spread the real module, then override only the network.
 *
 * This mock listed six exports by hand. When P3-318 joined `rolling_alias`, the
 * hook began calling `setRollingAliasHealth` -- absent here -- and vitest raised
 * an UNHANDLED REJECTION rather than a failure, so this file reported PASS while
 * throwing five times. `Errors 5` sat beside `1976 passed` for a full wave.
 *
 * A hand-listed mock of a growing module is a drift generator: 71 test files
 * mock `@/lib/api` and none of them carried the new export. importOriginal makes
 * the drift impossible rather than detectable.
 */
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ items: [], results: [], conversations: [] })),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: (i: number) => number }) => {
    let start = 0;
    const items = Array.from({ length: count }, (_, index) => {
      const size = estimateSize(index);
      const row = { index, key: index, start, size, end: start + size, lane: 0 };
      start += size;
      return row;
    });
    return {
      getVirtualItems: () => items,
      getTotalSize: () => start,
      scrollToIndex: () => {},
      measureElement: () => {},
    };
  },
}));

import { Sidebar } from '../sidebar';
import { ConversationSearch } from '@/features/chat/components/ConversationSearch';
import { SemanticSearchResults } from '@/features/conversations/components/semantic-search-results';
import { apiFetch } from '@/lib/api';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useMemorySearchStore } from '@/stores/memorySearchStore';
import { useConversationStore } from '@/stores/conversationStore';

function resetStores() {
  useSidebarStore.getState().setSearchQuery('');
  useMemorySearchStore.getState().setSearchMode('keyword');
  useMemorySearchStore.getState().clearSearch();
  useConversationStore.setState({ conversations: [], activeConversationId: null } as never);
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  cleanup();
  resetStores();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Lock 2 — the query the whole sidebar reads now has a writer
// ---------------------------------------------------------------------------

describe('P3-51: typing in the search box reaches the store the sidebar reads', () => {
  it('writes searchQuery, which had zero production writers', () => {
    render(<ConversationSearch onSelect={() => {}} />);

    const input = screen.getByRole('combobox', { name: 'Search conversations' });
    fireEvent.change(input, { target: { value: 'motorcycle' } });

    expect(useSidebarStore.getState().searchQuery).toBe('motorcycle');
  });

  it('clears the store on Escape, so a stale filter does not survive', () => {
    render(<ConversationSearch onSelect={() => {}} />);

    const input = screen.getByRole('combobox', { name: 'Search conversations' });
    fireEvent.change(input, { target: { value: 'motorcycle' } });
    expect(useSidebarStore.getState().searchQuery).toBe('motorcycle');

    fireEvent.keyDown(input, { key: 'Escape' });

    expect(useSidebarStore.getState().searchQuery).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Lock 1 — the mode toggle exists outside the panel it used to hide in
// ---------------------------------------------------------------------------

describe('P3-88: semantic mode can be reached from outside the semantic panel', () => {
  it('renders a Semantic control in the sidebar while the mode is keyword', () => {
    render(<Sidebar />);

    // Pre-fix, the ONLY render of this control was inside
    // SemanticSearchResults, which is not mounted in keyword mode. So this
    // query found nothing.
    expect(useMemorySearchStore.getState().searchMode).toBe('keyword');
    expect(screen.getByRole('button', { name: 'Semantic' })).toBeInTheDocument();
  });

  it('switching to Semantic actually sets the mode', () => {
    render(<Sidebar />);

    fireEvent.click(screen.getByRole('button', { name: 'Semantic' }));

    expect(useMemorySearchStore.getState().searchMode).toBe('semantic');
  });

  it('switching back to Keyword works too, so the door swings both ways', () => {
    render(<Sidebar />);

    fireEvent.click(screen.getByRole('button', { name: 'Semantic' }));
    expect(useMemorySearchStore.getState().searchMode).toBe('semantic');

    fireEvent.click(screen.getAllByRole('button', { name: 'Keyword' })[0]);
    expect(useMemorySearchStore.getState().searchMode).toBe('keyword');
  });
});

// ---------------------------------------------------------------------------
// Both locks together — the thing the user came for
// ---------------------------------------------------------------------------

describe('P3-88: the semantic results panel actually mounts', () => {
  it('shows semantic results after switching mode and typing a query', async () => {
    render(<Sidebar />);

    // The region does not exist yet — showSemanticResults is false.
    expect(screen.queryByRole('list', { name: 'Semantic search results' }))
      .not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Semantic' }));

    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Search conversations' }), {
        target: { value: 'what do I ride' },
      });
    });

    await waitFor(() => {
      expect(screen.getByRole('list', { name: 'Semantic search results' }))
        .toBeInTheDocument();
    });
  });

  it('stays hidden while the mode is keyword, however much you type', async () => {
    render(<Sidebar />);

    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Search conversations' }), {
        target: { value: 'what do I ride' },
      });
    });

    expect(screen.queryByRole('list', { name: 'Semantic search results' }))
      .not.toBeInTheDocument();
  });

  it('draws the Keyword / Semantic toggle once while semantic results show', async () => {
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: 'Semantic' }));
    await act(async () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Search conversations' }), {
        target: { value: 'what do I ride' },
      });
    });
    await waitFor(() => {
      expect(screen.getByRole('list', { name: 'Semantic search results' }))
        .toBeInTheDocument();
    });
    expect(screen.getAllByRole('button', { name: 'Semantic' })).toHaveLength(1);
  });

  it('names a message-level hit after its chat', () => {
    useConversationStore.setState({
      conversations: [
        {
          id: 'c1',
          title: 'Mount Fuji Height Measurement',
          message_count: 1,
          archived: false,
          pinned: false,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    } as never);
    useMemorySearchStore.setState({
      searchQuery: 'fuji',
      searchResults: [
        {
          id: 'r1',
          sourceType: 'message',
          sourceId: 'm1',
          conversationId: 'c1',
          text: 'Mount Fuji is 3,776.24 meters tall.',
          similarity: 0.65,
          rank: 1,
          metadata: {},
        },
      ],
    });
    render(<SemanticSearchResults />);
    expect(screen.getByText('Mount Fuji Height Measurement')).toBeInTheDocument();
    expect(screen.queryByText('Untitled')).toBeNull();
  });

  it('normalises snake_case /memory/search wire results so memory_fact hits show their chat title and open on click', async () => {
    const setActiveSpy = vi.fn(async () => {});
    useConversationStore.setState({
      conversations: [
        {
          id: 'c1',
          title: 'Mount Fuji Height Measurement',
          message_count: 2,
          archived: false,
          pinned: false,
          created_at: '2026-11-16T18:00:00Z',
          updated_at: '2026-11-16T18:00:00Z',
        },
        {
          id: 'c2',
          title: 'Volcanic Peaks of Honshu',
          message_count: 2,
          archived: false,
          pinned: false,
          created_at: '2026-11-16T18:05:00Z',
          updated_at: '2026-11-16T18:05:00Z',
        },
      ],
      setActiveConversation: setActiveSpy,
    } as never);

    vi.mocked(apiFetch).mockResolvedValueOnce({
      results: [
        {
          id: 'fact-1',
          source_type: 'memory_fact',
          source_id: 'c1',
          conversation_id: 'c1',
          text: 'Mount Fuji stands 3,776.24 meters tall.',
          similarity: 0.63,
          rank: 1,
          created_at: '2026-11-16T18:00:00Z',
          metadata: { source: 'write_back' },
        },
        {
          id: 'fact-2',
          source_type: 'memory_fact',
          source_id: 'c2',
          conversation_id: 'c2',
          text: 'Honshu has several stratovolcanoes led by Fuji.',
          similarity: 0.61,
          rank: 2,
          created_at: '2026-11-16T18:05:00Z',
          metadata: { source: 'write_back' },
        },
      ],
      search_latency_ms: 14,
      total_results: 2,
    });

    await act(async () => {
      useMemorySearchStore.getState().setSearchQuery('tallest mountain in Japan');
      await useMemorySearchStore.getState().performSearch('tallest mountain in Japan');
    });

    render(<SemanticSearchResults />);

    expect(screen.getByText('Mount Fuji Height Measurement')).toBeInTheDocument();
    expect(screen.getByText('Volcanic Peaks of Honshu')).toBeInTheDocument();
    expect(screen.queryByText('Untitled')).toBeNull();
    expect(screen.getByText('2 results in 14ms')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Mount Fuji Height Measurement'));
    expect(setActiveSpy).toHaveBeenCalledWith('c1');
  });

  it('a keyword does not narrow the list under the dropdown', () => {
    useConversationStore.setState({
      conversations: [
        {
          id: 'c1',
          title: 'Mount Fuji Height Measurement',
          message_count: 1,
          archived: false,
          pinned: false,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-02T00:00:00Z',
        },
        {
          id: 'c2',
          title: 'Tax notes',
          message_count: 1,
          archived: false,
          pinned: false,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    } as never);
    render(<Sidebar />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Search conversations' }), {
      target: { value: 'Fuji' },
    });
    expect(screen.getByText('Tax notes')).toBeInTheDocument();
  });
});
