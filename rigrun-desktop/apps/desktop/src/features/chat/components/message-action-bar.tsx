// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useMessageActions } from './use-message-actions';
import { useFeedbackStore } from '@/stores/feedbackStore';
import { useConversationStore } from '@/stores/conversationStore';
import { formatRelativeTime } from './format-timestamp';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// MessageActionBar
//
// Always-visible inline action bar below each message. Mirrors Claude.ai:
//
//   User messages:      [timestamp]          [Retry] [Edit] [Copy]
//   Assistant messages:  [Copy] [👍] [👎] [Regenerate]
//
// No separators. No delete button.
// ---------------------------------------------------------------------------

type MessageRole = 'user' | 'assistant' | 'system';

interface MessageActionBarProps {
  /** The ID of the message this bar controls. */
  messageId: string;
  /** The text content of the message (for copy). */
  content: string;
  /** The role of the message sender. */
  role: MessageRole;
  /** ISO-8601 timestamp of message creation. */
  createdAt: string;
  /** Toast notification callback. */
  onToast?: (message: string) => void;
  /** Callback to enter inline edit mode (user messages only). */
  onEditStart?: () => void;
  /**
   * Controls rendered at the head of the action group, before Copy.
   *
   * Owner, 2026-09-23. The confidence check used to be a pill on its own
   * line, a different shape and weight from the four controls under every
   * answer. It is the same kind of thing they are -- something you press
   * about this message -- so it belongs in the same toolbar. Passed in
   * rather than imported here so this bar keeps knowing nothing about the
   * confidence feature.
   */
  extraActions?: React.ReactNode;
  /** Callback for regeneration via streaming (replaces store-based regenerate). */
  onRegenerate?: () => void;
  /** When true (e.g. an answer stopped before any text), render only Regenerate. */
  regenerateOnly?: boolean;
}

