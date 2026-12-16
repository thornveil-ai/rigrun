// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Message } from '@rigrun/chat-engine';
import { MessageList, type MessageListHandle } from './message-list';
import { RichInputContainer } from './rich-input-container';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { EmptyState } from './empty-state';
// TypingIndicator removed — no more bouncing dots
import { ScrollToBottomFab } from './scroll-to-bottom-fab';
import { MessageSkeleton } from './message-skeleton';
import { ConversationHeader } from './conversation-header';
import { StopResponseBanner } from './stop-response-banner';
import { NotifyWhenDoneButton } from './notify-when-done-button';
import { RollingMemoryDegradedBanner } from './rolling-memory-degraded-banner';
import { ComplianceFooter } from './compliance-footer';
import { KeyboardShortcutsOverlay } from './keyboard-shortcuts-overlay';
import { useChatKeyboardShortcuts } from './use-chat-keyboard-shortcuts';
import { BranchTree } from './BranchTree';
import { ExportDialog } from './ExportDialog';
import { ToolApprovalDialog } from './tool-approval-dialog';
import type { SendMetadata } from '../types';
import { useSendMessageContext } from '@/hooks/SendMessageContext';

// ---------------------------------------------------------------------------
// ChatLayout
//
// Composes the full chat view: message list, input bar, scroll FAB,
// empty state (conditional), and typing indicator. Full-height flex layout
// with responsive max-width (680px for message content, centered).
// ---------------------------------------------------------------------------

interface ChatLayoutProps {
  /** Messages for the active conversation. */
  messages: Message[];
  /** Whether messages are loading. */
  isLoading: boolean;
  /** Whether the assistant is streaming a response. */
  isStreaming: boolean;
  /** ID of the message currently being streamed. */
  streamingMessageId?: string | null;
  /** Current user's display name. */
  username?: string;

  /**
   * P3-186. `streamingTier`, `inputTokenCount`, `onSearch` and `onClear`
   * were declared here, destructured into the component, and passed by nobody
   * -- `src/app/page.tsx` is the only caller this component has ever had.
   * Three of them were never read either, so they were declarations and
   * nothing more; `onClear` WAS read, which made the Ctrl+L branch in
   * use-chat-keyboard-shortcuts.ts permanently unreachable. Same shape as
   * `onShareConversation` (P3-149) in this same file, which survived the wave
   * that fixed its twin because that fix was to the instance and not to the
   * class. scripts/wiring-gate.mjs RULE 4 is the class fix.
   *
   * The typing indicator that `streamingTier` labelled is gone (see the import
   * block above), and Ctrl+L is not advertised anywhere in
   * keyboard-shortcuts-overlay.tsx -- so there is no user-visible behaviour to
   * preserve and nothing to wire these to. They are deleted rather than
   * connected to an invented handler.
   */

  // Conversation header metadata
  conversationId?: string | null;
  conversationTitle?: string;
  conversationModel?: string;
  conversationClassification?: string | null;
  /**
   * P3-149/P3-121: `onExportConversation` used to be declared here beside
   * this and was never passed OR read -- the header opens the export dialog
   * through this component's own `handleExportConversation`. It is gone.
   * `onShareConversation` had the same shape of defect and the opposite fix:
   * it IS read, and `src/app/page.tsx` now passes it.
   */
  onShareConversation?: () => void;

  // Actions
  onSend: (text: string, fileIds?: string[], metadata?: SendMetadata) => void;
  onStop?: () => void;
  onRetry?: (messageId: string) => void;

  // Keyboard shortcut targets
  onNewChat?: () => void;

  /** Mobile back button — returns to sidebar view. */
  onBack?: () => void;
}

