// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import type { VectorSearchResult, VectorSearchResponse } from '@rigrun/chat-engine';
import { ClassificationLevel } from '@rigrun/shared';
import { apiFetch } from '@/lib/api';
import { useConversationStore } from '@/stores/conversationStore';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// memorySearchStore
//
// Zustand store for semantic / keyword memory search. Drives the sidebar
// search results UI when the user switches to semantic mode.
// ---------------------------------------------------------------------------

export type SearchMode = 'semantic' | 'keyword';

export interface MemorySearchStore {
  // State
  searchQuery: string;
  searchResults: VectorSearchResult[];
  isSearching: boolean;
  searchMode: SearchMode;
  error: string | null;
  lastSearchLatencyMs: number | null;

  // Actions
  setSearchQuery: (query: string) => void;
  setSearchMode: (mode: SearchMode) => void;
  performSearch: (query: string) => Promise<void>;
  clearSearch: () => void;
  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// FIX: Request ID tracker to prevent stale search results from overwriting
// newer results when multiple searches fire in quick succession.
let _latestSearchRequestId = '';

/**
 * FINISH.md P0-285, swept here from `APIKeyManager.tsx`.
 *
 * `apiFetch<VectorSearchResponse>` is an UNCHECKED ASSERTION — it tells `tsc`
 * what to believe about a body nobody inspected — and `searchResults` was
 * assigned straight from it. `semantic-search-results.tsx` then reads
 * `searchResults.length` and `searchResults.map(...)` INSIDE RENDER, so a 200
 * carrying anything else threw a `TypeError` during rendering, and the only
 * boundary above it wraps the entire authenticated shell. That is exactly
 * [[P3-400]]'s crash, reached through a store rather than a component, and it
 * is why the check belongs at this boundary and not at the two render sites.
 *
 * Returns `null` — REFUSED — rather than `[]` when the shape is wrong. `[]`
 * renders as "no matches", which is a claim about the user's memory that this
 * response did not make.
 */
function asVectorSearchResults(data: unknown): VectorSearchResult[] | null {
  if (typeof data !== 'object' || data === null) return null;
  const raw = (data as { results?: unknown }).results;
  if (!Array.isArray(raw)) return null;
  const normalized: VectorSearchResult[] = [];
  for (const row of raw) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return null;
    const r = row as Record<string, unknown>;
    const hasSnakeFields =
      'source_type' in r ||
      'source_id' in r ||
      'conversation_id' in r ||
      'created_at' in r;
    if (!hasSnakeFields) {
      normalized.push(row as VectorSearchResult);
      continue;
    }
    const rawMeta =
      typeof r.metadata === 'object' && r.metadata !== null && !Array.isArray(r.metadata)
        ? { ...(r.metadata as Record<string, string>) }
        : {};
    const createdAt =
      typeof r.createdAt === 'string'
        ? r.createdAt
        : typeof r.created_at === 'string'
          ? r.created_at
          : undefined;
    if (createdAt && !rawMeta.createdAt) {
      rawMeta.createdAt = createdAt;
    }
    const conversationId =
      typeof r.conversationId === 'string' && r.conversationId
        ? r.conversationId
        : typeof r.conversation_id === 'string' && r.conversation_id
          ? r.conversation_id
          : undefined;
    normalized.push({
      ...(r as unknown as VectorSearchResult),
      sourceType: (typeof r.sourceType === 'string'
        ? r.sourceType
        : typeof r.source_type === 'string'
          ? r.source_type
          : 'message') as VectorSearchResult['sourceType'],
      sourceId:
        typeof r.sourceId === 'string'
          ? r.sourceId
          : typeof r.source_id === 'string'
            ? r.source_id
            : '',
      ...(conversationId ? { conversationId } : {}),
      metadata: rawMeta,
    });
  }
  return normalized;
}