export const MessageActionBar = React.memo(function MessageActionBar({
  messageId,
  content,
  role,
  createdAt,
  onToast,
  onEditStart,
  onRegenerate,
  extraActions,
  regenerateOnly,
}: MessageActionBarProps) {
  const { t } = useTranslation('chat');
  const {
    copy,
    regenerate,
    isCopied,
    copyFailed,
  } = useMessageActions({ messageId, content, onToast });

  // FINISH.md P3-32. The copy button reported success and nothing else. A
  // rejected clipboard write left this label reading "Copy", which is the same
  // thing it reads when nothing has been clicked -- so the user pasted the
  // PREVIOUS clipboard contents believing they were pasting this message.
  // `ariaLive` below was already set, so the correction is announced too.
  // The same P3-32 guard as formatRelativeTime, for the hover tooltip and the
  // machine-readable attribute: `new Date(bad).toLocaleString()` renders the
  // literal "Invalid Date", and a <time dateTime> the browser cannot parse is
  // worse than no attribute at all.
  const parsedCreatedAt = createdAt ? new Date(createdAt) : null;
  const hasValidCreatedAt =
    parsedCreatedAt !== null && !Number.isNaN(parsedCreatedAt.getTime());
  const absoluteTime = hasValidCreatedAt
    ? parsedCreatedAt.toLocaleString()
    : undefined;
  const dateTimeAttr = hasValidCreatedAt ? createdAt : undefined;

  const copyLabel = copyFailed
    ? t('actions.copyFailed')
    : isCopied
      ? 'Copied!'
      : 'Copy';

  // 10.7. A CHANGED LABEL IS NOT AN ANNOUNCEMENT.
  //
  // Pressing Copy relabels the control Copy -> "Copied!", which is the right
  // feedback for anyone who can see it and no feedback at all for anyone who
  // cannot: an accessible NAME changing on an element that already has focus
  // is not reliably read out. Measured in the packaged build -- the label
  // changed and no live region existed anywhere on the surface.
  //
  // The region is rendered always and empty at rest, because a live region
  // that appears at the same moment as its text is frequently missed.
  const copyAnnouncement = copyFailed
    ? t('actions.copyFailed')
    : isCopied
      ? 'Copied to clipboard'
      : '';

  // Prefer streaming regeneration over the store-based fallback
  const handleRegenerate = onRegenerate ?? regenerate;

  const feedbackRating = useFeedbackStore((s) => s.getRating(messageId));
  const submitFeedback = useFeedbackStore((s) => s.submitFeedback);
  const conversationId = useConversationStore((s) => s.activeConversationId);

  // Auto-updating relative timestamp (user messages only)
  const [relativeTime, setRelativeTime] = useState(() =>
    formatRelativeTime(createdAt),
  );

  useEffect(() => {
    setRelativeTime(formatRelativeTime(createdAt));
    const interval = setInterval(() => {
      setRelativeTime(formatRelativeTime(createdAt));
    }, 30_000);
    return () => clearInterval(interval);
  }, [createdAt]);

  const handleThumbsUp = useCallback(() => {
    if (conversationId) submitFeedback(conversationId, messageId, 'positive');
  }, [submitFeedback, conversationId, messageId]);

  const handleThumbsDown = useCallback(() => {
    if (conversationId) submitFeedback(conversationId, messageId, 'negative');
  }, [submitFeedback, conversationId, messageId]);

  const isUser = role === 'user';
  const isAssistant = role === 'assistant';

  // -- User messages: [timestamp (left)]  [Retry] [Edit] [Copy] (right) ----
  if (isUser) {
    return (
      <div
        className="mt-1.5 flex items-center justify-between gap-2"
        role="toolbar"
        aria-label="Message actions"
        aria-orientation="horizontal"
      >
        {/* 10.7. Spoken, not just shown. Pressing Copy relabels the control
            Copy -> "Copied!", which is right for anyone who can see it and
            nothing at all for anyone who cannot: a changed accessible NAME on
            an element that already has focus is not reliably announced.

            Rendered always and empty at rest, because a live region that
            appears at the same moment as its text is frequently missed. Both
            toolbars carry one -- the user-message branch and the assistant
            branch each have their own Copy. */}
        <span className="sr-only" role="status" aria-live="polite">
          {copyAnnouncement}
        </span>
        {/* Timestamp (left) */}
        <time
          className="text-[11px] tabular-nums opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
          style={{ color: 'var(--c-text-secondary)' }}
          dateTime={dateTimeAttr}
          title={absoluteTime}
        >
          {relativeTime}
        </time>

        {/* Actions (right): Retry, Edit, Copy */}
        <div className="flex items-center gap-0.5">
          <ActionIconButton
            label="Retry"
            onClick={handleRegenerate}
            icon={ICONS.regenerate}
          />

          {onEditStart && (
            <ActionIconButton
              label="Edit"
              onClick={onEditStart}
              icon={ICONS.edit}
            />
          )}

          <ActionIconButton
            label={copyLabel}
            onClick={copy}
            icon={isCopied ? ICONS.check : ICONS.copy}
            ariaLive
          />
        </div>
      </div>
    );
  }

  // -- Assistant messages: [timestamp (left)]  [Copy] [👍] [👎] [Regenerate] (right) ----
  if (isAssistant) {
    return (
      <div
        className="mt-1.5 flex items-center justify-between gap-2"
        role="toolbar"
        aria-label="Message actions"
        aria-orientation="horizontal"
      >
        {/* 10.7. Spoken, not just shown. Pressing Copy relabels the control
            Copy -> "Copied!", which is right for anyone who can see it and
            nothing at all for anyone who cannot: a changed accessible NAME on
            an element that already has focus is not reliably announced.

            Rendered always and empty at rest, because a live region that
            appears at the same moment as its text is frequently missed. Both
            toolbars carry one -- the user-message branch and the assistant
            branch each have their own Copy. */}
        <span className="sr-only" role="status" aria-live="polite">
          {copyAnnouncement}
        </span>
        {/* Actions FIRST, flush with the left edge of the answer above.
            Owner, 2026-09-23: `opacity-0` hides the timestamp but keeps its
            box, so while it led this row the icons sat indented under text
            that started at zero. Swapping the children puts the controls
            where they belong and leaves the hidden time at the far end. */}
        <div className="flex items-center gap-0.5">
        {!regenerateOnly && (
          <>
            {extraActions}

            <ActionIconButton
              label={copyLabel}
              onClick={copy}
              icon={isCopied ? ICONS.check : ICONS.copy}
              ariaLive
            />

            <ActionIconButton
              label="Good response"
              onClick={handleThumbsUp}
              icon={ICONS.thumbsUp}
              variant={feedbackRating === 'positive' ? 'active' : 'default'}
              pressed={feedbackRating === 'positive'}
            />

            <ActionIconButton
              label="Bad response"
              onClick={handleThumbsDown}
              icon={ICONS.thumbsDown}
              variant={feedbackRating === 'negative' ? 'active' : 'default'}
              pressed={feedbackRating === 'negative'}
            />
          </>
        )}

        <ActionIconButton
          label="Regenerate"
          onClick={handleRegenerate}
          icon={ICONS.regenerate}
        />
        </div>

        {/* Timestamp, now the trailing child. Still in the DOM for a
            screen reader; painted only when the message is hovered. */}
        <time
          className="text-[11px] tabular-nums opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
          style={{ color: 'var(--c-text-secondary)' }}
          dateTime={dateTimeAttr}
          title={absoluteTime}
        >
          {relativeTime}
        </time>
      </div>
    );
  }

  // System messages: no action bar
  return null;
});

