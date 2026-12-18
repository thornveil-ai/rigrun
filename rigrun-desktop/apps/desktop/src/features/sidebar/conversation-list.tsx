// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, useEffect, useMemo, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ConversationMeta } from '@rigrun/chat-engine';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useConversationStore } from '@/stores';
import { ConversationItem } from './conversation-item';
import type { ContextMenuAction } from './conversation-context-menu';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// Date grouping helpers
// ---------------------------------------------------------------------------

type DateGroup = 'Today' | 'Yesterday' | 'This Week' | 'This Month' | 'Older';

function getDateGroup(timestamp: string | number | Date): DateGroup {
  const now = new Date();
  const date = new Date(timestamp);
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  // Same calendar day
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return 'Today';
  }

  if (diffDays <= 1) return 'Yesterday';
  if (diffDays <= 7) return 'This Week';
  if (date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear()) return 'This Month';
  return 'Older';
}

interface GroupedConversations {
  group: GroupKey;
  conversations: ConversationMeta[];
}

function groupConversationsByDate(conversations: ConversationMeta[]): GroupedConversations[] {
  const groups = new Map<DateGroup, ConversationMeta[]>();
  const order: DateGroup[] = ['Today', 'Yesterday', 'This Week', 'This Month', 'Older'];

  for (const conv of conversations) {
    const group = getDateGroup(conv.updated_at || conv.created_at || Date.now());
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(conv);
  }

  return order.filter((g) => groups.has(g)).map((g) => ({ group: g, conversations: groups.get(g)! }));
}

// ---------------------------------------------------------------------------
// Flat row types for the virtualizer
// ---------------------------------------------------------------------------

/**
 * The sentinel group used when date grouping is withheld (P3-54). It is a
 * distinct value rather than one of the DateGroup members so that
 * `row.group === UNGROUPED` is the ONE test for "do not render a header",
 * and no real date label can ever collide with it.
 */
const UNGROUPED = '__ungrouped__' as const;
type GroupKey = DateGroup | typeof UNGROUPED;

type FlatRow =
  | { type: 'header'; group: GroupKey; groupId: string }
  | { type: 'item'; conversation: ConversationMeta; flatConvIndex: number };

// ---------------------------------------------------------------------------
// ConversationList
//
// Virtualized scrollable list of conversation items using
// @tanstack/react-virtual. Groups conversations by date with collapsible
// headers. The virtualizer treats both group headers and conversation items
// as rows in a single flat list, using fixed row heights for efficient
// rendering at 10K+ conversations.
// ---------------------------------------------------------------------------

/** Height of a conversation item row in pixels. */
const ITEM_ROW_HEIGHT = 48;
/** Height of a group header row in pixels. */
const HEADER_ROW_HEIGHT = 28;
const OVERSCAN = 10;

interface ConversationListProps {
  conversations: ConversationMeta[];
  activeConversationId: string | null;
  focusedIndex: number;
  /** Offset so focusedIndex maps correctly (accounts for pinned items). */
  focusOffset: number;
  isPendingDelete: (id: string) => boolean;
  onSelect: (id: string) => void;
  onContextAction: (id: string, action: ContextMenuAction) => void;
  editingId?: string | null;
  editingTitle?: string;
  onEditingTitleChange?: (title: string) => void;
  onCommitRename?: (id: string, title: string) => void;
  onCancelRename?: () => void;
  /**
   * FINISH.md P3-54. True when the caller has ordered these rows by
   * `updated_at` DESCENDING. That single fact settles two separate lies the
   * row describes, which is why it is one prop and not two:
   *
   * 1. **Is the sort honest?** `updated_at` descending is the order the SERVER
   *    pages in (pinned first, then `updated_at` desc --
   *    go-server/internal/chat/store.go:520-526), so the loaded prefix really
   *    is the top of the whole corpus and sorting it is not a lie. Under any
   *    other field or direction the client is ordering an arbitrary recent
   *    window, and the list has to SAY so rather than present it as an
   *    ordering of everything.
   * 2. **Are the date headers true?** `groupConversationsByDate` reads
   *    `updated_at`. Under 'Title A-Z' or 'Highest cost' the rows are no
   *    longer in date order, so a TODAY header sits above rows from any date
   *    -- the header becomes a false statement about its own contents. When
   *    this is false the grouping is dropped entirely rather than relabelled.
   *
   * Defaults to `true` so an un-passed value never silently ACCUSES a correct
   * sort of being partial; the honest-notice path is opt-in from a caller that
   * actually knows its sort field.
   */
  sortMatchesServerOrder?: boolean;
  /**
   * True when `conversations` is a filtered view (search query, project
   * filter) rather than the whole loaded corpus. The load-more footer and its
   * counts are withheld while it is true.
   */
  isFilteredView?: boolean;
}

