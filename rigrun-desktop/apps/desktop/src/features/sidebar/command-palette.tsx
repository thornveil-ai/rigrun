// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import type { ConversationMeta } from '@rigrun/chat-engine';
import { apiFetch } from '@/lib/api';
import { sanitizeTextInput, stripHtmlTags } from '@rigrun/shared/sanitize';

/**
 * SIDE-C03 FIX: Sanitize text for display — strip HTML, bidi overrides,
 * control chars, and zero-width chars.
 */
function sanitizeDisplay(text: string): string {
  return sanitizeTextInput(stripHtmlTags(text)).slice(0, 200);
}

// ---------------------------------------------------------------------------
// CommandPalette
//
// Cmd+K overlay for fuzzy-searching across conversation titles and content.
// Displays results with highlighted matching text. Supports keyboard
// navigation (Up/Down/Enter/Escape) and remembers recent searches in memory.
//
// F-61: REMOVED sessionStorage persistence of search history.
// IL5 compliance: search queries must not be persisted in unencrypted
// browser storage. Recent searches are now held in-memory only and
// cleared when the component unmounts or the page reloads.
// ---------------------------------------------------------------------------
const DEBOUNCE_MS = 200;
const MAX_RECENT = 5;

interface SearchResult extends ConversationMeta {
  preview: string;
}

function highlightMatch(text: string, query: string): React.ReactNode {
  // SIDE-C03: Sanitize text before rendering
  const safeText = sanitizeDisplay(text);
  if (!query) return safeText;
  const lower = safeText.toLowerCase();
  const lowerQ = query.toLowerCase();
  const idx = lower.indexOf(lowerQ);
  if (idx === -1) return safeText;

  const before = safeText.slice(0, idx);
  const match = safeText.slice(idx, idx + query.length);
  const after = safeText.slice(idx + query.length);

  return (
    <>
      {before}
      <span style={{ color: 'var(--c-accent)', fontWeight: 600 }}>{match}</span>
      {after}
    </>
  );
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (conversationId: string) => void;
}