export const ChatLayout = React.memo(function ChatLayout({
  messages,
  isLoading,
  isStreaming,
  streamingMessageId,
  username,
  conversationId,
  conversationTitle,
  conversationModel,
  conversationClassification,
  onShareConversation,
  onSend,
  onStop,
  onRetry,
  onNewChat,
  onBack,
}: ChatLayoutProps) {
  const listRef = useRef<MessageListHandle>(null);
  // V1: Scope scroll-away and unread badge state to conversationId so switching
  // to a different (or non-scrolling) chat immediately clears both without a
  // stale badge lingering over the composer or accumulating across chats.
  const [scrollState, setScrollState] = useState<{
    convId: string | null | undefined;
    isAway: boolean;
    unread: number;
  }>({ convId: conversationId, isAway: false, unread: 0 });
  const isScrolledAway = scrollState.convId === conversationId && scrollState.isAway;
  const unreadCount = scrollState.convId === conversationId ? scrollState.unread : 0;

  // -----------------------------------------------------------------------
  // Keyboard shortcuts
  // -----------------------------------------------------------------------

  // T13-2: Cmd/Ctrl+M opens model picker via custom event
  const handleOpenModelPicker = useCallback(() => {
    window.dispatchEvent(new CustomEvent('rigrun:open-model-picker'));
  }, []);

  // FINISH.md P3-30 (5). `onCancel: onStop` was passed unconditionally, so
  // Escape ran the full cancel path at any moment — and that path drains the
  // message queue into drafts and marks a research run cancelled while it
  // continues server-side. The stop handler is offered only while there is a
  // stream for it to stop; the hook treats an absent handler as "this key is
  // not mine" rather than swallowing it.
  useChatKeyboardShortcuts({
    onCancel: isStreaming ? onStop : undefined,
    onModelPicker: handleOpenModelPicker,
    enabled: true,
  });

  // -----------------------------------------------------------------------
  // Keyboard shortcuts overlay (Ctrl+?)
  // -----------------------------------------------------------------------

  const [showShortcuts, setShowShortcuts] = useState(false);

  // T13-3: Export dialog state
  const [showExportDialog, setShowExportDialog] = useState(false);
  const handleExportConversation = useCallback(() => {
    if (conversationId) setShowExportDialog(true);
  }, [conversationId]);

  // FINISH.md P3-109. File > Export Chat (Ctrl+Shift+E) sends
  // `deeplink:navigate { path: '/chat/export' }` from the main process and
  // had no listener anywhere in the renderer, so the menu item and its
  // accelerator both did nothing. `components/menu-navigation.tsx` turns
  // that IPC event into this window event, for the same reason the model
  // picker is reached that way from line 119: the dialog's open state is
  // local to this component, which is the only one that knows which
  // conversation is on screen.
  useEffect(() => {
    window.addEventListener('rigrun:export-conversation', handleExportConversation);
    return () =>
      window.removeEventListener('rigrun:export-conversation', handleExportConversation);
  }, [handleExportConversation]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // Ctrl+? (Ctrl+Shift+/) or Cmd+?
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === '?') {
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // -----------------------------------------------------------------------
  // Scroll tracking
  // -----------------------------------------------------------------------

  const handleScrollAwayFromBottom = useCallback(
    (isAway: boolean) => {
      setScrollState((prev) => ({
        convId: conversationId,
        isAway,
        unread: !isAway ? 0 : prev.convId === conversationId ? prev.unread : 0,
      }));
    },
    [conversationId],
  );

  const handleScrollToBottom = useCallback(() => {
    listRef.current?.scrollToBottom('smooth');
    setScrollState({ convId: conversationId, isAway: false, unread: 0 });
  }, [conversationId]);

  // -------------------------------------------------------------------------
  // FINISH.md P3-32 -- the unread badge had no writer.
  //
  // `unreadCount` was initialised to 0 and the only two assignments in the
  // file, both directly above, set it to 0. So ScrollToBottomFab's badge --
  // its count element, its 99+ cap, and the "(N new messages)" it puts in the
  // button's accessible name -- was unreachable for every user in every
  // session. Scrolling up during a long answer showed a bare arrow that said
  // nothing about whether anything had arrived.
  //
  // What was missing is the counter itself. `lastSeenCountRef` is the
  // high-water mark of what has been on screen at the bottom; while the view
  // is scrolled away, turns arriving past that mark are unread.
  //
  // The user's OWN messages are excluded. Sending scrolls the list to the
  // bottom, so counting a send as unread would show "1 new message" for a turn
  // the user just wrote and is already looking at.
  // -------------------------------------------------------------------------
  const lastSeenConvRef = useRef(conversationId);
  const lastSeenCountRef = useRef(messages.length);
  useEffect(() => {
    if (lastSeenConvRef.current !== conversationId) {
      lastSeenConvRef.current = conversationId;
      lastSeenCountRef.current = messages.length;
      return;
    }
    if (!isScrolledAway) {
      // The mark follows the bottom of the list. Zeroing the count is left to
      // the two scroll handlers above, which already do it -- and doing it
      // here as well would be a synchronous setState in an effect body, i.e.
      // a cascading render on every single streamed token.
      lastSeenCountRef.current = messages.length;
      return;
    }
    const previouslySeen = lastSeenCountRef.current;
    if (messages.length <= previouslySeen) {
      // A conversation switch or a deletion. The mark follows downward so the
      // next arrival is not counted against a length that no longer exists.
      lastSeenCountRef.current = messages.length;
      return;
    }
    const arrived = messages
      .slice(previouslySeen)
      .filter((m) => m.role !== 'user').length;
    lastSeenCountRef.current = messages.length;
    if (arrived > 0) {
      setScrollState((prev) => ({
        convId: conversationId,
        isAway: true,
        unread: (prev.convId === conversationId ? prev.unread : 0) + arrived,
      }));
    }
  }, [messages, isScrolledAway, conversationId]);

  // -----------------------------------------------------------------------
  // Suggestion chip click -> send message
  // -----------------------------------------------------------------------

  const handleSuggestionClick = useCallback(
    (text: string) => {
      onSend(text);
    },
    [onSend],
  );

  // -----------------------------------------------------------------------
  // Render
  // -----------------------------------------------------------------------

  const isEmpty = messages.length === 0 && !isLoading;

  return (
    <div
      className="relative flex h-full flex-col"
      style={{ backgroundColor: 'var(--c-bg-primary)' }}
    >
      {/* Conversation header */}
      {conversationId && conversationTitle && (
        <ConversationHeader
          conversationId={conversationId}
          title={conversationTitle}
          model={conversationModel ?? 'auto'}
          classification={conversationClassification}
          onExport={handleExportConversation}
          onShare={onShareConversation}
          isEmpty={isEmpty}
          onBack={onBack}
        />
      )}

      {/* T13-1: Branch tree — collapsible panel below header */}
      {conversationId && !isEmpty && (
        <BranchTree conversationId={conversationId} />
      )}

      {/* Robustness (2026-06-15): fail-open warning lives OUTSIDE the
          loading/empty/active conditional so it's visible on every
          chat surface — without this it only renders during an active
          conversation, which means a fresh user on the home page can't
          see why their first chat send is degraded. */}
      <RollingMemoryDegradedBanner />



      {/* ---------------------------------------------------------------
          P3-17. The transcript region is the ONLY part of this view that
          genuinely differs between loading / empty / active: a skeleton, a
          greeting, or the real message list. It is written as a three-way
          conditional in a single child slot, so React swaps those three
          against each other and nothing else.

          Everything below it -- the composer above all -- is written once, at
          a fixed child position. It used to be three separate
          <RichInputContainer> elements, one inside each arm of this
          conditional and each under a different parent, so every flip between
          the three states destroyed the composer and built a new one. The
          composer holds unsent draft text and every per-message toggle (web
          search, research, build, style) in local state, so the flip silently
          threw all of it away: a user who clicked the conversation they were
          already reading lost what they had typed. Conditional children keep
          their slot when they render `false`, so the composer's position is
          stable across all three states and React keeps the instance.
          --------------------------------------------------------------- */}
      {/* Half of the empty state's centring. The greeting and the composer are
          now siblings rather than children of one centred column, so the pair
          is centred by an equal spacer above and below instead. Both spacers
          are unconditional slots that render `false` when they are not
          wanted, which is what keeps the composer's own slot from moving. */}
      {isEmpty && <div className="min-h-0 flex-1" aria-hidden="true" />}

      {isLoading ? (
        /* Loading skeleton */
        <div className="flex-1 overflow-hidden">
          <MessageSkeleton count={4} />
        </div>
      ) : isEmpty ? (
        /* Greeting + chips at their natural height, sitting directly on top
           of the composer. The two spacers around them do the centring. */
        <div className="flex shrink-0 flex-col items-center px-4">
          <EmptyState onSuggestionClick={handleSuggestionClick} username={username} />
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <MessageList
            ref={listRef}
            messages={messages}
            streamingMessageId={streamingMessageId}
            username={username}
            onRetry={onRetry}
            onScrollAwayFromBottom={handleScrollAwayFromBottom}
          />
          <ScrollToBottomFab
            visible={isScrolledAway}
            unreadCount={unreadCount}
            onClick={handleScrollToBottom}
          />
        </div>
      )}

      {/* Affordances that only mean anything over a live transcript. They sit
          between the list and the composer and render `false` in the other two
          states, rather than moving the composer. */}
      {!isLoading && !isEmpty && (
        <>
          {/* T2-F2: When the conversation's last turn is a user message and
              nothing is currently in flight, the assistant reply either never
              arrived or was lost (e.g. page reload mid-stream). Surface a
              "Regenerate" CTA so the user can recover without re-typing. */}
          <InterruptedReplyHint
            messages={messages}
            isStreaming={isStreaming}
            isLoading={isLoading}
            onRetry={onRetry}
          />
          {/* Polish wave 4: show queued-send count while streaming so the user
              knows their typed-while-streaming follow-ups are not lost. */}
          <QueuedSendsHint />
          {/* Polish wave 5: soft "Reconnecting…" banner during SSE reconnect
              backoff so brief network drops don't immediately show up as a
              hard "Backend unreachable" error. */}
          <ReconnectingBanner />
          <StopResponseBanner visible={isStreaming} onStop={onStop} />
          <NotifyWhenDoneButton isStreaming={isStreaming} />
        </>
      )}

      {/* THE composer. One instance, one slot, for the life of this view. The
          wrapper is unconditional for the same reason: it is what holds the
          slot still while its className changes with the state. */}
      <div
        className={
          isEmpty ? 'flex w-full shrink-0 flex-col items-center px-4' : 'shrink-0'
        }
      >
        <RichInputContainer
          isStreaming={isStreaming}
          onSend={onSend}
          onStopStreaming={onStop}
          disabled={isLoading}
          placeholder={isLoading || isEmpty ? 'How can I help you today?' : 'Reply...'}
          conversationModel={conversationModel ?? 'auto'}
          conversationId={conversationId ?? undefined}
          isEmpty={isEmpty}
        />
        <ComplianceFooter classification={conversationClassification} />
      </div>

      {/* The other half of the empty state's centring. */}
      {isEmpty && <div className="min-h-0 flex-1" aria-hidden="true" />}

      {/* Keyboard shortcuts overlay */}
      <KeyboardShortcutsOverlay
        open={showShortcuts}
        onClose={() => setShowShortcuts(false)}
      />

      {/* T13-3: Export dialog */}
      {conversationId && (
        <ExportDialog
          conversationId={conversationId}
          isOpen={showExportDialog}
          onClose={() => setShowExportDialog(false)}
        />
      )}

      {/* Tool approval dialog — shown when the agentic loop pauses for user approval */}
      <ToolApprovalDialog />
    </div>
  );
});

// ---------------------------------------------------------------------------
// InterruptedReplyHint
//
// T2-F2: Renders a small banner above the composer when the conversation
// ends on an unanswered user message and nothing is currently in flight.
// Most commonly: the user reloaded the page while a stream was active and
// the partial assistant reply was lost. We want the recovery to be one
// click — re-fire regenerateResponse via onRetry without forcing the user
// to re-type.
//
// We hold off rendering for a short grace window so the brief gap between
// "user message saved" and "SSE stream opens" doesn't cause a flash of the
// banner on every send.
// ---------------------------------------------------------------------------
interface InterruptedReplyHintProps {
  messages: Message[];
  isStreaming: boolean;
  isLoading?: boolean;
  onRetry?: (messageId: string) => void;
}

// ---------------------------------------------------------------------------
// QueuedSendsHint
//
// Polish wave 4: small "N queued" pill that surfaces typed-while-streaming
// follow-up messages. Without this, the user types "...and another thing"
// mid-stream, hits Enter, and has no signal that the message was actually
// captured (it's sitting in the queue). The hint disappears as soon as the
// queue drains.
// ---------------------------------------------------------------------------

const QueuedSendsHint = React.memo(function QueuedSendsHint() {
  const { queueLength } = useSendMessageContext();
  if (queueLength <= 0) return null;
  return (
    <div className="px-4 pb-1">
      <div
        className="mx-auto flex max-w-[var(--chat-measure)] items-center gap-2 rounded-md px-3 py-1.5 text-xs"
        role="status"
        aria-live="polite"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--c-text-secondary) 8%, transparent)',
          color: 'var(--c-text-secondary)',
        }}
      >
        <span
          className="inline-flex h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: 'var(--c-accent)' }}
          aria-hidden="true"
        />
        <span>
          {queueLength === 1
            ? '1 message queued — will send when this reply finishes.'
            : `${queueLength} messages queued — will send in order.`}
        </span>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// ReconnectingBanner
