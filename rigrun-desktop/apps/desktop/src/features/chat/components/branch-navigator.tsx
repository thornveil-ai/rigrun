// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, useState } from 'react';
import { getSiblings, getSiblingIndex } from '@rigrun/chat-engine';
import type { Message } from '@rigrun/chat-engine';
import { useConversationStore } from '@/stores/conversationStore';
import { useBranchStore } from '@/stores/branchStore';

// ---------------------------------------------------------------------------
// BranchNavigator
//
// Enhanced branch navigation component that wraps around message content.
// Provides "< 2/3 >" arrow navigation with animated content swaps using
// CSS transitions (slide left/right). Supports keyboard navigation with
// left/right arrow keys when focused.
//
// This component enhances the existing BranchIndicator with smoother
// transitions and integrated content display.
// ---------------------------------------------------------------------------

interface BranchNavigatorProps {
  /** The currently displayed message ID. */
  messageId: string;
  /** The conversation this branch belongs to. */
  conversationId: string;
  /** The content rendered inside the branch (the message bubble). */
  children: React.ReactNode;
}

type SlideDirection = 'left' | 'right' | null;

export const BranchNavigator = React.memo(function BranchNavigator({
  messageId,
  conversationId,
  children,
}: BranchNavigatorProps) {
  const messages = useConversationStore((s) => s.messages);
  const navigateBranch = useBranchStore((s) => s.navigateBranch);
  const isNavigating = useBranchStore((s) => s.isNavigating);
  const containerRef = useRef<HTMLDivElement>(null);

  const [slideDirection, setSlideDirection] = useState<SlideDirection>(null);
  const [isAnimating, setIsAnimating] = useState(false);

  const allSiblings = getSiblings(messages, messageId);
  const currentMessage = messages.find((m) => m.id === messageId);
  // Only count siblings with the same role as true branches (e.g. two user
  // edits or two assistant regenerations — not a user + assistant pair).
  const siblings = currentMessage
    ? allSiblings.filter((m) => m.role === currentMessage.role)
    : allSiblings;
  const currentIndex = siblings.findIndex((m) => m.id === messageId);
  const totalSiblings = siblings.length;

  const handleNavigate = useCallback(
    async (direction: -1 | 1) => {
      const targetIndex = currentIndex + direction;
      if (targetIndex < 0 || targetIndex >= totalSiblings) return;
      if (isNavigating || isAnimating) return;

      // Trigger slide-out animation
      setSlideDirection(direction === 1 ? 'left' : 'right');
      setIsAnimating(true);

      // Wait for CSS transition, then navigate
      setTimeout(async () => {
        await navigateBranch(conversationId, messageId, direction);
        // Slide-in will happen when children change via React re-render
        setSlideDirection(null);
        setIsAnimating(false);
      }, 200);
    },
    [
      conversationId,
      messageId,
      currentIndex,
      totalSiblings,
      navigateBranch,
      isNavigating,
      isAnimating,
    ],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handleNavigate(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleNavigate(1);
      }
    },
    [handleNavigate],
  );

  // Only render the navigator chrome when there are multiple siblings
  if (totalSiblings <= 1) {
    return <>{children}</>;
  }

  const isFirst = currentIndex === 0;
  const isLast = currentIndex === totalSiblings - 1;

  // Compute animation transform
  const slideTransform =
    slideDirection === 'left'
      ? 'translateX(-16px)'
      : slideDirection === 'right'
        ? 'translateX(16px)'
        : 'translateX(0)';

  return (
    <div ref={containerRef}>
      {/* Branch navigation controls */}
      <div
        className="mb-1 flex items-center gap-1.5 select-none"
        role="navigation"
        aria-label={`Branch ${currentIndex + 1} of ${totalSiblings}`}
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        <button
          type="button"
          className="flex h-6 w-6 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-0 disabled:opacity-30 disabled:cursor-not-allowed"
          style={{ color: 'var(--c-text-secondary)' }}
          disabled={isFirst || isNavigating || isAnimating}
          onClick={() => handleNavigate(-1)}
          onMouseEnter={(e) => {
            if (!isFirst) e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'transparent';
          }}
          aria-label="Previous branch"
        >
          <svg
            className="h-3.5 w-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>

        <span
          className="text-xs tabular-nums whitespace-nowrap"
          style={{ color: 'var(--c-text-secondary)' }}
          aria-live="polite"
        >
          {currentIndex + 1} / {totalSiblings}
        </span>

        <button
          type="button"
          className="flex h-6 w-6 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-0 disabled:opacity-30 disabled:cursor-not-allowed"
          style={{ color: 'var(--c-text-secondary)' }}
          disabled={isLast || isNavigating || isAnimating}
          onClick={() => handleNavigate(1)}
          onMouseEnter={(e) => {
            if (!isLast) e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'transparent';
          }}
          aria-label="Next branch"
        >
          <svg
            className="h-3.5 w-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
      </div>

      {/* Animated content area */}
      <div className="overflow-hidden">
        <div
          style={{
            transform: slideTransform,
            opacity: isAnimating ? 0 : 1,
            transition: 'transform 200ms ease-in-out, opacity 200ms ease-in-out',
          }}
        >
          {children}
        </div>
      </div>

    </div>
  );
});