export const CommandPalette = React.memo(function CommandPalette({
  isOpen,
  onClose,
  onSelect,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  /**
   * How many conversations the server says MATCH, as opposed to how many it
   * sent back. FINISH.md P3-53.
   *
   * `performSearch` sends no `limit` and `handleListConversations` defaults to
   * 20 (clamped 1..100), so against a 1,594-conversation store "Alchemist"
   * returned 20 of 241 and "the" 20 of 1,581 — with no scroll, no count and no
   * indication, which is how a user searching a common project name concludes
   * that twenty hits are all of them.
   *
   * The figure was never missing: `PaginatedResponse.Total` rides on every one
   * of those responses and this component read `items` and dropped it.
   *
   * `null` means the server reported no total, which is a different fact from
   * zero and renders nothing rather than "0".
   */
  const [matchTotal, setMatchTotal] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // F-61: In-memory only -- no sessionStorage persistence
  const [recentSearches, setRecentSearches] = useState<string[]>([]);

  const inputRef = useRef<HTMLInputElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Monotonic request token -- only the newest search may write state. */
  const searchSeq = useRef(0);
  useFocusTrap(paletteRef, isOpen);

  // Focus input when opening
  useEffect(() => {
    if (isOpen) {
      // Retire anything still in flight from the previous opening, and the
      // debounce that would have started one.
      searchSeq.current++;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setQuery('');
      setResults([]);
      setActiveIndex(0);
      // Small delay to let the portal mount
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [isOpen]);

  // Cleanup debounce
  useEffect(() => {
    return () => {
      searchSeq.current++;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  // FINISH.md P3-229. Two defects lived in this function, and both of them
  // only ever showed themselves as a flaky test.
  //
  // (1) `setResults(data.items)` wrote a response field straight into state
  //     that the render then dereferences -- `results.length` at the combobox,
  //     at the empty state, and at the list. A body without `items` (an error
  //     envelope, a shape change, a proxy's own JSON) made `results`
  //     `undefined` and THE NEXT RENDER THREW, taking the palette and
  //     everything above it with it. That is a white screen in the product,
  //     not a test-only concern. The suite caught it only because
  //     p3-49-command-palette-focus's mock resolves `{ results: [] }` -- a
  //     body with no `items` in it -- and even then only when CPU load
  //     stretched the gap between the keystroke and the end of the test past
  //     the 200ms debounce, so the write landed while the palette was still
  //     mounted. `results: SearchResult[]` was a type nothing checked at
  //     runtime.
  //
  // (2) There was no staleness guard. This is fired from a debounce and
  //     nothing awaits it, so a slow response for "pier" could land after a
  //     fast one for "pier sixteen" and overwrite it -- results belonging to a
  //     query the user has already moved past. `searchSeq` makes the newest
  //     request the only one allowed to write, which also covers the palette
  //     being closed, reopened or unmounted while a request is in flight.
  //
  // Neither is fixed by waiting longer anywhere. The write was always going to
  // land; what was wrong is what it landed WITH.
  const performSearch = useCallback(async (searchQuery: string, token: number) => {
    if (!searchQuery.trim()) {
      if (token === searchSeq.current) {
        setResults([]);
        setMatchTotal(null);
        setIsLoading(false);
      }
      return;
    }

    setIsLoading(true);
    try {
      const data = await apiFetch<{ items?: unknown; total?: unknown }>(
        `/conversations?search=${encodeURIComponent(searchQuery)}`,
      );
      if (token !== searchSeq.current) return;
      setResults(Array.isArray(data?.items) ? (data.items as SearchResult[]) : []);
      // Narrowed here rather than declared `total: number`, for reason (1)
      // above: `apiFetch<T>` is an unchecked cast, so a declared type would put
      // whatever the wire carried straight into the DOM.
      setMatchTotal(
        typeof data?.total === 'number' && Number.isFinite(data.total) ? data.total : null,
      );
      setActiveIndex(0);
    } catch {
      if (token !== searchSeq.current) return;
      setResults([]);
      setMatchTotal(null);
    } finally {
      if (token === searchSeq.current) setIsLoading(false);
    }
  }, []);

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value;
      setQuery(value);

      if (debounceRef.current) clearTimeout(debounceRef.current);
      const token = ++searchSeq.current;
      debounceRef.current = setTimeout(() => {
        performSearch(value, token);
      }, DEBOUNCE_MS);
    },
    [performSearch],
  );

  const handleSelect = useCallback(
    (conversationId: string) => {
      // F-61: Save to in-memory recent searches only (no sessionStorage)
      if (query.trim()) {
        const updated = [
          query.trim(),
          ...recentSearches.filter((s) => s !== query.trim()),
        ].slice(0, MAX_RECENT);
        setRecentSearches(updated);
      }

      searchSeq.current++;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setQuery('');
      setResults([]);
      setMatchTotal(null);
      onSelect(conversationId);
      onClose();
    },
    [query, recentSearches, onSelect, onClose],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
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
        }
      }
    },
    [results, activeIndex, handleSelect, onClose],
  );

  // The SECOND unawaited caller of performSearch, and it had the same two
  // problems: no cancellation of a debounce already pending for whatever was
  // typed, and no claim on the result. Clicking a recent search could
  // therefore be overwritten a moment later by the query it replaced.
  const handleRecentClick = useCallback(
    (search: string) => {
      setQuery(search);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      void performSearch(search, ++searchSeq.current);
    },
    [performSearch],
  );

  if (!isOpen) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-start justify-center pt-24"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Search conversations"
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'var(--c-overlay)' }}
      />

      {/* Palette body */}
      <div
        ref={paletteRef}
        className="relative z-10 w-full max-w-lg overflow-hidden rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
      >
        {/* Search input */}
        <div
          className="flex items-center gap-3 px-4 py-3"
          style={{ borderBottom: '1px solid var(--c-border)' }}
        >
          <svg
            className="h-5 w-5 flex-shrink-0"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
            />
          </svg>

          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            /* FINISH.md P4-27. This read "Search conversations..." — byte for
               byte what ConversationSearch's field reads. Two distinct
               controls announcing themselves identically is an accessibility
               defect on its own, and it made them indistinguishable to
               `getByPlaceholderText`, so a test aiming at one could silently
               bind the other. The accessible NAMES already differed ("Search"
               here, "Search conversations" there); only the placeholder did
               not. "Find" rather than "Search all", because with the result
               cap below still in place "all" would be the next wrong claim. */
            placeholder="Find a conversation..."
            className="flex-1 bg-transparent text-sm outline-none placeholder-opacity-50"
            style={{ color: 'var(--c-text-primary)' }}
            autoComplete="new-password"
            data-lpignore="true"
            data-form-type="other"
            aria-label="Search"
            role="combobox"
            aria-expanded={results.length > 0}
            aria-autocomplete="list"
            aria-activedescendant={
              activeIndex >= 0 ? `palette-result-${activeIndex}` : undefined
            }
          />

          {isLoading && (
            <svg
              className="h-4 w-4 animate-spin"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              style={{ color: 'var(--c-text-secondary)' }}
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
          )}

          <kbd
            className="rounded px-1.5 py-0.5 text-xs"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              color: 'var(--c-text-secondary)',
              border: '1px solid var(--c-border)',
            }}
          >
            Esc
          </kbd>
        </div>

        {/* Results or recent searches */}
        <div className="max-h-80 overflow-y-auto">
          {query.trim() === '' && recentSearches.length > 0 && (
            <div className="px-4 py-2">
              <div
                className="mb-1 text-xs font-medium uppercase tracking-wider"
                style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
              >
                Recent searches
              </div>
              {recentSearches.map((search, i) => (
                <button
                  key={`recent-${i}`}
                  type="button"
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs transition-colors rr-hover-bg"
                  style={{ color: 'var(--c-text-secondary)' }}
                  onClick={() => handleRecentClick(search)}
                >
                  <svg
                    className="h-3 w-3 flex-shrink-0"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    style={{ color: 'var(--c-text-secondary)' }}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                    />
                  </svg>
                  {search}
                </button>
              ))}
            </div>
          )}

          {query.trim() !== '' && results.length === 0 && !isLoading && (
            <div className="px-4 py-6 text-center">
              <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                No conversations found
              </p>
            </div>
          )}

          {results.length > 0 && (
            <ul role="listbox" className="py-1">
              {results.map((result, index) => (
                <li
                  key={result.id}
                  id={`palette-result-${index}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  className="cursor-pointer px-4 py-2 transition-colors"
                  style={{
                    backgroundColor:
                      index === activeIndex ? 'var(--c-bg-hover)' : 'transparent',
                  }}
                  onClick={() => handleSelect(result.id)}
                  onMouseEnter={() => setActiveIndex(index)}
                >
                  <div
                    className="text-sm font-medium truncate"
                    style={{ color: 'var(--c-text-primary)' }}
                  >
                    {highlightMatch(result.title, query)}
                  </div>
                  {result.preview && (
                    <div
                      className="mt-0.5 truncate text-xs"
                      style={{ color: 'var(--c-text-secondary)' }}
                    >
                      {highlightMatch(result.preview, query)}
                    </div>
                  )}
                  <div
                    className="mt-0.5 text-xs"
                    style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
                  >
                    {new Date(result.updated_at).toLocaleDateString()}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Footer hints */}
        <div
          className="flex items-center gap-4 px-4 py-2 text-xs"
          style={{
            borderTop: '1px solid var(--c-border)',
            color: 'var(--c-text-secondary)',
            fontSize: '0.625rem',
          }}
        >
          <span>
            <kbd className="rounded px-1 py-0.5" style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}>
              {'\u2191\u2193'}
            </kbd>{' '}
            navigate
          </span>
          <span>
            <kbd className="rounded px-1 py-0.5" style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}>
              {'\u23CE'}
            </kbd>{' '}
            select
          </span>
          <span>
            <kbd className="rounded px-1 py-0.5" style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}>
              Esc
            </kbd>{' '}
            close
          </span>

          {/* FINISH.md P3-53 — how many results EXIST, beside how many are on
              screen. Rendered only when the server sent a total and that total
              is larger than the page, because "20 / 20" is noise.

              WRITTEN IN NUMERALS, and that is a decision rather than a
              shorthand. This component imports no `useTranslation` at all
              (P3-56(4) lists it as one of three surfaces that hardcode
              English), so the honest choices here were to add a new English
              sentence to a file whose i18n-baseline budget is a fixed 10, or
              to say the same thing in a form that needs no translation.
              "20 / 241" is legible in every locale the app offers and adds
              nothing to the debt P3-56 has to pay.

              This states the cap; it does not lift it. Reaching the other
              221 needs paging or a raised `limit`, which is a request-shape
              change and not this row's acceptance — the row is about the
              product not ADMITTING the cap. */}
          {matchTotal !== null && matchTotal > results.length && (
            <span className="ml-auto tabular-nums" data-testid="palette-result-scope">
              {results.length} / {matchTotal}
            </span>
          )}
        </div>
      </div>
    </div>,
    typeof document !== 'undefined' ? document.body : (null as unknown as Element),
  );
});
