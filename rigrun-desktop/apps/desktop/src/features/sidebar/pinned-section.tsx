// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import type { ConversationMeta } from '@rigrun/chat-engine';
import { ConversationItem } from './conversation-item';
import type { ContextMenuAction } from './conversation-context-menu';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// PinnedSection
//
// Separate section above the main conversation list showing pinned
// conversations. Displays up to 5 items by default with a "Show more"
// toggle if there are additional pinned conversations. Each item is
// rendered in compact mode.
// ---------------------------------------------------------------------------

const DEFAULT_VISIBLE = 5;

interface PinnedSectionProps {
  conversations: ConversationMeta[];
  activeConversationId: string | null;
  focusedIndex: number;
  /** Offset so focusedIndex maps correctly to pinned items. */
  focusOffset: number;
  isPendingDelete: (id: string) => boolean;
  onSelect: (id: string) => void;
  onContextAction: (id: string, action: ContextMenuAction) => void;
  editingId?: string | null;
  editingTitle?: string;
  onEditingTitleChange?: (title: string) => void;
  onCommitRename?: (id: string, title: string) => void;
  onCancelRename?: () => void;
}

export const PinnedSection = React.memo(function PinnedSection({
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
}: PinnedSectionProps) {
  const { t } = useTranslation('sidebar');
  const [showAll, setShowAll] = useState(false);

  const toggleShowAll = useCallback(() => {
    setShowAll((prev) => !prev);
  }, []);

  if (conversations.length === 0) return null;

  const visible = showAll ? conversations : conversations.slice(0, DEFAULT_VISIBLE);
  const hasMore = conversations.length > DEFAULT_VISIBLE;

  return (
    <div style={{ borderBottom: '1px solid var(--c-border)' }}>
      {/* Section header */}
      <div
        className="flex items-center justify-between px-3 py-1.5"
      >
        <span
          className="text-xs font-medium uppercase tracking-wider select-none"
          style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
        >
          {/* DUMB-USER F6: Was "Starred" — but the rows show a Pin icon and
              the action everywhere else is "Pin/Unpin". Use one vocab. */}
          {t('item.pinned')}
        </span>

        {hasMore && (
          <button
            type="button"
            className="text-xs transition-colors focus-visible:outline-none"
            style={{ color: 'var(--c-accent)', fontSize: '0.625rem' }}
            onClick={toggleShowAll}
            onMouseEnter={(e) => {
              e.currentTarget.style.textDecoration = 'underline';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.textDecoration = 'none';
            }}
          >
            {showAll
              ? t('pinned.showLess')
              : t('pinned.showAll', { count: conversations.length })}
          </button>
        )}
      </div>

      {/* Pinned items */}
      {visible.map((conv, index) => (
        <ConversationItem
          key={conv.id}
          conversation={conv}
          isActive={conv.id === activeConversationId}
          isFocused={focusedIndex === focusOffset + index}
          isPendingDelete={isPendingDelete(conv.id)}
          compact
          onSelect={onSelect}
          onContextAction={onContextAction}
          editingId={editingId}
          editingTitle={editingTitle}
          onEditingTitleChange={onEditingTitleChange}
          onCommitRename={onCommitRename}
          onCancelRename={onCancelRename}
        />
      ))}
    </div>
  );
});
