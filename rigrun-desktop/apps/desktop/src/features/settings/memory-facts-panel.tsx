// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch, getFileApiBase, redactSecretsForDisplay, containsSecretShape } from '@/lib/api';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';

// ---------------------------------------------------------------------------
// MemoryFactsPanel
//
// Displays extracted memory facts (from GET /v1/memory) as cards, with
// source type badge, text, timestamp, and delete button. Supports "Load
// more" pagination via offset/limit query params.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types (matching Go backend MemoryListRecord / MemoryListResponse)
// ---------------------------------------------------------------------------

interface MemoryFact {
  id: string;
  source_type: string;
  source_id: string;
  conversation_id?: string;
  text: string;
  classification?: string;
  created_at: string;
  metadata?: Record<string, string>;
}

interface MemoryListResponse {
  records: MemoryFact[];
  total: number;
  offset: number;
  limit: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PAGE_SIZE = 20;

// P0-1040. This panel is titled "Extracted Facts" and says "N facts extracted
// from your conversations", so it must ask for facts.
//
// GET /v1/memory used to be unrestricted and this component sent no filter, so
// the list was the WHOLE vector store: the conversation indexer writes
// `source_type: conversation` rows whose text is a fixed-character slice of the
// raw transcript (memory/indexer.go, chunkConversation) -- artifact markup,
// security nonce, a token cut in half at the chunk boundary and all. Those
// slices are search infrastructure. They are not facts about anyone, and a
// user asking "what do you remember about me?" was being shown 4 KB of their
// own HTML in answer.
//
// `memory_fact` is what WriteBackMemory writes (server/memory_pipeline.go) and
// it is the only source type this screen has ever meant.
const FACT_SOURCE_TYPES = 'memory_fact';

// Source type badge colors
const SOURCE_BADGE_COLORS: Record<string, { bg: string; text: string }> = {
  conversation: { bg: 'color-mix(in srgb, var(--c-accent) 15%, transparent)', text: 'var(--c-accent)' },
  extraction: { bg: 'color-mix(in srgb, #8b5cf6 15%, transparent)', text: '#8b5cf6' },
  manual: { bg: 'color-mix(in srgb, #10b981 15%, transparent)', text: '#10b981' },
  system: { bg: 'color-mix(in srgb, var(--c-text-secondary) 15%, transparent)', text: 'var(--c-text-secondary)' },
};

const DEFAULT_BADGE = {
  bg: 'color-mix(in srgb, var(--c-text-secondary) 15%, transparent)',
  text: 'var(--c-text-secondary)',
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const MemoryFactsPanel = React.memo(function MemoryFactsPanel() {
  const [facts, setFacts] = useState<MemoryFact[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());

  // Fetch initial page
  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const data = await apiFetch<MemoryListResponse>(
          `/memory?offset=0&limit=${PAGE_SIZE}&source_type=${FACT_SOURCE_TYPES}`,
          { baseUrl: getFileApiBase() },
        );
        if (!cancelled) {
          setFacts(data.records ?? []);
          setTotal(data.total);
          setOffset(data.offset + (data.records?.length ?? 0));
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load memory facts');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => { cancelled = true; };
  }, []);

  // Load more
  const handleLoadMore = useCallback(async () => {
    setLoadingMore(true);
    setError(null);
    try {
      const data = await apiFetch<MemoryListResponse>(
        `/memory?offset=${offset}&limit=${PAGE_SIZE}&source_type=${FACT_SOURCE_TYPES}`,
        { baseUrl: getFileApiBase() },
      );
      setFacts((prev) => [...prev, ...(data.records ?? [])]);
      setTotal(data.total);
      setOffset(offset + (data.records?.length ?? 0));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load more facts');
    } finally {
      setLoadingMore(false);
    }
  }, [offset]);

  // Delete a fact
  const handleDelete = useCallback(async (id: string) => {
    setDeletingIds((prev) => new Set(prev).add(id));
    try {
      await apiFetch<void>(`/memory/${id}`, {
        baseUrl: getFileApiBase(),
        method: 'DELETE',
      });
      setFacts((prev) => prev.filter((f) => f.id !== id));
      setTotal((prev) => Math.max(0, prev - 1));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete fact');
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, []);

  const hasMore = facts.length < total;

  if (loading) {
    return (
      <div className="rounded-lg border p-4 shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
        <div className="flex items-center gap-2 py-6 justify-center">
          <svg
            className="h-5 w-5 animate-spin"
            style={{ color: 'var(--c-text-secondary)' }}
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            Loading memory facts...
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
      {/* Header */}
      <div
        className="flex items-center justify-between px-4 py-3"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <div>
          <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            Extracted Facts
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
            {total} fact{total !== 1 ? 's' : ''} extracted from your conversations.
          </p>
        </div>
      </div>

      {/* Error */}
      {error && (
        <div
          className="mx-4 mt-3 rounded-md px-3 py-2 text-xs"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
            color: 'var(--c-danger)',
          }}
        >
          {error}
        </div>
      )}

      {/* Facts list */}
      <div className="p-4">
        {facts.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8">
            <svg
              className="h-10 w-10"
              fill="none"
              stroke="var(--c-text-tertiary)"
              viewBox="0 0 24 24"
              aria-hidden="true"
              style={{ opacity: 0.4 }}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1}
                d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"
              />
            </svg>
            <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
              No facts extracted yet. Have a conversation to start building memory.
            </span>
          </div>
        ) : (
          <div className="space-y-2">
            {facts.map((fact) => (
              <FactCard
                key={fact.id}
                fact={fact}
                isDeleting={deletingIds.has(fact.id)}
                onDelete={handleDelete}
              />
            ))}
          </div>
        )}

        {/* Load more */}
        {hasMore && (
          <div className="mt-4 flex justify-center">
            <button
              type="button"
              onClick={handleLoadMore}
              disabled={loadingMore}
              className="rounded-md px-4 py-2 text-xs font-medium transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
                cursor: loadingMore ? 'not-allowed' : 'pointer',
                opacity: loadingMore ? 0.6 : 1,
              }}
              onMouseEnter={(e) => {
                if (!loadingMore) e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-primary)';
              }}
            >
              {loadingMore ? (
                <span className="flex items-center gap-2">
                  <svg
                    className="h-3 w-3 animate-spin"
                    viewBox="0 0 24 24"
                    fill="none"
                    aria-hidden="true"
                  >
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                  Loading...
                </span>
              ) : (
                `Load more (${facts.length} of ${total})`
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// FactCard — Individual fact display
// ---------------------------------------------------------------------------

const FactCard = React.memo(function FactCard({
  fact,
  isDeleting,
  onDelete,
}: {
  fact: MemoryFact;
  isDeleting: boolean;
  onDelete: (id: string) => void;
}) {
  const { t } = useTranslation('settings');
  const [showExperimental] = useShowExperimentalFeatures();
  const badgeColor = SOURCE_BADGE_COLORS[fact.source_type] ?? DEFAULT_BADGE;

  // P0-1042 -- defence in depth, and the reason it is not redundant with the
  // source-type filter above: a genuine `memory_fact` can still quote markup.
  // The extractor's own heuristic matches "two or more digits", which is a
  // perfect description of `nonce="13361cdc020a51c6cc424c38b1bce5f2"`, and
  // facts already written to vectors.json by an older build are still on disk.
  // Redacting silently would leave the screen claiming the stored text is what
  // is shown, so the card says a secret shape was removed.
  const displayText = redactSecretsForDisplay(fact.text);
  const wasRedacted = containsSecretShape(fact.text);

  // Two-step confirm: deleting a fact is permanent with no undo, so the first
  // click arms and a second click within 4s commits.
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(t);
  }, [confirming]);

  const formattedDate = (() => {
    try {
      const date = new Date(fact.created_at);
      return date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return fact.created_at;
    }
  })();

  return (
    <div
      className="flex items-start gap-3 rounded-md px-3 py-2.5 transition-colors"
      style={{
        backgroundColor: 'var(--c-bg-primary)',
        border: '1px solid var(--c-border)',
        opacity: isDeleting ? 0.5 : 1,
      }}
    >
      {/* Content */}
      <div className="flex-1 min-w-0">
        {/* Source badge + timestamp row */}
        <div className="mb-1.5 flex items-center gap-2">
          <span
            className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
            style={{
              backgroundColor: badgeColor.bg,
              color: badgeColor.text,
            }}
          >
            {fact.source_type}
          </span>
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {formattedDate}
          </span>
          {fact.classification &&
            ((HAS_DOD_POSTURE && showExperimental) ||
              fact.classification.toLowerCase() !== 'unclassified') && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-text-tertiary) 10%, transparent)',
                color: 'var(--c-text-tertiary)',
              }}
            >
              {fact.classification}
            </span>
          )}
        </div>

        {/* Text */}
        <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-primary)' }}>
          {displayText}
        </p>
        {wasRedacted && (
          <p className="mt-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('memory.facts.redacted')}
          </p>
        )}
      </div>

      {/* Delete button (two-step confirm — permanent, no undo) */}
      <button
        type="button"
        onClick={() => {
          if (!confirming) {
            setConfirming(true);
            return;
          }
          onDelete(fact.id);
        }}
        disabled={isDeleting}
        className={`flex ${confirming ? 'w-auto px-2' : 'w-6'} h-6 shrink-0 items-center justify-center rounded-md text-[10px] font-medium transition-colors`}
        style={{
          color: confirming ? 'var(--c-danger)' : 'var(--c-text-tertiary)',
          backgroundColor: confirming ? 'color-mix(in srgb, var(--c-danger) 12%, transparent)' : 'transparent',
          cursor: isDeleting ? 'not-allowed' : 'pointer',
        }}
        onMouseEnter={(e) => {
          if (!isDeleting) {
            e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 10%, transparent)';
            e.currentTarget.style.color = 'var(--c-danger)';
          }
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = confirming ? 'color-mix(in srgb, var(--c-danger) 12%, transparent)' : 'transparent';
          e.currentTarget.style.color = confirming ? 'var(--c-danger)' : 'var(--c-text-tertiary)';
        }}
        aria-label={confirming ? 'Confirm delete fact' : 'Delete fact'}
        title={confirming ? 'Click again to permanently delete' : 'Delete this fact'}
      >
        {confirming ? (
          'Confirm'
        ) : (
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
            />
          </svg>
        )}
      </button>
    </div>
  );
});

export default MemoryFactsPanel;
