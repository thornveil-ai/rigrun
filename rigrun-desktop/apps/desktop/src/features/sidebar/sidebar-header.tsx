// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo } from 'react';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useTranslation } from '@/lib/use-translation';
import { startNewConversation } from '@/lib/new-conversation';
import { isAppleKeyboard } from '@/lib/modifier-key';
// Settings open through the shared sidebar store, which renders the ONE full
// SettingsDialog in sidebar.tsx. (Previously the collapsed gear opened a
// stripped-down 'coming soon' duplicate from features/settings/.)

/**
 * Returns 'Ctrl' on Windows/Linux, 'Cmd' on macOS.
 *
 * P3-1897: the DETECTION moved to `@/lib/modifier-key`. This asked the
 * question through the deprecated `navigator.platform` with a regex that
 * disagreed with the other two call sites about an iPod.
 */
function getModKey(): string {
  return isAppleKeyboard() ? 'Cmd' : 'Ctrl';
}

// ---------------------------------------------------------------------------
// SidebarHeader
//
// Top section of the sidebar with the "Conversations" title, a new-chat
// button (teal accent), a collapse toggle (chevron), and a search icon
// that opens the command palette via Cmd+K.
// ---------------------------------------------------------------------------

interface SidebarHeaderProps {
  onOpenCommandPalette: () => void;
  onToggleSelect?: () => void;
  isSelecting?: boolean;
  onOpenTemplatePicker?: () => void;
}

export const SidebarHeader = React.memo(function SidebarHeader({
  onOpenCommandPalette,
  onToggleSelect,
  isSelecting,
  onOpenTemplatePicker,
}: SidebarHeaderProps) {
  const isCollapsed = useSidebarStore((s) => s.isCollapsed);
  const toggleCollapsed = useSidebarStore((s) => s.toggleCollapsed);
  const mod = useMemo(() => getModKey(), []);
  const { t } = useTranslation('sidebar');

  // P3-147 fixed the classification default HERE and nowhere else, which is
  // how Ctrl+N kept creating UNCLASSIFIED conversations against a CUI
  // default. P3-109 needed a third entry point (File > New Chat and the
  // tray), so all three now share `startNewConversation`.
  const handleNewChat = useCallback(async () => {
    await startNewConversation();
  }, []);

  if (isCollapsed) {
    return (
      <div
        className="flex flex-col items-center gap-2 py-3 px-1"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        {/* New chat button (collapsed) */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-2 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
          style={{ color: 'var(--c-accent)' }}
          onClick={handleNewChat}
          aria-label={t('newConversation')}
          title={t('newConversation')}
        >
          <svg
            className="h-5 w-5"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 4v16m8-8H4"
            />
          </svg>
        </button>

        {/* Expand toggle */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-2 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={toggleCollapsed}
          aria-label={t('expandSidebar')}
          title={`${t('expandSidebar')} (${mod}+B)`}
        >
          <svg
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 5l7 7-7 7"
            />
          </svg>
        </button>
      </div>
    );
  }

  return (
    <div
      className="flex items-center justify-between px-4 py-3"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      <h2
        className="text-sm font-semibold select-none flex items-center gap-1.5"
        style={{ color: 'var(--c-text-primary)' }}
      >
        {/* Brand sparkle — same shape as the assistant avatar, sized down */}
        <svg
          className="h-3.5 w-3.5"
          style={{ color: 'var(--c-accent)' }}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3l1.912 5.813a2 2 0 001.275 1.275L21 12l-5.813 1.912a2 2 0 00-1.275 1.275L12 21l-1.912-5.813a2 2 0 00-1.275-1.275L3 12l5.813-1.912a2 2 0 001.275-1.275L12 3z" />
        </svg>
        {t('title')}
      </h2>

      <div className="flex items-center gap-1">
        {/* Search / Command palette */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={onOpenCommandPalette}
          aria-label={`${t('searchConversations')} (${mod}+K)`}
          title={`${t('search')} (${mod}+K)`}
        >
          <svg
            className="h-4 w-4"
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
        </button>

        {/* Select toggle */}
        {onToggleSelect && (
          <button
            type="button"
            className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ color: isSelecting ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}
            onClick={onToggleSelect}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
              if (!isSelecting) e.currentTarget.style.color = 'var(--c-text-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'transparent';
              if (!isSelecting) e.currentTarget.style.color = 'var(--c-text-secondary)';
            }}
            aria-label={isSelecting ? t('exitSelectionMode') : t('selectConversations')}
            title={isSelecting ? t('exitSelection') : t('select')}
          >
            <svg
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
              />
            </svg>
          </button>
        )}

        {/* Templates */}
        {onOpenTemplatePicker && (
          <button
            type="button"
            className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onOpenTemplatePicker}
            aria-label={t('startFromTemplate')}
            title={t('templates')}
          >
            <svg
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
              />
            </svg>
          </button>
        )}

        {/* New chat */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
          style={{ color: 'var(--c-accent)' }}
          onClick={handleNewChat}
          aria-label={`${t('newConversation')} (${mod}+N)`}
          title={`${t('newConversation')} (${mod}+N)`}
        >
          <svg
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 4v16m8-8H4"
            />
          </svg>
        </button>

        {/* DUMB-USER D8: Settings gear removed here. There was a second
            entry point in the user-footer (claude.ai convention) — keeping
            both was duplicative. Footer Settings is now the single entry. */}

        {/* Collapse toggle */}
        <button
          type="button"
          className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={toggleCollapsed}
          aria-label={`${t('collapseSidebar')} (${mod}+B)`}
          title={`${t('collapseSidebar')} (${mod}+B)`}
        >
          <svg
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 19l-7-7 7-7"
            />
          </svg>
        </button>
      </div>
    </div>
  );
});
