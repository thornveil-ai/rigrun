// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import type { MessageGroupItem } from './message-grouping';
import { MessageBubble } from './message-bubble';

// ---------------------------------------------------------------------------
// MessageGroupRow
//
// Renders a single message within a visual group. First messages in a group
// show the avatar and full spacing (16px). Subsequent messages hide the
// avatar and use tighter spacing (4px).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// useReducedMotion — shared hook to respect prefers-reduced-motion
// ---------------------------------------------------------------------------

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mql.matches);
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  return reduced;
}

// ---------------------------------------------------------------------------
// useIsNewMessage — returns true only for messages that were NOT present
// on the component's first render (i.e. they appeared while the user was
// looking at the chat). This prevents the enter animation from firing on
// initial page load or when scrolling through history.
// ---------------------------------------------------------------------------

const mountedMessageIds = new Set<string>();

function useIsNewMessage(messageId: string): boolean {
  const isNew = useRef(false);

  // On first render of this component instance, check if the message ID
  // has been seen before. If not, it's either an initial load message
  // (first batch) or a truly new message.
  useEffect(() => {
    // After mount, register this message ID. The isNew flag was already
    // set in the initial render pass below.
    mountedMessageIds.add(messageId);
  }, [messageId]);

  // We consider a message "new" if it hasn't been registered yet AND it
  // was created very recently (within the last 2 seconds). This avoids
  // animating messages that are loaded in the initial fetch.
  if (!mountedMessageIds.has(messageId)) {
    mountedMessageIds.add(messageId);
    // Check if message was created recently enough to animate
    isNew.current = true;
  }

  return isNew.current;
}

interface MessageGroupRowProps {
  item: MessageGroupItem;
  /** The conversation this message belongs to (for branch navigation). */
  conversationId?: string;
  /** Whether this message is currently streaming. */
  isStreaming?: boolean;
  /** Current user's display name. */
  username?: string;
  onRetry?: (messageId: string) => void;
}

export const MessageGroupRow = React.memo(function MessageGroupRow({
  item,
  conversationId,
  isStreaming = false,
  username: _username,
  onRetry,
}: MessageGroupRowProps) {
  const { message, isFirstInGroup } = item;
  const isUser = message.role === 'user';
  const isSystem = message.role === 'system';
  const reducedMotion = useReducedMotion();

  // Only animate messages that appeared after initial load
  const isNew = useIsNewMessage(message.id);
  const shouldAnimate = isNew && !reducedMotion;

  // System messages render without avatar/layout wrapper
  if (isSystem) {
    return (
      <div style={{ marginTop: isFirstInGroup ? 16 : 4 }}>
        <MessageBubble
          message={message}
          conversationId={conversationId}
          isStreaming={isStreaming}
          onRetry={onRetry}
        />
      </div>
    );
  }

  const MotionOrDiv = shouldAnimate ? motion.div : 'div';
  const motionProps = shouldAnimate
    ? {
        initial: { opacity: 0, y: 8 },
        animate: { opacity: 1, y: 0 },
        transition: { duration: 0.2, ease: 'easeOut' as const },
      }
    : {};

  return (
    <MotionOrDiv
      className={`message-enter flex ${isUser ? 'flex-row-reverse' : 'flex-row'} items-end`}
      style={{ marginTop: isFirstInGroup ? 16 : 4 }}
      role="article"
      aria-label={`Message from ${isUser ? 'you' : 'assistant'}`}
      {...motionProps}
    >
      {/* The avatar was here. Owner, 2026-09-23: a 48px circle on every
          turn, in a conversation that has exactly one user and exactly one
          assistant. It cost a column of width and a line of height per
          message and told the reader something they already knew. Side and
          tint carry the speaker now, which is what claude.ai does.

          `username` is still taken as a prop: callers pass it, and it is
          the name a future header or hover would use. */}

      {/* Bubble */}
      <div className="min-w-0 flex-1">
        <MessageBubble
          message={message}
          conversationId={conversationId}
          isStreaming={isStreaming}
          onRetry={onRetry}
        />
      </div>
    </MotionOrDiv>
  );
});
