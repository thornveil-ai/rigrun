// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  forwardRef,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Message } from '@rigrun/chat-engine';
import { conversationVisiblePath } from '@/features/chat/visible-path';
import { useConversationStore } from '@/stores/conversationStore';
import { groupMessages, flattenGroups } from './message-grouping';
import type { MessageGroupItem } from './message-grouping';
import { MessageGroupRow } from './message-group';
import { DateSeparator } from './date-separator';
import { BuildRunCard } from './build-run-card';
import { ErrorBoundary, MessageErrorFallback } from '@/components/error-boundary';
import {
  extractAttr,
  findLineAnchored,
  stripArtifactMarkers,
  stripArtifactMarkupForSpeech,
} from '@/lib/artifact-markers';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// MessageList
//
// Virtualized message list using @tanstack/react-virtual with
// measureElement for variable-height rows. Handles stick-to-bottom
// behavior during streaming, auto-scroll on new messages, and exposes
// a ref for programmatic scroll control.
// ---------------------------------------------------------------------------

export interface MessageListHandle {
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  scrollToMessage: (messageId: string) => void;
}

interface MessageListProps {
  messages: Message[];
  /** ID of the message currently being streamed. */
  streamingMessageId?: string | null;
  /** Current user's display name. */
  username?: string;
  onRetry?: (messageId: string) => void;
  /** Called when the user scrolls away from the bottom. */
  onScrollAwayFromBottom?: (isAway: boolean) => void;
}

/** Default estimated size for a message row in pixels. */
const ESTIMATED_ROW_HEIGHT = 120;
/** Pixels from the bottom within which we consider the list "stuck". */
const BOTTOM_THRESHOLD = 80;
/** react-virtual overscan. Tuned for smooth scroll on dense code blocks. */
const OVERSCAN = 6;
/**
 * Fraction of rendered rows from the top that triggers lazy loading of
 * older messages. Matches the spec (load when user scrolls into the top
 * 20% of rendered rows).
 */
const TOP_TRIGGER_FRACTION = 0.2;

// ---------------------------------------------------------------------------
// Flat row type — either a date separator or a message item
// ---------------------------------------------------------------------------

type FlatRow =
  | { type: 'date-separator'; timestamp: string | number; key: string }
  | { type: 'message'; item: MessageGroupItem; key: string };

function extractArtifactTitleFromRaw(raw: string, targetId: string): string {
  let cursor = 0;
  for (;;) {
    const open = findLineAnchored(raw, '<artifact', cursor);
    if (open < 0) break;
    const gt = raw.indexOf('>', open);
    if (gt < 0) break;
    const tag = raw.slice(open, gt + 1);
    if (extractAttr(tag, 'id') === targetId) {
      return extractAttr(tag, 'title') || targetId;
    }
    cursor = gt + 1;
  }
  return targetId;
}

