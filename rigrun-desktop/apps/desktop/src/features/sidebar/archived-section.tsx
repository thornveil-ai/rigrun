// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import type { ConversationMeta } from '@rigrun/chat-engine';
import { useConversationStore } from '@/stores/conversationStore';
import { ConversationItem } from './conversation-item';
import type { ContextMenuAction } from './conversation-context-menu';
import { useTranslation } from '@/lib/use-translation';

interface ArchivedSectionProps {
  activeConversationId: string | null;
  refreshKey: number;
  isPendingDelete: (id: string) => boolean;
  onSelect: (id: string) => void;
  onContextAction: (id: string, action: ContextMenuAction) => void;
  editingId?: string | null;
  editingTitle?: string;
  onEditingTitleChange?: (title: string) => void;
  onCommitRename?: (id: string, title: string) => void;
  onCancelRename?: () => void;
}

export const ArchivedSection = React.memo(function ArchivedSection({
  activeConversationId,
  refreshKey,
  isPendingDelete,
  onSelect,
  onContextAction,
  editingId,
  editingTitle,
  onEditingTitleChange,
  onCommitRename,
  onCancelRename,
}: ArchivedSectionProps) {
  const { t } = useTranslation('sidebar');
  const fetchArchivedConversations = useConversationStore((s) => s.fetchArchivedConversations);
  const [isOpen, setIsOpen] = useState(false);
  const [items, setItems] = useState<ConversationMeta[]>([]);

  const toggleOpen = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    fetchArchivedConversations()
      .then((rows) => {
        if (!cancelled) setItems(rows);
      })
      .catch(() => {
        if (!cancelled) setItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, refreshKey, fetchArchivedConversations]);

  return (
    <div style={{ borderTop: '1px solid var(--c-border)' }}>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={toggleOpen}
        className="flex w-full items-center justify-between px-3 py-1.5 text-xs font-medium uppercase tracking-wider transition-colors focus-visible:outline-none"
        style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
      >
        <span>{t('archive.section')}</span>
        <svg
          className={`h-3 w-3 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {isOpen && (
        <div className="max-h-48 overflow-y-auto">
          {items.length === 0 ? (
            <p className="px-3 py-2 text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('archive.empty')}
            </p>
          ) : (
            items.map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                isFocused={false}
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
            ))
          )}
        </div>
      )}
    </div>
  );
});
