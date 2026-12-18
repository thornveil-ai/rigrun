// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback } from 'react';
import { useMemorySearchStore } from '@/stores/memorySearchStore';
import type { SearchMode } from '@/stores/memorySearchStore';
import { useConversationStore } from '@/stores/conversationStore';
import type { VectorSearchResult } from '@rigrun/chat-engine';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// SemanticSearchResults
//
// Displays semantic (vector) search results in the sidebar. Each result card
// shows a conversation title, truncated text snippet, similarity badge, and
// timestamp. Clicking a result navigates to that conversation.
// ---------------------------------------------------------------------------

// -- Helpers ----------------------------------------------------------------

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen).trimEnd() + '\u2026';
}

function formatSimilarity(similarity: number): string {
  return `${Math.round(similarity * 100)}%`;
}

function formatTimestamp(iso: string | undefined): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

// -- Skeleton card ----------------------------------------------------------

function SkeletonCard() {
  return (
    <div
      className="animate-pulse rounded-lg px-3 py-3"
      style={{ backgroundColor: 'var(--c-bg-surface)' }}
      role="listitem"
    >
      <div
        className="mb-2 h-3 w-3/4 rounded"
        style={{ backgroundColor: 'var(--c-bg-hover)' }}
      />
      <div
        className="mb-1.5 h-2.5 w-full rounded"
        style={{ backgroundColor: 'var(--c-bg-hover)' }}
      />
      <div
        className="h-2.5 w-1/2 rounded"
        style={{ backgroundColor: 'var(--c-bg-hover)' }}
      />
    </div>
  );
}

// -- Search mode toggle -----------------------------------------------------

interface ModeToggleProps {
  mode: SearchMode;
  onToggle: (mode: SearchMode) => void;
}

// FINISH.md P3-88 / P3-51. Exported. This toggle was the only writer of
// 'semantic' in the app, and it rendered INSIDE SemanticSearchResults, which
// only mounts once the mode is already 'semantic' -- a lock openable only
// from inside. The sidebar's search bar now renders this same component
// outside the panel, which is the door. One component, two mount points, so
// the two toggles cannot drift apart.
export function ModeToggle({ mode, onToggle }: ModeToggleProps) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="flex gap-1 rounded-md p-0.5" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
      {(['keyword', 'semantic'] as const).map((m) => {
        const isActive = m === mode;
        return (
          <button
            key={m}
            type="button"
            // `min-h-6` -- 24px. `py-1` on 12px text measured 23px in every
            // qa-capture screen: one pixel under WCAG 2.2 AA 2.5.8, which is
            // the kind of miss nobody argues with and nobody fixes. Padding
            // is left alone so the pill keeps its proportions; the minimum
            // does the work.
            className="min-h-6 rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: isActive ? 'var(--c-bg-hover)' : 'transparent',
              color: isActive ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
            }}
            onClick={() => onToggle(m)}
            aria-pressed={isActive}
          >
            {/* Was hardcoded English, so the Arabic UI read "Keyword" and
                "Semantic" beside a right-to-left sidebar. */}
            {m === 'semantic' ? t('search.semantic') : t('search.keyword')}
          </button>
        );
      })}
    </div>
  );
}

// -- Result card ------------------------------------------------------------

interface ResultCardProps {
  result: VectorSearchResult;
  onSelect: (conversationId: string) => void;
}

const ResultCard = React.memo(function ResultCard({ result, onSelect }: ResultCardProps) {
  const loadedChatTitle = useConversationStore((s) =>
    result.conversationId
      ? s.conversations.find((c) => c.id === result.conversationId)?.title
      : undefined,
  );
  const title =
    result.metadata?.conversationTitle ||
    result.metadata?.title ||
    loadedChatTitle ||
    'Untitled';
  const timestamp = result.metadata?.createdAt || result.metadata?.updatedAt;

  const handleClick = useCallback(() => {
    if (result.conversationId) {
      onSelect(result.conversationId);
    }
  }, [result.conversationId, onSelect]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleClick();
      }
    },
    [handleClick],
  );

  return (
    <div
      className="cursor-pointer rounded-lg px-3 py-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2"
      style={{ backgroundColor: 'var(--c-bg-surface)', borderBottom: '1px solid var(--c-border)' }}
      role="listitem"
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onMouseEnter={(e) => {
        e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
      }}
    >
      {/* Top row: title + similarity badge */}
      <div className="flex items-center justify-between gap-2 mb-1">
        <span
          className="text-xs font-medium truncate"
          style={{ color: 'var(--c-text-primary)' }}
        >
          {title}
        </span>
        <span
          className="flex-shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold"
          style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
        >
          {formatSimilarity(result.similarity)}
        </span>
      </div>

      {/* Snippet */}
      <p
        className="text-xs leading-relaxed mb-1"
        style={{ color: 'var(--c-text-secondary)' }}
      >
        {truncate(result.text, 120)}
      </p>

      {/* Timestamp */}
      {timestamp && (
        <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
          {formatTimestamp(timestamp)}
        </span>
      )}
    </div>
  );
});

// -- Main component ---------------------------------------------------------

export const SemanticSearchResults = React.memo(function SemanticSearchResults() {
  const searchResults = useMemorySearchStore((s) => s.searchResults);
  const isSearching = useMemorySearchStore((s) => s.isSearching);
  const error = useMemorySearchStore((s) => s.error);
  const lastSearchLatencyMs = useMemorySearchStore((s) => s.lastSearchLatencyMs);
  const searchQuery = useMemorySearchStore((s) => s.searchQuery);
  const setActiveConversation = useConversationStore((s) => s.setActiveConversation);

  const handleSelect = useCallback(
    (conversationId: string) => {
      setActiveConversation(conversationId).catch(() => {
        // Error captured in conversation store
      });
    },
    [setActiveConversation],
  );

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Latency info */}
      {lastSearchLatencyMs !== null && searchResults.length > 0 && (
        <div className="flex items-center justify-end px-3 py-2" style={{ borderBottom: '1px solid var(--c-border)' }}>
          <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {searchResults.length} result{searchResults.length !== 1 ? 's' : ''} in {lastSearchLatencyMs}ms
          </span>
        </div>
      )}

      {/* Results area */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-2" role="list" aria-label="Semantic search results">
        {/* Loading state */}
        {isSearching && (
          <div className="flex flex-col gap-2">
            <SkeletonCard />
            <SkeletonCard />
            <SkeletonCard />
          </div>
        )}

        {/* Error state */}
        {!isSearching && error && (
          <div className="flex items-center justify-center px-4 py-8">
            <p className="text-center text-xs" style={{ color: 'var(--c-accent)' }}>
              {error}
            </p>
          </div>
        )}

        {/* Empty state */}
        {!isSearching && !error && searchQuery.trim() && searchResults.length === 0 && (
          <div className="flex flex-1 items-center justify-center px-4 py-8">
            <p className="text-center text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              No results found
            </p>
          </div>
        )}

        {/* Results list */}
        {!isSearching && !error && searchResults.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {searchResults.map((result) => (
              <ResultCard key={result.id} result={result} onSelect={handleSelect} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
});
