// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: {
    getState: () => ({ activeConversation: null }),
  },
}));

vi.mock('@rigrun/shared', () => ({
  ClassificationLevel: { UNCLASSIFIED: 'UNCLASSIFIED' },
}));

import { useMemorySearchStore } from '../memorySearchStore';

describe('memorySearchStore — Zustand store for semantic memory search', () => {
  beforeEach(() => {
    useMemorySearchStore.getState().reset();
    mockApiFetch.mockReset();
  });

  describe('initial state', () => {
    it('should start with empty search state', () => {
      const state = useMemorySearchStore.getState();
      expect(state.searchQuery).toBe('');
      expect(state.searchResults).toEqual([]);
      expect(state.isSearching).toBe(false);
      expect(state.searchMode).toBe('keyword');
      expect(state.error).toBeNull();
      expect(state.lastSearchLatencyMs).toBeNull();
    });

    it('should have all expected state fields defined', () => {
      const state = useMemorySearchStore.getState();
      expect('searchQuery' in state).toBe(true);
      expect('searchResults' in state).toBe(true);
      expect('isSearching' in state).toBe(true);
      expect('searchMode' in state).toBe(true);
      expect('error' in state).toBe(true);
      expect('lastSearchLatencyMs' in state).toBe(true);
    });
  });

  describe('setSearchQuery', () => {
    it('should update the search query', () => {
      useMemorySearchStore.getState().setSearchQuery('test query');
      expect(useMemorySearchStore.getState().searchQuery).toBe('test query');
    });
  });

  describe('setSearchMode', () => {
    it('should update the search mode', () => {
      useMemorySearchStore.getState().setSearchMode('semantic');
      expect(useMemorySearchStore.getState().searchMode).toBe('semantic');
    });
  });

  describe('performSearch', () => {
    it('should set search results from API response', async () => {
      const mockResults = [
        { id: 'r1', content: 'Result 1', similarity: 0.9 },
      ];
      mockApiFetch.mockResolvedValueOnce({
        results: mockResults,
        searchLatencyMs: 42,
      });

      await useMemorySearchStore.getState().performSearch('test');

      const state = useMemorySearchStore.getState();
      expect(state.searchResults).toEqual(mockResults);
      expect(state.lastSearchLatencyMs).toBe(42);
      expect(state.isSearching).toBe(false);
    });

    it('should clear results for empty query', async () => {
      await useMemorySearchStore.getState().performSearch('');

      const state = useMemorySearchStore.getState();
      expect(state.searchResults).toEqual([]);
      expect(state.isSearching).toBe(false);
    });

    it('should set error on search failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Search failed'));

      await useMemorySearchStore.getState().performSearch('test');

      expect(useMemorySearchStore.getState().error).toBeTruthy();
      expect(useMemorySearchStore.getState().isSearching).toBe(false);
    });

    it('should clear results for whitespace-only query', async () => {
      await useMemorySearchStore.getState().performSearch('   ');

      const state = useMemorySearchStore.getState();
      expect(state.searchResults).toEqual([]);
      expect(state.isSearching).toBe(false);
      expect(state.lastSearchLatencyMs).toBeNull();
    });

    it('should call API with correct payload', async () => {
      mockApiFetch.mockResolvedValueOnce({ results: [], searchLatencyMs: 10 });

      await useMemorySearchStore.getState().performSearch('quantum computing');

      expect(mockApiFetch).toHaveBeenCalledWith('/memory/search', expect.objectContaining({
        method: 'POST',
      }));
      const body = JSON.parse((mockApiFetch.mock.calls[0][1] as any).body);
      expect(body.query).toBe('quantum computing');
      expect(body.topK).toBe(20);
      expect(body.minSimilarity).toBe(0.5);
    });

    it('should set isSearching to true during search', async () => {
      let capturedSearching = false;
      mockApiFetch.mockImplementationOnce(() => {
        capturedSearching = useMemorySearchStore.getState().isSearching;
        return Promise.resolve({ results: [], searchLatencyMs: 5 });
      });

      await useMemorySearchStore.getState().performSearch('test');

      expect(capturedSearching).toBe(true);
      expect(useMemorySearchStore.getState().isSearching).toBe(false);
    });

    it('should clear error on new search', async () => {
      // First set an error
      mockApiFetch.mockRejectedValueOnce(new Error('Fail'));
      await useMemorySearchStore.getState().performSearch('fail');
      expect(useMemorySearchStore.getState().error).toBeTruthy();

      // Then search successfully
      mockApiFetch.mockResolvedValueOnce({ results: [], searchLatencyMs: 5 });
      await useMemorySearchStore.getState().performSearch('success');

      expect(useMemorySearchStore.getState().error).toBeNull();
    });

    it('should convert non-Error objects to string for error message', async () => {
      mockApiFetch.mockRejectedValueOnce('plain string error');

      await useMemorySearchStore.getState().performSearch('test');

      expect(useMemorySearchStore.getState().error).toBe('plain string error');
    });

    it('should clear searchResults on search failure', async () => {
      // Populate results first
      mockApiFetch.mockResolvedValueOnce({
        results: [{ id: 'r1', content: 'x', similarity: 0.9 }],
        searchLatencyMs: 10,
      });
      await useMemorySearchStore.getState().performSearch('good');
      expect(useMemorySearchStore.getState().searchResults).toHaveLength(1);

      // Now fail
      mockApiFetch.mockRejectedValueOnce(new Error('Fail'));
      await useMemorySearchStore.getState().performSearch('bad');

      expect(useMemorySearchStore.getState().searchResults).toEqual([]);
    });
  });

  describe('clearSearch', () => {
    it('should clear search query and results', () => {
      useMemorySearchStore.getState().setSearchQuery('query');

      useMemorySearchStore.getState().clearSearch();

      const state = useMemorySearchStore.getState();
      expect(state.searchQuery).toBe('');
      expect(state.searchResults).toEqual([]);
    });

    it('should clear error and latency on clearSearch', () => {
      useMemorySearchStore.setState({ error: 'some error', lastSearchLatencyMs: 100 });

      useMemorySearchStore.getState().clearSearch();

      expect(useMemorySearchStore.getState().error).toBeNull();
      expect(useMemorySearchStore.getState().lastSearchLatencyMs).toBeNull();
    });

    it('should set isSearching to false on clearSearch', () => {
      useMemorySearchStore.setState({ isSearching: true });

      useMemorySearchStore.getState().clearSearch();

      expect(useMemorySearchStore.getState().isSearching).toBe(false);
    });
  });

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useMemorySearchStore.getState().setSearchQuery('test');
      useMemorySearchStore.getState().setSearchMode('semantic');

      useMemorySearchStore.getState().reset();

      const state = useMemorySearchStore.getState();
      expect(state.searchQuery).toBe('');
      expect(state.searchMode).toBe('keyword');
      expect(state.searchResults).toEqual([]);
      expect(state.error).toBeNull();
    });

    it('should clear lastSearchLatencyMs on reset', () => {
      useMemorySearchStore.setState({ lastSearchLatencyMs: 500 });

      useMemorySearchStore.getState().reset();

      expect(useMemorySearchStore.getState().lastSearchLatencyMs).toBeNull();
    });

    it('should set isSearching to false on reset', () => {
      useMemorySearchStore.setState({ isSearching: true });

      useMemorySearchStore.getState().reset();

      expect(useMemorySearchStore.getState().isSearching).toBe(false);
    });
  });
});
