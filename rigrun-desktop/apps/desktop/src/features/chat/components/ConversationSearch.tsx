// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConversationMeta } from '@rigrun/chat-engine';
import { apiFetch } from '@/lib/api';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useTranslation } from '@/lib/use-translation';
import { isAppleKeyboard } from '@/lib/modifier-key';

// ---------------------------------------------------------------------------
// ConversationSearch
//
// Debounced search input that queries the conversation list API and displays
// matching results with highlighted text. Supports keyboard navigation
// (Up/Down/Enter/Escape) and a Cmd+K global shortcut to focus.
// ---------------------------------------------------------------------------

const DEBOUNCE_MS = 300;

interface ConversationSearchProps {
  onSelect: (conversationId: string) => void;
  placeholder?: string;
  /**
   * Suppress this component's own keyword dropdown. Set when the sidebar is
   * in semantic mode, where the results belong to SemanticSearchResults and
   * two competing result lists over one input would be the wrong answer to
   * P3-51 rather than the fix for it.
   */
  suppressResults?: boolean;
}

interface SearchResult extends ConversationMeta {
  /** First text content from the conversation, used as preview. */
  preview: string;
}

/**
 * FINISH.md P3-52. The conversation list ITEM shape as it actually arrives from
 * `GET /api/v1/conversations/search`, which is not the shape this component
 * renders.
 *
 * `handleSearchConversations` answers with `SearchResultResponse`, embedding
 * `ConversationResponse` — whose title field is serialised as **`summary`**.
 * There is no `title` and no `preview` on that struct at all, so
 * `result.title` was `undefined` on every matching row, and `highlightMatch`
 * called `undefined.toLowerCase()` inside render.
 *
 * Typed loosely on purpose: this is what is on the wire, not what we wish were
 * on it. `apiFetch<T>` is an unchecked cast, so declaring the response as
 * `SearchResult[]` was the thing that made the mismatch invisible to tsc.
 */
interface SearchResultWire {
  id?: unknown;
  /** The field the server actually sends. */
  summary?: unknown;
  /** Accepted first, so closing the split server-side needs no client change. */
  title?: unknown;
  preview?: unknown;
  /** Present on the struct, always empty from the chat-backed adapter. */
  highlight?: unknown;
  [key: string]: unknown;
}

/**
 * Normalise ONE wire row into the `SearchResult` the component's type promises.
 *
 * This is the root-cause fix and it lives at the boundary, once, rather than at
 * each of the two render sites that read these fields — the field-name split is
 * a property of the response, so repairing it per-reader guarantees the next
 * reader reintroduces P3-52.
 *
 * Nothing is invented here. `title` comes from whichever spelling the server
 * used; when the server sent neither, that is a conversation with no title and
 * it renders as such (see `untitledLabel`), not as a fabricated one. `preview`
 * is taken from `highlight` when there is one — the adapter leaves it empty
 * today — and stays empty otherwise, which is why the preview line is rendered
 * conditionally instead of showing a placeholder for text that does not exist.
 */
/**
 * P3-1895. The longest bound of any field in this product's forms is 256
 * (template description). A search query is longer-lived prose than a
 * name, so it gets more room, but it gets a NUMBER: an unbounded field is
 * an absence of a decision, not a decision to allow everything.
 */
const SEARCH_QUERY_MAX = 512;

function normalizeSearchResult(raw: SearchResultWire): SearchResult {
  const pickString = (...candidates: unknown[]): string => {
    for (const c of candidates) {
      if (typeof c === 'string' && c !== '') return c;
    }
    return '';
  };
  return {
    ...(raw as unknown as SearchResult),
    id: typeof raw.id === 'string' ? raw.id : '',
    title: pickString(raw.title, raw.summary),
    preview: pickString(raw.preview, raw.highlight),
  };
}

/**
 * Highlight `query` inside `text`.
 *
 * P3-52: this took `string` and opened with `text.toLowerCase()`. A renderer
 * that throws on an unexpected value takes the whole application down with it —
 * the nearest ErrorBoundary wraps the entire authenticated shell.
 *
 * DELIBERATE UNREACHABLE BRANCH, registered rather than left to be found. The
 * `typeof` guard below has NO reachable caller once `normalizeSearchResult`
 * runs: both call sites are fed normalised strings, and the title site falls
 * back to the untitled label before it gets here. That was measured, not
 * assumed — with the guard deleted and the normaliser in place every test in
 * `p3-52-search-does-not-crash-the-app.test.tsx` still passes, and with the
 * normaliser reverted the crash comes back whether the guard is here or not.
 *
 * It stays because the cost is one `typeof` and the thing it prevents is this
 * file being able to take the whole window down again. Deleting it would not
 * break a test; it would restore a class of failure, which is exactly the kind
 * of removal a test suite cannot argue against on its own.
 */