//
// Polish wave 5: SSEClient already does exponential-backoff reconnects on
// connection drops (default 5 attempts), and useStreamingChat already
// transitions streamingState to 'reconnecting'. Before this, the user
// experienced that transition as silence: no signal anything was happening,
// then either a quiet recovery or a sudden "Backend unreachable" once
// retries were exhausted.
//
// This banner converts the silence into trust. While the retry loop is
// active we show the attempt count and a small pulsing dot. When the
// stream recovers, the streamingState moves off 'reconnecting' and the
// banner disappears.
// ---------------------------------------------------------------------------

const RECONNECT_PULSE_STYLES = `
@keyframes rr-reconnect-pulse {
  0%, 100% { opacity: 0.4; transform: scale(0.85); }
  50%      { opacity: 1;   transform: scale(1); }
}
.rr-reconnect-dot {
  animation: rr-reconnect-pulse 1.2s ease-in-out infinite;
}
`;

const ReconnectingBanner = React.memo(function ReconnectingBanner() {
  const { reconnectAttempt, reconnectMax } = useSendMessageContext();
  if (reconnectAttempt <= 0) return null;
  return (
    <div className="px-4 pb-1">
      {/* style block sits outside the role="status" container so screen
          readers (and Playwright textContent queries) see only the human
          message, not the raw CSS keyframes. */}
      <style>{RECONNECT_PULSE_STYLES}</style>
      <div
        className="mx-auto flex max-w-[var(--chat-measure)] items-center gap-2 rounded-md px-3 py-1.5 text-xs"
        role="status"
        aria-live="polite"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
          color: 'var(--c-warning, #f59e0b)',
        }}
      >
        <span
          className="rr-reconnect-dot inline-flex h-2 w-2 rounded-full"
          style={{ backgroundColor: 'var(--c-warning, #f59e0b)' }}
          aria-hidden="true"
        />
        <span>
          Reconnecting… ({reconnectAttempt}/{reconnectMax})
        </span>
      </div>
    </div>
  );
});