export const MessageList = React.memo(
  forwardRef<MessageListHandle, MessageListProps>(function MessageList(
    {
      messages,
      streamingMessageId,
      username,
      onRetry,
      onScrollAwayFromBottom,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const activeConversationId = useConversationStore((s) => s.activeConversationId);
    const activeConversation = useConversationStore((s) => s.activeConversation);
    const hasMoreMessages = useConversationStore((s) => s.hasMoreMessages);
    const loadingMoreMessages = useConversationStore((s) => s.loadingMoreMessages);
    const loadOlderMessages = useConversationStore((s) => s.loadOlderMessages);
    const containerRef = useRef<HTMLDivElement>(null);
    const isStuckToBottom = useRef(true);
    const prevMessageCount = useRef(messages.length);

    // A11y: the transcript itself must NOT be aria-live — it is a virtualized
    // list, so rows mounting/unmounting on scroll (and token-by-token streamed
    // text) would flood a screen reader. Instead a single dedicated offscreen
    // announcer emits a terse "responding" at stream start and the final
    // assistant reply once, on stream end.
    const [announcement, setAnnouncement] = useState('');
    const prevStreamingId = useRef<string | null | undefined>(streamingMessageId);
    useEffect(() => {
      const was = prevStreamingId.current;
      if (!was && streamingMessageId) {
        setAnnouncement('Assistant is responding…');
      } else if (was && !streamingMessageId) {
        const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
        const raw =
          lastAssistant && lastAssistant.content.type === 'text'
            ? (lastAssistant.content.text ?? '')
            : '';
        const metaObj =
          lastAssistant?.metadata && typeof lastAssistant.metadata === 'object'
            ? (lastAssistant.metadata as { artifacts?: Array<{ id?: string; title?: string }> })
            : null;
        const metaArtifacts = Array.isArray(metaObj?.artifacts) ? metaObj.artifacts : null;
        const acceptedIds = metaArtifacts
          ? metaArtifacts.map((a) => a.id).filter((id): id is string => typeof id === 'string')
          : null;
        const stripped = stripArtifactMarkers(raw, { acceptedIds });
        const parts: string[] = [];
        for (const id of stripped.removedIds) {
          const title =
            metaArtifacts?.find((a) => a.id === id)?.title ||
            extractArtifactTitleFromRaw(raw, id);
          parts.push(t('chat:announce.artifactCreated', { title }));
        }
        const prose = stripArtifactMarkupForSpeech(stripped.text);
        if (prose) {
          parts.push(`Assistant replied: ${prose}`);
        }
        setAnnouncement(parts.length > 0 ? parts.join(' ') : 'Assistant finished responding.');
      }
      prevStreamingId.current = streamingMessageId;
    }, [streamingMessageId, messages, t]);
    // Scroll-anchor compensation: when older messages are prepended, the total
    // content height grows by N * row height and the viewport visually "jumps".
    // We record the pre-load scroll offset + total height and restore the
    // visual position after the next layout.
    const pendingScrollAnchor = useRef<{
      scrollTop: number;
      totalHeight: number;
    } | null>(null);

    // -----------------------------------------------------------------------
    // Grouping & date separators
    // -----------------------------------------------------------------------

    // BUG-023 / BUG-024 / BUG-025, now shared: resolve the branch on screen
    // first, then drop system and tool messages. BranchNavigator reads ALL
    // messages from the store directly, so this filtering doesn't break sibling
    // counting -- that is the whole reason the list can hide a branch without
    // anything having to delete it.
    //
    // FINISH.md P3-58: this walk used to live only here, while the LLM prompt
    // was assembled from the FLAT store array. That was survivable only while
    // `editMessageAsBranch` deleted every sibling on sight, which made the two
    // lists identical. Editing now leaves a real sibling behind, so the prompt
    // has to resolve the same path the transcript does, and both call
    // `conversationVisiblePath` to do it.
    const rootId = activeConversation?.root_id;
    const visibleMessages = conversationVisiblePath(messages, rootId).filter(
      (m) => m.role !== 'system' && m.role !== 'tool',
    );
    const groups = groupMessages(visibleMessages);
    const items = flattenGroups(groups);

    // Build a flat list of rows: date separators interleaved with messages
    const flatRows = useMemo(() => {
      const rows: FlatRow[] = [];
      let lastDate = '';

      for (let i = 0; i < items.length; i++) {
        const d = new Date(items[i].message.created_at).toDateString();
        if (d !== lastDate) {
          rows.push({
            type: 'date-separator',
            timestamp: items[i].message.created_at,
            key: `date-sep-${d}`,
          });
          lastDate = d;
        }
        rows.push({
          type: 'message',
          item: items[i],
          key: items[i].message.id,
        });
      }

      return rows;
    }, [items]);

    // -----------------------------------------------------------------------
    // Virtualizer
    // -----------------------------------------------------------------------

    const virtualizer = useVirtualizer({
      count: flatRows.length,
      getScrollElement: () => containerRef.current,
      estimateSize: () => ESTIMATED_ROW_HEIGHT,
      overscan: OVERSCAN,
      // Use measureElement for accurate variable-height rows
      measureElement:
        typeof window !== 'undefined'
          ? (element) => element.getBoundingClientRect().height
          : undefined,
    });

    // -----------------------------------------------------------------------
    // FINISH.md P3-60 — a conversation opens at its newest message.
    //
    // Measured on the running app against a 50-message conversation, 3 of 3
    // runs: `scrollTop 0, scrollHeight 7146, clientHeight 795`. Every return to
    // a conversation started 6,351px above the latest turn.
    //
    // The auto-scroll effect below was not what was wrong. It is guarded by
    // `messages.length > prevMessageCount.current`, and `prevMessageCount` is a
    // ref INITIALISED TO `messages.length` — so when this list mounts with its
    // transcript already loaded, which is exactly what opening an existing
    // conversation does, that comparison is `50 > 50` and no scroll was ever
    // attempted. Nothing failed at the moment of scrolling; the mount was never
    // treated as an arrival. That is also why the defect survived this long:
    // the case people exercise is a message arriving AFTER mount, and that case
    // has always worked.
    //
    // Keyed on the CONVERSATION, not on a first-mount flag: switching chats
    // keeps this component mounted, and a second conversation deserves the same
    // landing as the first. A conversation that is still empty has no last row
    // to go to, so the ref is left unset and the next render with rows takes it.
    //
    // Both moves, deliberately. `scrollToIndex` tells the virtualizer which row
    // to render; assigning `scrollTop` puts the element at the true bottom even
    // when estimated row heights have not settled, which is the ordinary state
    // on the frame after mount.
    // -----------------------------------------------------------------------
    const initialScrollForRef = useRef<string | null | undefined>(undefined);
    useLayoutEffect(() => {
      if (flatRows.length === 0) return;
      if (initialScrollForRef.current === activeConversationId) return;
      initialScrollForRef.current = activeConversationId;

      isStuckToBottom.current = true;
      prevMessageCount.current = messages.length;

      const jump = () => {
        virtualizer.scrollToIndex(flatRows.length - 1, { align: 'end' });
        const el = containerRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      };
      jump();
      // Again after the virtualizer has measured: the first pass runs against
      // estimated heights, so on a long transcript it lands short.
      requestAnimationFrame(jump);
    }, [activeConversationId, flatRows.length, messages.length, virtualizer]);

    // -----------------------------------------------------------------------
    // Lazy-load older messages when user scrolls near the top.
    // Trigger fires on every scroll, but the store's loadingMoreMessages
    // guard and the convId freshness check make re-entry safe.
    // -----------------------------------------------------------------------

    const maybeLoadOlder = useCallback(() => {
      if (!hasMoreMessages || loadingMoreMessages) return;
      if (!activeConversationId) return;
      if (flatRows.length === 0) return;

      const virtualItems = virtualizer.getVirtualItems();
      if (virtualItems.length === 0) return;
      const firstVisibleIndex = virtualItems[0].index;
      const triggerIndex = Math.max(
        0,
        Math.ceil(flatRows.length * TOP_TRIGGER_FRACTION),
      );
      if (firstVisibleIndex > triggerIndex) return;

      // Find the oldest *message* row (skip the date-separator if it's first)
      // to use as the `before` anchor; fallback to flatRows[0].
      let anchorId: string | null = null;
      for (const row of flatRows) {
        if (row.type === 'message') {
          anchorId = row.item.message.id;
          break;
        }
      }
      if (!anchorId) return;

      // Capture the pre-load scroll anchor so we can compensate after prepend.
      const el = containerRef.current;
      if (el) {
        pendingScrollAnchor.current = {
          scrollTop: el.scrollTop,
          totalHeight: virtualizer.getTotalSize(),
        };
      }

      void loadOlderMessages(activeConversationId, anchorId).then((added) => {
        // If nothing was added, clear the anchor so we don't interfere with
        // the next auto-scroll-to-bottom pass.
        if (added === 0) {
          pendingScrollAnchor.current = null;
        }
      });
    }, [
      hasMoreMessages,
      loadingMoreMessages,
      activeConversationId,
      flatRows,
      virtualizer,
      loadOlderMessages,
    ]);

    const handleScroll = useCallback(() => {
      const el = containerRef.current;
      if (!el) return;

      const canScroll = el.scrollHeight > el.clientHeight + BOTTOM_THRESHOLD;
      const distanceFromBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight;
      const wasStuck = isStuckToBottom.current;
      isStuckToBottom.current = !canScroll || distanceFromBottom <= BOTTOM_THRESHOLD;

      if (wasStuck !== isStuckToBottom.current) {
        onScrollAwayFromBottom?.(!isStuckToBottom.current);
      }

      // Near-top lazy-load trigger. Skipping this when we're at the very
      // bottom avoids any chance of firing on initial mount auto-scroll.
      if (!isStuckToBottom.current) {
        maybeLoadOlder();
      }
    }, [onScrollAwayFromBottom, maybeLoadOlder]);

    // V1: Reset scroll-away state whenever the active conversation changes or
    // the rendered list fits within the viewport without overflowing.
    const prevConvForScrollRef = useRef(activeConversationId);
    useLayoutEffect(() => {
      const el = containerRef.current;
      if (prevConvForScrollRef.current !== activeConversationId) {
        prevConvForScrollRef.current = activeConversationId;
        isStuckToBottom.current = true;
        onScrollAwayFromBottom?.(false);
        return;
      }
      if (el && !isStuckToBottom.current) {
        const canScroll = el.scrollHeight > el.clientHeight + BOTTOM_THRESHOLD;
        if (!canScroll) {
          isStuckToBottom.current = true;
          onScrollAwayFromBottom?.(false);
        }
      }
    }, [activeConversationId, messages.length, flatRows.length, onScrollAwayFromBottom]);

    // Auto-scroll to bottom when new messages arrive (if already at bottom).
    // We only auto-scroll when the message count *increased due to a new
    // message at the tail*, not when older messages were prepended via
    // lazy-load. The pendingScrollAnchor sentinel distinguishes the two.
    useLayoutEffect(() => {
      const el = containerRef.current;

      // Scroll-anchor restoration for prepended older messages. When the
      // total content height grew but the user was reading history, keep
      // their viewport visually anchored on the same message.
      if (pendingScrollAnchor.current && el) {
        const { scrollTop: oldScrollTop, totalHeight: oldTotal } =
          pendingScrollAnchor.current;
        const newTotal = virtualizer.getTotalSize();
        const delta = newTotal - oldTotal;
        if (delta > 0) {
          // Clamp to avoid negative scrollTop on edge cases (e.g. load
          // triggered while list was already at very top).
          el.scrollTop = Math.max(0, oldScrollTop + delta);
        }
        pendingScrollAnchor.current = null;
        prevMessageCount.current = messages.length;
        return;
      }

      if (messages.length > prevMessageCount.current && isStuckToBottom.current) {
        // Use requestAnimationFrame to let the virtualizer measure first
        requestAnimationFrame(() => {
          virtualizer.scrollToIndex(flatRows.length - 1, { align: 'end' });
        });
      }
      prevMessageCount.current = messages.length;
    }, [messages.length, flatRows.length, virtualizer]);

    // Auto-scroll during streaming — poll to keep at bottom as content grows
    useEffect(() => {
      if (streamingMessageId && isStuckToBottom.current) {
        const interval = setInterval(() => {
          if (isStuckToBottom.current && flatRows.length > 0) {
            const el = containerRef.current;
            if (el) {
              el.scrollTop = el.scrollHeight;
            }
          }
        }, 300);
        return () => clearInterval(interval);
      }
    }, [streamingMessageId, flatRows.length]);

    // -----------------------------------------------------------------------
    // Imperative handle
    // -----------------------------------------------------------------------

    useImperativeHandle(ref, () => ({
      scrollToBottom(behavior: ScrollBehavior = 'smooth') {
        const el = containerRef.current;
        if (el) {
          el.scrollTo({ top: el.scrollHeight, behavior });
        }
        isStuckToBottom.current = true;
      },
      scrollToMessage(messageId: string) {
        const rowIndex = flatRows.findIndex(
          (r) => r.type === 'message' && r.item.message.id === messageId,
        );
        if (rowIndex >= 0) {
          virtualizer.scrollToIndex(rowIndex, { align: 'center' });
        }
      },
    }));

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------

    return (
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto overscroll-contain"
        onScroll={handleScroll}
        role="log"
        aria-label="Message history"
      >
        {/* Dedicated offscreen announcer — the ONLY live region for the chat
            turn, so streamed tokens and virtualized rows are never announced. */}
        <div
          aria-live="polite"
          aria-atomic="true"
          style={{
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0 0 0 0)',
            whiteSpace: 'nowrap',
            border: 0,
          }}
        >
          {announcement}
        </div>
        {loadingMoreMessages ? (
          <div
            className="mx-auto w-full max-w-[var(--chat-measure)] px-4 py-2 text-center text-xs text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            Loading older messages...
          </div>
        ) : null}
        <div
          className="mx-auto w-full max-w-[var(--chat-measure)] py-4"
          style={{
            height: virtualizer.getTotalSize(),
            position: 'relative',
          }}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = flatRows[virtualRow.index];

            if (row.type === 'date-separator') {
              return (
                <div
                  key={row.key}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  className="px-4"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <DateSeparator timestamp={row.timestamp} />
                </div>
              );
            }

            // type === 'message'
            const { item } = row;
            return (
              <div
                key={row.key}
                data-index={virtualRow.index}
                data-message-id={item.message.id}
                ref={virtualizer.measureElement}
                className="px-4"
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                <ErrorBoundary fallback={<MessageErrorFallback />}>
                  <MessageGroupRow
                    item={item}
                    conversationId={activeConversationId ?? undefined}
                    isStreaming={item.message.id === streamingMessageId}
                    username={username}
                    onRetry={onRetry}
                  />
                </ErrorBoundary>
              </div>
            );
          })}
        </div>

        {/* Builds live here, below the transcript.
            
            This component was imported at the top of this file and never
            rendered — so the build history list, the "show past builds"
            control and the restore-last-build logic were all written, all
            working, and all unreachable. A build started outside a chat could
            not be found again at all, and one started inside a chat vanished
            the moment the page reloaded.
            
            Fifth instance of this same defect in one day: a finished feature
            with nothing calling it. */}
        <BuildRunCard />

      </div>
    );
  }),
);