function highlightMatch(text: string | null | undefined, query: string): React.ReactNode {
  if (typeof text !== 'string') return null;
  if (!query) return text;

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const idx = lowerText.indexOf(lowerQuery);

  if (idx === -1) return text;

  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + query.length);
  const after = text.slice(idx + query.length);

  return (
    <>
      {before}
      <span className="font-bold" style={{ color: 'var(--c-text-primary)' }}>{match}</span>
      {after}
    </>
  );
}

export const ConversationSearch = React.memo(function ConversationSearch({
  onSelect,
  placeholder = 'Search conversations...',
  suppressResults = false,
}: ConversationSearchProps) {
  const { t } = useTranslation('sidebar');
  const [query, setQuery] = useState('');

  // -------------------------------------------------------------------------
  // FINISH.md P3-51 (2) and P3-88 (2). This component kept its query in local
  // state and never wrote `sidebarStore.searchQuery` -- which had ZERO
  // production writers, so it was permanently ''. Three things read it and all
  // three were dead as a result: the sidebar's own title/preview filter, the
  // semantic-search debounce, and `showSemanticResults`, which gates whether
  // SemanticSearchResults mounts at all.
  //
  // The store is written HERE, at the one input the user actually types into,
  // rather than adding a second input. There was never a missing control --
  // there was a control that talked only to itself.
  // -------------------------------------------------------------------------
  const setSidebarQuery = useSidebarStore((s) => s.setSearchQuery);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // P3-1900. A throw used to set results to [] and nothing else, so a 500,
  // a dropped connection and a genuinely empty result set were one
  // indistinguishable UI. This is the state that separates them.
  const [searchFailed, setSearchFailed] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // BUG FIX: Race condition -- multiple debounced search calls can resolve
  // out of order, causing stale results to overwrite newer ones. Track a
  // monotonically increasing request counter so only the latest response
  // is applied to state.
  const searchRequestIdRef = useRef(0);

  // Debounced search
  const performSearch = useCallback(async (searchQuery: string) => {
    if (!searchQuery.trim()) {
      setResults([]);
      setSearchFailed(false);
      setIsOpen(false);
      setIsLoading(false);
      return;
    }

    const requestId = ++searchRequestIdRef.current;
    setIsLoading(true);
    try {
      // T13-5: Wire to dedicated search endpoint with highlighted results
      // P3-52: typed as the WIRE shape, then normalised. `apiFetch<T>` is an
      // unchecked cast — declaring this `SearchResult[]` is precisely what hid
      // a response with no `title` on it from the type checker.
      const data = await apiFetch<{ items?: SearchResultWire[] }>(
        `/conversations/search?q=${encodeURIComponent(searchQuery)}`,
      );
      // Only apply if this is still the most recent request
      if (searchRequestIdRef.current === requestId) {
        setResults((data?.items ?? []).map(normalizeSearchResult));
        setSearchFailed(false);
        setIsOpen(true);
        setActiveIndex(-1);
      }
    } catch {
      if (searchRequestIdRef.current === requestId) {
        // P3-1900. Open the dropdown and SAY it failed. Silence here is
        // the P0-1650 shape -- a failure wearing a success's clothes --
        // and the surface the user was looking at is the one that owes
        // them the answer, so this is inline rather than a toast.
        setResults([]);
        setSearchFailed(true);
        setIsOpen(true);
        setActiveIndex(-1);
      }
    } finally {
      if (searchRequestIdRef.current === requestId) {
        setIsLoading(false);
      }
    }
  }, []);

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value;
      setQuery(value);
      setSidebarQuery(value);

      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }

      // In semantic mode the sidebar owns the search: it debounces
      // `searchQuery` and calls memorySearchStore.performSearch. Firing the
      // keyword endpoint as well would be two requests per keystroke for one
      // set of results the user is not looking at.
      if (suppressResults) return;

      debounceRef.current = setTimeout(() => {
        performSearch(value);
      }, DEBOUNCE_MS);
    },
    [performSearch, setSidebarQuery, suppressResults],
  );

  const handleSelect = useCallback(
    (conversationId: string) => {
      setQuery('');
      setSidebarQuery('');
      setResults([]);
      setIsOpen(false);
      onSelect(conversationId);
    },
    [onSelect, setSidebarQuery],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setQuery('');
        setSidebarQuery('');
        setResults([]);
        setIsOpen(false);
        inputRef.current?.blur();
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) =>
          prev < results.length - 1 ? prev + 1 : prev,
        );
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => (prev > 0 ? prev - 1 : prev));
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        if (activeIndex >= 0 && activeIndex < results.length) {
          handleSelect(results[activeIndex].id);
        } else if (results.length > 0) {
          handleSelect(results[0].id);
        }
      }
    },
    [results, activeIndex, handleSelect, setSidebarQuery],
  );

  // P3-49: Ctrl/Cmd+K used to be bound here *as well as* in
  // use-keyboard-navigation.ts (command palette). Neither called
  // stopPropagation, so both always ran. The first press was survivable — this
  // input focused synchronously and the palette's rAF then won. The second
  // press was not: the palette was already open so its focus effect did not
  // re-run, while this handler focused unconditionally, so the caret landed in
  // the sidebar search *underneath the palette backdrop* and everything the
  // user typed went into an invisible field. `useFocusTrap` traps Tab, not
  // programmatic focus, so nothing caught it.
  //
  // Ctrl/Cmd+K now has exactly one owner: the command palette, which is where
  // the shortcut is documented and where use-chat-keyboard-shortcuts.ts
  // already declines to duplicate it for the same reason.

  // Close when clicking outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Cleanup debounce on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }
    };
  }, []);

  return (
    <div ref={containerRef} className="relative w-full">
      <div className="relative">
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (results.length > 0) setIsOpen(true);
          }}
          placeholder={placeholder}
          className="w-full rounded-md px-3 py-2 pl-9 text-sm shadow-subtle focus:outline-none transition-colors duration-150"
          style={{
            border: '1px solid var(--c-border)',
            backgroundColor: 'var(--c-bg-primary)',
            color: 'var(--c-text-primary)',
          }}
          // P3-1895. Folder name caps at 50, template title at 128,
          // template description at 256; this field and template tags were
          // the only two reaching the server with no stated bound at all.
          // Not an injection today -- which is exactly why it is a P3: the
          // cap is one attribute and its absence was nobody's decision.
          maxLength={SEARCH_QUERY_MAX}
          autoComplete="off"
          aria-label="Search conversations"
          aria-expanded={isOpen}
          role="combobox"
          aria-autocomplete="list"
          aria-activedescendant={
            activeIndex >= 0 ? `search-result-${activeIndex}` : undefined
          }
        />
        {/* Search icon */}
        <svg
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2"
          style={{ color: 'var(--c-text-secondary)' }}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
          />
        </svg>

        {/* Loading spinner */}
        {isLoading && (
          <div className="absolute right-3 top-1/2 -translate-y-1/2">
            <svg
              className="h-4 w-4 animate-spin"
              style={{ color: 'var(--c-text-secondary)' }}
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
          </div>
        )}

        {/* Keyboard hint */}
        {!query && (
          <kbd
            className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 rounded px-1.5 py-0.5 text-xs"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-secondary)',
              color: 'var(--c-text-secondary)',
            }}
          >
            {isAppleKeyboard() ? '\u2318' : 'Ctrl+'}K
          </kbd>
        )}
      </div>

      {/* Results dropdown */}
      {isOpen && (
        <ul
          className="absolute z-50 mt-1 max-h-72 w-full overflow-auto rounded-lg py-1 shadow-large"
          style={{
            border: '1px solid var(--c-border)',
            backgroundColor: 'var(--c-bg-surface)',
          }}
          role="listbox"
        >
          {searchFailed ? (
            <li
              className="px-3 py-2 text-sm"
              style={{ color: 'var(--c-danger, #d95c5c)' }}
              role="alert"
              data-testid="search-error"
            >
              {t('searchUnavailable')}
            </li>
          ) : results.length === 0 && !isLoading ? (
            <li className="px-3 py-2 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
              No conversations found
            </li>
          ) : (
            results.map((result, index) => (
              <li
                key={result.id}
                id={`search-result-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                className="cursor-pointer px-3 py-2 text-sm transition-colors duration-150"
                style={{
                  backgroundColor: index === activeIndex ? 'var(--c-bg-hover)' : undefined,
                  color: 'var(--c-text-primary)',
                }}
                onClick={() => handleSelect(result.id)}
                onMouseEnter={() => setActiveIndex(index)}
              >
                <div className="font-medium">
                  {/* P3-52: a conversation whose title the server sent as an
                      empty string is untitled, not broken. Named with the key
                      the rest of the sidebar already uses for exactly this, so
                      it is one label in five locales rather than a sixth
                      spelling of "Untitled". */}
                  {result.title
                    ? highlightMatch(result.title, query)
                    : t('untitledConversation')}
                </div>
                {result.preview && (
                  <div className="mt-0.5 truncate text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                    {highlightMatch(result.preview, query)}
                  </div>
                )}
                <div className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  {new Date(result.updated_at).toLocaleDateString()}
                </div>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
});