export const useMemorySearchStore = create<MemorySearchStore>((set) => ({
  // Initial state
  searchQuery: '',
  searchResults: [],
  isSearching: false,
  searchMode: 'keyword',
  error: null,
  lastSearchLatencyMs: null,

  setSearchQuery: (query) => set({ searchQuery: query }),

  setSearchMode: (mode) => set({ searchMode: mode }),

  /**
   * STORES-F-V2-12 FIX: Derive classification from the active conversation
   * context instead of hardcoding 'unclassified'. This ensures memory search
   * respects the classification level of the current conversation, preventing
   * cross-classification data leakage.
   */
  performSearch: async (query) => {
    if (!query.trim()) {
      set({ searchResults: [], isSearching: false, error: null, lastSearchLatencyMs: null });
      return;
    }

    // FIX: Generate a unique request ID so only the latest search's results
    // are applied. Prevents stale results from a slow request overwriting
    // fresh results from a newer, faster request.
    const requestId = crypto.randomUUID();
    _latestSearchRequestId = requestId;

    set({ isSearching: true, error: null });

    // Pull classification from the active conversation, defaulting to
    // UNCLASSIFIED only when no conversation context is available.
    const activeConversation = useConversationStore.getState().activeConversation;
    const classification = activeConversation?.classification ?? ClassificationLevel.UNCLASSIFIED;

    try {
      const data = await apiFetch<unknown>('/memory/search', {
        method: 'POST',
        body: JSON.stringify({
          query,
          topK: 20,
          top_k: 20,
          minSimilarity: 0.5,
          min_similarity: 0.5,
          classification,
        }),
      });
      // Only apply results if this is still the latest search request
      if (_latestSearchRequestId !== requestId) return;
      // FINISH.md P0-285, swept from APIKeyManager. `apiFetch<VectorSearch
      // Response>` was an UNCHECKED ASSERTION and `searchResults: data.results`
      // wrote whatever arrived straight into typed state. semantic-search-
      // results.tsx then reads `searchResults.length` and `.map(...)` INSIDE
      // RENDER, so a 200 that is not that envelope threw during rendering and
      // the app-level boundary replaced the whole shell — the same failure as
      // [[P3-400]], reached through a store instead of a component.
      //
      // REFUSED, NOT COERCED. `results` that is not an array does not become
      // `[]`: an empty list is the answer "your memory contains nothing that
      // matches", and that is a claim this response did not make.
      const results = asVectorSearchResults(data);
      if (results === null) {
        // The explanation goes to the console, unabridged. It is NOT
        // durable: P0-1690 measured that `log.initialize()` is called nowhere
        // in `electron/` and that electron-log's `spyRendererConsole` defaults
        // to false, so a renderer `console.error` reaches DevTools and no
        // file. This line used to say otherwise. The sentence a USER sees is
        // `error` in the state below, which is why that field is set rather
        // than left to the console. The state message is short because a store
        // is not a translated surface; see the file header of
        // scripts/i18n-gate.mjs on `.ts` sentences.
        console.error(
          '[memorySearchStore] P0-285: /memory/search returned a body whose `results` is not an array. Refusing it: rendering an empty list here would assert that the search found nothing, which this response did not say.',
          data,
        );
        set({
          searchResults: [],
          isSearching: false,
          lastSearchLatencyMs: null,
          error: 'Unreadable search response',
        });
        return;
      }
      const envelope = data as Partial<VectorSearchResponse> & { search_latency_ms?: unknown };
      const latency =
        typeof envelope.searchLatencyMs === 'number'
          ? envelope.searchLatencyMs
          : typeof envelope.search_latency_ms === 'number'
            ? envelope.search_latency_ms
            : null;
      set({
        searchResults: results,
        lastSearchLatencyMs: latency,
        isSearching: false,
      });
    } catch (err) {
      if (_latestSearchRequestId !== requestId) return;
      set({
        error: err instanceof Error ? err.message : String(err),
        isSearching: false,
        searchResults: [],
      });
    }
  },

  clearSearch: () =>
    set({
      searchQuery: '',
      searchResults: [],
      isSearching: false,
      error: null,
      lastSearchLatencyMs: null,
    }),

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    // FIX: Clear the search request tracker to prevent in-flight searches
    // from applying results after logout/reset
    _latestSearchRequestId = '';
    set({
      searchQuery: '',
      searchResults: [],
      isSearching: false,
      searchMode: 'keyword',
      error: null,
      lastSearchLatencyMs: null,
    });
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('memorySearch', () => useMemorySearchStore.getState().reset());
