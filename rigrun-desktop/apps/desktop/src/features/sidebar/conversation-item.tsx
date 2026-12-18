// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConversationMeta } from '@rigrun/chat-engine';
import { ConversationContextMenu, type ContextMenuAction } from './conversation-context-menu';
import { useBulkSelectionStore } from './bulkSelectionStore';
import { useDragConversation } from './use-drag-conversation';
import { sanitizeTextInput } from '@rigrun/shared/sanitize';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { useTranslation } from '@/lib/use-translation';

/**
 * SIDE-C03 FIX: Sanitize display text — strip bidi/control chars and
 * zero-width chars. React JSX escaping handles HTML safety, so we do NOT
 * strip HTML tags here — that would destroy literal angle brackets in
 * user-typed titles (e.g. "<script>" displayed as text).
 */
function sanitizeDisplayText(text: string, maxLen = 200): string {
  return sanitizeTextInput(text).slice(0, maxLen);
}

// ---------------------------------------------------------------------------
// ConversationItem
//
// A single row in the conversation list. Displays a truncated title, muted
// preview text, and a relative timestamp. Shows a pin icon on the left when
// pinned and an unread teal dot when applicable. On hover, a three-dot
// menu trigger appears. Right-click also opens the context menu.
// ---------------------------------------------------------------------------

function relativeTime(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  if (Number.isNaN(then)) return '';
  const diffMs = now - then;
  if (diffMs < 0) return 'just now';
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffSec < 60) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffHour < 24) return `${diffHour}h ago`;
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

interface ConversationItemProps {
  conversation: ConversationMeta;
  isActive: boolean;
  isFocused: boolean;
  isPendingDelete: boolean;
  hasUnread?: boolean;
  compact?: boolean;
  onSelect: (id: string) => void;
  onContextAction: (id: string, action: ContextMenuAction) => void;
  /** F-58: ID of the conversation currently being inline-renamed. */
  editingId?: string | null;
  /** F-58: Current value of the inline rename input. */
  editingTitle?: string;
  /** F-58: Callback when the inline rename input value changes. */
  onEditingTitleChange?: (title: string) => void;
  /** F-58: Commit the inline rename. */
  onCommitRename?: (id: string, title: string) => void;
  /** F-58: Cancel the inline rename. */
  onCancelRename?: () => void;
}