// ---------------------------------------------------------------------------
// ActionIconButton (internal)
// ---------------------------------------------------------------------------

interface ActionIconButtonProps {
  label: string;
  onClick: () => void;
  icon: React.ReactNode;
  variant?: 'default' | 'danger' | 'active';
  /** When true, adds aria-live="polite" for dynamic label announcements. */
  ariaLive?: boolean;
  /**
   * For toggle buttons (e.g. thumbs up/down): the pressed state. When defined,
   * exposes aria-pressed so the selection is not signaled by color alone.
   */
  pressed?: boolean;
}

const VARIANT_COLORS = {
  default: { base: 'var(--c-text-secondary)', hover: 'var(--c-text-primary)' },
  danger: { base: 'var(--c-danger)', hover: 'var(--c-danger-hover)' },
  active: { base: 'var(--c-accent)', hover: 'var(--c-accent-hover)' },
} as const;

const ActionIconButton = React.memo(function ActionIconButton({
  label,
  onClick,
  icon,
  variant = 'default',
  ariaLive = false,
  pressed,
}: ActionIconButtonProps) {
  const colors = VARIANT_COLORS[variant];

  const handleMouseEnter = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
      e.currentTarget.style.color = colors.hover;
    },
    [colors],
  );

  const handleMouseLeave = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.style.backgroundColor = 'transparent';
      e.currentTarget.style.color = colors.base;
    },
    [colors],
  );

  return (
    <button
      type="button"
      onClick={onClick}
      className="btn-press flex h-6 w-6 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-0"
      style={{
        color: colors.base,
      }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      aria-label={label}
      aria-live={ariaLive ? 'polite' : undefined}
      aria-pressed={pressed}
      title={label}
    >
      <svg
        className="h-3 w-3"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {icon}
      </svg>
    </button>
  );
});

// ---------------------------------------------------------------------------
// Icon paths
// ---------------------------------------------------------------------------

const ICONS = {
  copy: (
    <path d="M8 4v12a2 2 0 002 2h8a2 2 0 002-2V7.242a2 2 0 00-.602-1.43l-2.21-2.242A2 2 0 0015.79 3H10a2 2 0 00-2 1zM16 18v2a2 2 0 01-2 2H6a2 2 0 01-2-2V9a2 2 0 012-2h2" />
  ),
  edit: (
    <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
  ),
  regenerate: (
    <path d="M1 4v6h6M23 20v-6h-6M20.49 9A9 9 0 005.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 013.51 15" />
  ),
  thumbsUp: (
    <path d="M14 9V5a3 3 0 00-3-3l-4 9v11h11.28a2 2 0 002-1.7l1.38-9a2 2 0 00-2-2.3H14zM7 22H4a2 2 0 01-2-2v-7a2 2 0 012-2h3" />
  ),
  thumbsDown: (
    <path d="M10 15v4a3 3 0 003 3l4-9V2H5.72a2 2 0 00-2 1.7l-1.38 9a2 2 0 002 2.3H10zM17 2h2.67A2.31 2.31 0 0122 4v7a2.31 2.31 0 01-2.33 2H17" />
  ),
  check: <path d="M20 6L9 17l-5-5" />,
} as const;
