// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback } from 'react';

// ---------------------------------------------------------------------------
// ScrollToBottomFab
//
// Floating action button that appears when the user scrolls up from the
// bottom of the message list. Shows an unread count badge and smoothly
// scrolls to the latest message on click.
// ---------------------------------------------------------------------------

interface ScrollToBottomFabProps {
  /** Whether the button is visible. */
  visible: boolean;
  /** Number of unread messages while scrolled up. */
  unreadCount?: number;
  /** Callback to scroll to the bottom. */
  onClick: () => void;
}

export const ScrollToBottomFab = React.memo(function ScrollToBottomFab({
  visible,
  unreadCount = 0,
  onClick,
}: ScrollToBottomFabProps) {
  const handleClick = useCallback(() => {
    onClick();
  }, [onClick]);

  // BUG-005 FIX: When not visible, the old implementation used opacity: 0 but
  // the button/SVG remained in the DOM and could intercept pointer events over
  // the message input area. SVG <path> elements have their own pointer-events
  // model (fill/stroke based) which can bypass CSS pointer-events-none on
  // parent HTML elements. Fix: completely remove the element from the
  // hit-testing tree with visibility: hidden when not visible, and explicitly
  // set pointer-events: none on the SVG to prevent path-level interception.
  return (
    <div
      className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 transition-all duration-200"
      style={{
        opacity: visible ? 1 : 0,
        visibility: visible ? 'visible' : 'hidden',
      }}
    >
      <button
        type="button"
        onClick={handleClick}
        disabled={!visible}
        tabIndex={visible ? 0 : -1}
        className={`${visible ? 'pointer-events-auto' : 'pointer-events-none'} relative flex h-10 w-10 items-center justify-center rounded-full shadow-lg transition-transform duration-150 hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2`}
        style={{
          backgroundColor: 'var(--c-bg-hover)',
          borderColor: 'var(--c-border)',
          color: 'var(--c-text-primary)',
        }}
        aria-label={
          unreadCount > 0
            ? `Scroll to bottom (${unreadCount} new messages)`
            : 'Scroll to bottom'
        }
      >
        {/* Down arrow icon — pointer-events:none prevents SVG path hit-testing */}
        <svg
          className="h-5 w-5 pointer-events-none"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 5v14M5 12l7 7 7-7" />
        </svg>

        {/* Unread count badge */}
        {unreadCount > 0 && (
          <span
            className="absolute -right-1 -top-1 flex h-5 min-w-[20px] items-center justify-center rounded-full px-1 text-[10px] font-bold"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            aria-hidden="true"
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>
    </div>
  );
});