export const ConversationList = React.memo(function ConversationList({
  conversations,
  activeConversationId,
  focusedIndex,
  focusOffset,
  isPendingDelete,
  onSelect,
  onContextAction,
  editingId,
  editingTitle,
  onEditingTitleChange,
  onCommitRename,
  onCancelRename,
  sortMatchesServerOrder = true,
  isFilteredView = false,
}: ConversationListProps) {
  const { t } = useTranslation('sidebar');
  const scrollRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const isCollapsed = useSidebarStore((s) => s.isCollapsed);
  const storeError = useConversationStore((s) => s.error);

  // FINISH.md P3-45. `loadMoreConversations` and `hasMoreConversations` have
  // existed in conversationStore since STORES-F-V2-03 with ZERO production
  // callers -- a grep across apps/desktop/src, src and packages finds only the
  // definition. This is the caller. Without it the sidebar reaches exactly
  // PAGE_SIZE (50) conversations no matter how many the server holds.
  const hasMore = useConversationStore((s) => s.hasMoreConversations);
  const loadingMore = useConversationStore((s) => s.loadingMoreConversations);
  const loadedCount = useConversationStore((s) => s.conversations.length);
  const totalCount = useConversationStore((s) => s.totalConversations);
  const loadMore = useConversationStore((s) => s.loadMoreConversations);

  const [hiddenGroups, setHiddenGroups] = useState<Set<GroupKey>>(new Set());

  // P3-54: no date headers over a non-date ordering. A single unlabelled
  // group carries every row, so the virtualiser's flat-row machinery, the
  // focus indices and the row heights are unchanged -- only the header is
  // withheld, because only the header was making a claim it could not keep.
  const groups = useMemo(
    () =>
      sortMatchesServerOrder
        ? groupConversationsByDate(conversations)
        : conversations.length > 0
          ? [{ group: UNGROUPED, conversations }]
          : [],
    [conversations, sortMatchesServerOrder],
  );

  const toggleGroup = useCallback((group: GroupKey) => {
    setHiddenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }, []);

  // Build a flat list of rows: headers + visible conversation items
  const flatRows = useMemo(() => {
    const rows: FlatRow[] = [];
    let convIndex = 0;

    for (const { group, conversations: groupConvs } of groups) {
      const groupId = `conv-group-${group.toLowerCase().replace(/\s+/g, '-')}`;
      // No header row at all for the ungrouped case — not an empty one, not a
      // blank one. A zero-height placeholder would still occupy a virtual row
      // index and shift every focus calculation by one.
      if (group !== UNGROUPED) rows.push({ type: 'header', group, groupId });

      const isHidden = hiddenGroups.has(group);
      if (!isHidden) {
        for (const conv of groupConvs) {
          rows.push({ type: 'item', conversation: conv, flatConvIndex: convIndex });
          convIndex++;
        }
      } else {
        // Even when hidden, advance the convIndex for focus tracking
        convIndex += groupConvs.length;
      }
    }

    return rows;
  }, [groups, hiddenGroups]);

  // Virtualizer
  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      flatRows[index].type === 'header' ? HEADER_ROW_HEIGHT : ITEM_ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  // Auto-scroll to keep focused item visible via the virtualizer
  useEffect(() => {
    if (focusedIndex < focusOffset) return;
    const localConvIndex = focusedIndex - focusOffset;
    if (localConvIndex < 0 || localConvIndex >= conversations.length) return;

    // Find the flat row index for this conversation index
    const rowIndex = flatRows.findIndex(
      (r) => r.type === 'item' && r.flatConvIndex === localConvIndex,
    );
    if (rowIndex >= 0) {
      virtualizer.scrollToIndex(rowIndex, { align: 'auto' });
    }
  }, [focusedIndex, focusOffset, conversations.length, flatRows, virtualizer]);

  // -------------------------------------------------------------------------
  // FINISH.md P3-45 -- reaching conversation N.
  //
  // The trailing row is a real BUTTON, not a bare sentinel div, and that is
  // deliberate. An IntersectionObserver-only sentinel means the only way to
  // reach conversation 1,594 is to physically scroll a mouse wheel: a
  // keyboard-only user, a screen-reader user, and any environment without
  // IntersectionObserver all get a list that silently stops at 50 with no
  // affordance and no explanation -- which is the defect this row exists to
  // close, re-introduced for a subset of users. The observer AUTO-CLICKS the
  // button when it scrolls into view; the button is what makes the capability
  // exist at all. If IntersectionObserver is missing the row still works, and
  // it says what it is about to do rather than failing silently.
  // -------------------------------------------------------------------------
  const requestMore = useCallback(() => {
    if (!hasMore || loadingMore) return;
    hasPagedRef.current = true;
    void loadMore();
  }, [hasMore, loadingMore, loadMore]);

  // How many the server still holds that are not loaded. `null` rather than a
  // guess when `total` has not arrived: an invented number in a caption whose
  // whole purpose is to stop the list lying about its own size would be the
  // same defect in a new place.
  const remaining =
    typeof totalCount === 'number' && totalCount > loadedCount ? totalCount - loadedCount : null;

  // Has anyone actually asked for more in this session?
  //
  // Same audit row as P3-1010, one step further. That row fixed the GRAMMAR
  // of "All 1 conversations loaded" -- the first sentence the sidebar says to
  // a new user. The sentence itself was still the wrong thing to say to them.
  // P3-1010's test still guards the plural resolution, because the paged case
  // below can still reach any count.
  //
  // `hasMore === false` is the state MOST people are permanently in -- a
  // first page holds more conversations than they have -- so the
  // "that is every conversation" line below sat under a list of three
  // forever, restating what the list already showed. It earns its place at
  // exactly one moment: after a press of "Load older conversations", when
  // the question "did that get everything?" actually exists.
  //
  // A ref, not state: nothing re-renders because of it on its own. It is set
  // on the same click that triggers the load, and the load's own re-render
  // is what shows the answer.
  const hasPagedRef = useRef(false);
  // The footer speaks for the whole corpus, so it is withheld whenever these
  // rows are a FILTERED view of it: "all 1,594 loaded" printed beneath three
  // search hits would be a new false statement of exactly the kind this row
  // exists to remove. `conversations.length !== loadedCount` cannot stand in
  // for this — the caller already splits pinned rows into their own section,
  // so the prop is legitimately shorter than the store on an unfiltered view.
  const showFooter = !isFilteredView && loadedCount > 0;
  // P3-54: only a sort that is NOT the server's own order, over a corpus that
  // is NOT fully loaded, is sorting a window.
  const sortIsPartial = showFooter && hasMore && !sortMatchesServerOrder;

  useEffect(() => {
    const el = loadMoreRef.current;
    const root = scrollRef.current;
    if (!el || !root || !hasMore || !showFooter) return;
    if (typeof IntersectionObserver === 'undefined') return; // button still works
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) requestMore();
      },
      { root, rootMargin: '200px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, showFooter, requestMore]);

  if (isCollapsed) return null;

  if (conversations.length === 0) {
    // Show error banner with retry when backend is unreachable
    if (storeError) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8">
          <p
            className="text-center text-xs"
            style={{ color: 'var(--c-danger, #ef4444)' }}
          >
            {t('list.loadFailed')}
          </p>
          <button
            onClick={() => useConversationStore.getState().fetchConversations()}
            className="rounded-md px-3 py-1 text-xs font-medium"
            style={{
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
              backgroundColor: 'var(--c-bg-surface)',
            }}
          >
            {t('list.retry')}
          </button>
        </div>
      );
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-8">
        <p
          className="text-center text-sm font-medium"
          style={{ color: 'var(--c-text-primary)' }}
        >
          {t('list.emptyTitle')}
        </p>
        {/* FINISH.md P3-1011. This read "Type a message below to get started"
            and it is rendered IN THE SIDEBAR, where "below" points at the
            avatar, a status dot, a shield and a gear -- not at a composer,
            which is in the other column. A direction is a promise about the
            layout, and this one was false in the only place it is shown; the
            sentence names the destination instead. */}
        <p
          className="text-center text-xs"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {t('list.emptyHint')}
        </p>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="flex-1 overflow-y-auto overflow-x-hidden"
      data-testid="conversation-list-scroll"
    >
      {/* `role="listbox"` sits on the spacer, not on the scroll container.
          The trailing load-more control is a BUTTON, and a listbox whose
          children include a button is not a listbox — the same invalid pairing
          P3-55 fixed in folder-tree.tsx. Keeping the role on the element that
          holds only rows means the footer is a sibling of the listbox rather
          than a member of it, and the scroll container stays the observer root
          and the thing the user scrolls. */}
      <div
        role="listbox"
        aria-label={t('title')}
        style={{
          height: virtualizer.getTotalSize(),
          width: '100%',
          position: 'relative',
        }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const row = flatRows[virtualRow.index];

          if (row.type === 'header') {
            const isHidden = hiddenGroups.has(row.group);
            return (
              <div
                key={`header-${row.group}`}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: `${virtualRow.size}px`,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                <div
                  className="flex items-center justify-between px-3 py-1.5"
                  style={{ backgroundColor: 'var(--c-bg-primary)' }}
                >
                  <span
                    className="text-xs font-medium uppercase tracking-wider select-none"
                    style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
                  >
                    {row.group}
                  </span>
                  <button
                    type="button"
                    className="tap-target px-1.5 text-xs transition-colors focus-visible:outline-none"
                    style={{ color: 'var(--c-text-tertiary)', fontSize: '0.625rem' }}
                    onClick={() => toggleGroup(row.group)}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.color = 'var(--c-text-secondary)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color = 'var(--c-text-tertiary)';
                    }}
                    aria-expanded={!isHidden}
                    aria-controls={row.groupId}
                    aria-label={
                      isHidden
                        ? t('list.showGroup', { group: row.group })
                        : t('list.hideGroup', { group: row.group })
                    }
                  >
                    {isHidden ? t('list.show') : t('list.hide')}
                  </button>
                </div>
              </div>
            );
          }

          // type === 'item'
          const conv = row.conversation;
          return (
            <div
              key={conv.id}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              <ConversationItem
                conversation={conv}
                isActive={conv.id === activeConversationId}
                isFocused={focusedIndex === focusOffset + row.flatConvIndex}
                isPendingDelete={isPendingDelete(conv.id)}
                onSelect={onSelect}
                onContextAction={onContextAction}
                editingId={editingId}
                editingTitle={editingTitle}
                onEditingTitleChange={onEditingTitleChange}
                onCommitRename={onCommitRename}
                onCancelRename={onCancelRename}
              />
            </div>
          );
        })}
      </div>

      {showFooter && (
        <div data-testid="conversation-list-footer">
            {sortIsPartial && (
              <p
                className="px-3 pt-1 text-center"
                style={{ color: 'var(--c-text-tertiary)', fontSize: '0.625rem' }}
                data-testid="conversation-list-sort-scope"
              >
                {t('list.sortCoversLoadedOnly', { n: loadedCount })}
              </p>
            )}
            {hasMore ? (
              <button
                ref={loadMoreRef}
                type="button"
                className="w-full px-3 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
                style={{ color: 'var(--c-text-secondary)' }}
                onClick={requestMore}
                disabled={loadingMore}
                data-testid="conversation-list-load-more"
                aria-busy={loadingMore}
              >
                {loadingMore
                  ? t('list.loadingMore')
                  : remaining !== null
                    ? t('list.loadMoreCount', { n: remaining })
                    : t('list.loadMore')}
              </button>
            ) : hasPagedRef.current ? (
              <p
                className="px-3 py-2 text-center"
                style={{ color: 'var(--c-text-tertiary)', fontSize: '0.625rem' }}
                data-testid="conversation-list-all-loaded"
              >
                {/* FINISH.md P3-1010. This said "All 1 conversations loaded"
                    -- the first sentence the sidebar says to a new user, and
                    it was ungrammatical at the one count a new user has.
                    `count` rather than `n` because that is the name i18next
                    resolves plural forms from; Arabic's six forms are spelled
                    out in ar/sidebar.json the way `systemStatus.chatModelCount`
                    already does, so a two- or few- count cannot fall through
                    to the raw key. */}
                {t('list.allLoaded', { count: loadedCount })}
              </p>
            ) : null}
        </div>
      )}
    </div>
  );
});