const INTERRUPTED_HINT_DELAY_MS = 2_500;

const InterruptedReplyHint = React.memo(function InterruptedReplyHint({
  messages,
  isStreaming,
  isLoading,
  onRetry,
}: InterruptedReplyHintProps) {
  const [show, setShow] = useState(false);
  // A build in flight IS the reply, it just is not a stream. Without this the
  // hint offers to "Regenerate" a turn that is actively being worked on by
  // three models, and regenerating would send the goal to the chat model
  // instead.
  const buildInFlight = useBuildRunStore(
    (s2) => s2.phase === 'planning' || s2.phase === 'review' || s2.phase === 'running',
  );
  const lastMsg = messages[messages.length - 1];
  const conditionMet =
    !!lastMsg &&
    lastMsg.role === 'user' &&
    !isStreaming &&
    !isLoading &&
    !buildInFlight &&
    !!onRetry;

  useEffect(() => {
    if (!conditionMet) {
      setShow(false);
      return;
    }
    const handle = setTimeout(() => setShow(true), INTERRUPTED_HINT_DELAY_MS);
    return () => clearTimeout(handle);
  }, [conditionMet, lastMsg?.id]);

  if (!show || !lastMsg) return null;

  return (
    <div className="px-4 pb-2">
      <div
        role="status"
        aria-live="polite"
        className="mx-auto flex max-w-[var(--chat-measure)] items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--c-accent) 8%, var(--c-bg-primary))',
          border: '1px solid color-mix(in srgb, var(--c-accent) 25%, var(--c-border))',
          color: 'var(--c-text-secondary)',
        }}
      >
        <span>The assistant didn't reply — likely interrupted.</span>
        <button
          type="button"
          onClick={() => onRetry?.(lastMsg.id)}
          className="shrink-0 rounded px-3 py-1 text-xs font-medium transition-colors"
          style={{
            backgroundColor: 'var(--c-accent)',
            color: 'var(--c-bg-primary)',
          }}
        >
          Regenerate
        </button>
      </div>
    </div>
  );
});