export const ConversationItem = React.memo(function ConversationItem({
  conversation,
  isActive,
  isFocused,
  isPendingDelete,
  hasUnread = false,
  compact = false,
  onSelect,
  onContextAction,
  editingId,
  editingTitle,
  onEditingTitleChange,
  onCommitRename,
  onCancelRename,
}: ConversationItemProps) {
  const { t } = useTranslation('sidebar');
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isHovered, setIsHovered] = useState(false);

  // F-58: Inline rename
  const isEditing = editingId === conversation.id;
  const editInputRef = useRef<HTMLInputElement>(null);
  // BUG FIX: Track whether Enter/save was pressed so blur doesn't cancel a committed rename.
  const savedRef = useRef(false);

  useEffect(() => {
    if (isEditing) {
      // Reset save flag when entering edit mode
      savedRef.current = false;
      // Focus and select all text when entering edit mode
      requestAnimationFrame(() => {
        editInputRef.current?.focus();
        editInputRef.current?.select();
      });
    }
  }, [isEditing]);

  // Bulk selection
  const isSelecting = useBulkSelectionStore((s) => s.isSelecting);
  const selectedIds = useBulkSelectionStore((s) => s.selectedIds);
  const toggleSelection = useBulkSelectionStore((s) => s.toggle);
  const isSelected = selectedIds.has(conversation.id);

  // Drag source for dnd-kit
  const {
    dragAttributes,
    dragListeners,
    setDragNodeRef,
    isDragging,
    dragStyle,
  } = useDragConversation({
    conversationId: conversation.id,
    conversationTitle: conversation.title,
  });

  // SIDE-C03: Sanitize title and preview for display
  const safeTitle = useMemo(() => sanitizeDisplayText(conversation.title), [conversation.title]);

  // Whether this conversation has a build, and whether it is still going.
  // Selected narrowly so a progress event in one conversation does not re-render
  // every row in the sidebar.
  const buildState = useBuildRunStore((s2) => {
    const match = s2.history.find((b) => b.conversation_id === conversation.id);
    if (!match) return null;
    return match.state === 'running' ? 'running' : 'done';
  });
  const safePreview = useMemo(
    () => conversation.preview ? sanitizeDisplayText(conversation.preview) : undefined,
    [conversation.preview],
  );

  const handleCheckboxClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      toggleSelection(conversation.id);
    },
    [conversation.id, toggleSelection],
  );

  const handleClick = useCallback(() => {
    if (isSelecting) {
      toggleSelection(conversation.id);
      return;
    }
    onSelect(conversation.id);
  }, [conversation.id, onSelect, isSelecting, toggleSelection]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setMenuPos({ x: e.clientX, y: e.clientY });
    },
    [],
  );

  const handleMenuButtonClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      setMenuPos({ x: rect.right, y: rect.bottom });
    },
    [],
  );

  const handleAction = useCallback(
    (action: ContextMenuAction) => {
      onContextAction(conversation.id, action);
    },
    [conversation.id, onContextAction],
  );

  const handleCloseMenu = useCallback(() => {
    setMenuPos(null);
  }, []);

  if (isPendingDelete) {
    return (
      <div
        className="flex items-center px-3 py-2 text-xs italic"
        style={{ color: 'var(--c-text-secondary)', opacity: 0.5 }}
      >
        {t('item.deleting')}
      </div>
    );
  }

  const bgColor = isActive
    ? 'var(--c-bg-hover)'
    : isFocused
      ? 'var(--c-border)'
      : 'transparent';

  return (
    <>
      <div
        ref={setDragNodeRef}
        className={`sidebar-item ${isActive ? 'sidebar-item-active' : ''} group relative flex cursor-pointer items-start gap-2 ${compact ? 'px-3 py-1.5' : 'px-3 py-2'}`}
        style={{
          backgroundColor: isSelected ? 'var(--c-bg-hover)' : bgColor,
          ...dragStyle,
          // FINISH.md P3-56 (1). KEYBOARD FOCUS WAS A 1.21:1 BACKGROUND CHANGE.
          //
          // The focused row got `backgroundColor: var(--c-border)` and nothing
          // else. Measured on the shipped tokens rather than argued about:
          // --c-border against --c-bg-primary is 1.19:1 in dark (#1E2A2D on
          // #141A1D) and 1.23:1 in light (#D2DCDF on #EDF1F3), against the
          // 3:1 WCAG 1.4.11 asks of a non-text indicator. Arrowing down a long
          // list, you could not see where you were.
          //
          // The model is in this same file: the ACTIVE row is marked with a 3px
          // accent bar (`.sidebar-item-active::before`), which is legible. The
          // focus ring copies the COLOUR rather than the bar, so focus and
          // active stay distinguishable when they are the same row. --c-accent
          // measures 6.56:1 (dark) and 5.66:1 (light) against the list
          // background; the background tint is kept because it is still a
          // useful second cue, not because it was ever sufficient.
          //
          // Focus outranks selection at 2px: a selected row the user has not
          // arrowed to already reads as selected through its own 1px outline
          // and its background, so the thicker ring is the one carrying the
          // information that is otherwise invisible.
          outline: isFocused
            ? '2px solid var(--c-accent)'
            : isSelected
              ? '1px solid var(--c-accent)'
              : 'none',
          outlineOffset: isFocused ? '-2px' : undefined,
        }}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        role="option"
        aria-selected={isActive}
        tabIndex={isFocused ? 0 : -1}
        data-conversation-id={conversation.id}
        {...dragAttributes}
        {...dragListeners}
      >
        {/* Bulk selection checkbox */}
        {isSelecting && (
          <button
            type="button"
            className="mt-0.5 flex-shrink-0 flex h-4 w-4 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: isSelected ? 'var(--c-accent)' : 'transparent',
              borderColor: isSelected ? 'var(--c-accent)' : 'var(--c-text-secondary)',
            }}
            onClick={handleCheckboxClick}
            role="checkbox"
            aria-checked={isSelected}
            aria-label={t('item.selectConversation', { title: safeTitle })}
          >
            {isSelected && (
              <svg className="h-3 w-3" fill="none" stroke="var(--c-bg-primary)" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
              </svg>
            )}
          </button>
        )}

        {/* Pin indicator */}
        {conversation.pinned && !isSelecting && (
          <div
            className="mt-0.5 flex-shrink-0"
            style={{ color: 'var(--c-accent)' }}
            aria-label={t('item.pinned')}
          >
            <svg
              className="h-3 w-3"
              fill="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
            </svg>
          </div>
        )}

        {/* Content */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1">
            {isEditing ? (
              <input
                ref={editInputRef}
                type="text"
                value={editingTitle ?? ''}
                onChange={(e) => onEditingTitleChange?.(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    savedRef.current = true;
                    onCommitRename?.(conversation.id, editingTitle ?? '');
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    onCancelRename?.();
                  }
                }}
                onBlur={() => {
                  // BUG FIX: Only cancel if Enter/save was NOT pressed.
                  // Pressing Enter triggers blur, which would undo the save.
                  if (!savedRef.current) {
                    onCancelRename?.();
                  }
                }}
                className="w-full min-w-0 truncate rounded border px-1 py-0 text-sm font-medium outline-none"
                style={{
                  color: 'var(--c-text-primary)',
                  backgroundColor: 'var(--c-bg-surface)',
                  borderColor: 'var(--c-accent)',
                }}
                onClick={(e) => e.stopPropagation()}
                aria-label={t('item.renameConversation')}
              />
            ) : (
              <span className="flex min-w-0 items-center gap-1.5">
                {/* The one cross-conversation affordance for builds.
                    A build renders only inside its own conversation, so this
                    dot is how you learn one is running somewhere else — and
                    clicking the row is how you get back to it. No rail, no
                    second list: the conversation list IS the build index. */}
                {buildState && (
                  <span
                    className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{
                      backgroundColor:
                        buildState === 'running' ? 'var(--c-accent)' : 'var(--c-text-tertiary)',
                      boxShadow: buildState === 'running' ? '0 0 6px var(--c-accent)' : undefined,
                    }}
                    aria-hidden
                  />
                )}
                <span
                  className="truncate text-sm font-medium"
                  style={{ color: 'var(--c-text-primary)' }}
                  title={
                    buildState === 'running'
                      ? t('item.buildRunning', { title: safeTitle })
                      : safeTitle
                  }
                >
                  {safeTitle}
                </span>
              </span>
            )}

            {/* Timestamp */}
            <span
              className="flex-shrink-0 text-xs whitespace-nowrap"
              style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
            >
              {relativeTime(conversation.updated_at)}
            </span>
          </div>

          {/* Preview text (hidden in compact mode, and when it is the title)

              FINISH.md P3-1012. A conversation's title is derived from its
              first message and so is its preview, so on the very first row a
              new user ever sees, this printed the SAME SENTENCE TWICE -- a
              CSS-truncated title ("In one short sentence, what is the capital
              of Fr...") with a full copy of the identical string under it.

              EQUALITY, not a prefix test. A preview that merely STARTS with
              the title carries the rest of the message, which is the whole
              point of a preview; hiding that would trade a repetition for a
              deletion. Only an exact duplicate adds nothing, and that is the
              case the audit photographed. */}
          {!compact && safePreview && safePreview.trim() !== safeTitle.trim() && (
            <div
              className="mt-0.5 truncate text-xs"
              style={{ color: 'var(--c-accent)' }}
            >
              {safePreview}
            </div>
          )}
        </div>

        {/* Unread indicator */}
        {hasUnread && (
          <div
            className="mt-1.5 h-2 w-2 flex-shrink-0 rounded-full"
            style={{ backgroundColor: 'var(--c-accent)' }}
            aria-label={t('item.unread')}
          />
        )}

        {/* Three-dot menu trigger — always in the DOM so keyboard/AT users can
            reach it (it was mouse-hover-only), revealed on hover OR focus. */}
        {(
          <button
            type="button"
            className={`tap-target absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:opacity-100 ${isHovered ? 'opacity-100' : 'opacity-0'} rr-hover-bg rr-hover-fg`}
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={handleMenuButtonClick}
            // FINISH.md P3-56 (2). This was `t('contextMenu.conversationActions')`
            // with no interpolation, so fifty rows announced "Conversation
            // actions" identically and tabbing produced ~100 stops alternating
            // title / "Conversation actions" with nothing saying which row a
            // given button belonged to. The pattern was already in this file:
            // `item.selectConversation` two hundred lines above takes a
            // `{ title }` placeholder. Same title, same sanitiser -- a screen
            // reader now hears the row's name on both controls, which is what
            // makes a list of identical buttons navigable.
            //
            // The un-interpolated key is KEPT rather than renamed: it is still
            // correct in `conversation-context-menu.tsx`, where the control
            // labels the menu already opened for one known conversation.
            aria-label={t('contextMenu.conversationActionsFor', { title: safeTitle })}
            title={t('contextMenu.moreActions')}
          >
            <svg
              className="h-4 w-4"
              fill="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <circle cx="12" cy="5" r="1.5" />
              <circle cx="12" cy="12" r="1.5" />
              <circle cx="12" cy="19" r="1.5" />
            </svg>
          </button>
        )}
      </div>

      {/* Context menu portal */}
      {menuPos && (
        <ConversationContextMenu
          conversationId={conversation.id}
          isPinned={conversation.pinned}
          isArchived={conversation.archived}
          position={menuPos}
          onAction={handleAction}
          onClose={handleCloseMenu}
        />
      )}
    </>
  );
});
