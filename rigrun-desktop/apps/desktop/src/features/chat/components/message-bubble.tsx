// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import type { Message } from '@rigrun/chat-engine';
import { MarkdownRenderer } from '@rigrun/markdown-renderer';
import { MessageActionBar } from './message-action-bar';
import { formatRelativeTime } from './format-timestamp';
import { ConfidenceCheck } from './confidence-check';
import { MetadataFooter, routingFromMetadata } from './metadata-footer';
import { InlineMessageEditor } from './inline-message-editor';
import { ThinkingBlock } from './thinking-block';
import { ResearchCard } from './research-card';
import { BuildMessageCard } from './build-message-card';
import { CodegenMessageBlock } from './codegen-message-block';
import { ToolCallBlock } from './tool-call-block';
import { AgenticProgress } from './agentic-progress';
import { ArtifactInlineCard } from './artifact-inline-card';
import { attachmentFileIds } from '@/lib/attachment-file-ids';
import { deduplicateArtifactCodeFences, stripArtifactMarkers } from '@/lib/artifact-markers';
import { ImagegenMessageBlock } from './imagegen-message-block';
import { BranchNavigator } from './branch-navigator';
import { MessageImageStrip } from './message-image-strip';
import { ArtifactRenderer } from './ArtifactRenderer';
import { useConversationStore } from '@/stores/conversationStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useResearchStore } from '@/stores/researchStore';
import { getBackendUrl } from '@/lib/api';
import { CAP_CODE_EXEC_KEY, writeCapability } from '@/lib/capability-prefs';
import { useToolsStore, type ToolCall } from '@/stores/toolsStore';
import { useSendMessageContext } from '@/hooks/SendMessageContext';
import { StreamingPhaseIndicator } from './streaming-phase-indicator';
import { ChatErrorOffers } from './chat-error-offers';
import { useTranslation } from '@/lib/use-translation';
import {
  describeIncompleteAnswer,
  finishReasonFromMetadata,
  STOPPED_BY_USER_FINISH_REASON,
} from '@/features/chat/incomplete-answer';
import {
  describeWebSearch,
  failedWebSearchToolReason,
} from '@/features/chat/web-search-provenance';

// ---------------------------------------------------------------------------
// MessageBubble
//
// The core chat bubble component. Handles four visual modes:
//   - user:      right-aligned, warm neutral bg, tail bottom-right
//   - assistant: left-aligned, slightly lighter bg, tail bottom-left
//   - system:    centered, muted text, no bubble
//   - error:     red-tinted bg with retry button
//
// Inline editing: user messages can be edited in place. Editing creates a
// new branch while preserving the original message (Claude-style UX).
// ---------------------------------------------------------------------------

function toolCallPrintedNothing(tc: ToolCall): boolean {
  if (tc.isError) return false;
  if (tc.status && tc.status !== 'complete') return false;
  if (tc.outcome && tc.outcome !== 'ok') return false;
  if (typeof tc.output !== 'string') return false;
  if (tc.output.trim() === '') return true;
  if (tc.toolName === 'CodeInterpreter' || tc.output.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(tc.output) as Record<string, unknown>;
      if ('exit_code' in parsed && 'stdout' in parsed) {
        const stdout = typeof parsed.stdout === 'string' ? parsed.stdout : '';
        const stderr = typeof parsed.stderr === 'string' ? parsed.stderr : '';
        const files = Array.isArray(parsed.files) ? parsed.files : [];
        return stdout === '' && stderr === '' && files.length === 0;
      }
    } catch {
      // Not a structured codeRunReport JSON payload.
    }
  }
  return false;
}

function turnToolsPrintedNothing(calls: ToolCall[]): boolean {
  const completedOk = calls.filter(
    (tc) =>
      !tc.isError &&
      (!tc.status || tc.status === 'complete') &&
      (!tc.outcome || tc.outcome === 'ok'),
  );
  return completedOk.length > 0 && completedOk.every(toolCallPrintedNothing);
}

interface MessageBubbleProps {
  message: Message;
  /** The conversation this message belongs to (for branch navigation). */
  conversationId?: string;
  /** Whether this message is currently streaming. */
  isStreaming?: boolean;
  /** Callback when user clicks Retry on an error bubble. */
  onRetry?: (messageId: string) => void;
}

export const MessageBubble = React.memo(function MessageBubble({
  message,
  conversationId,
  isStreaming = false,
  onRetry,
}: MessageBubbleProps) {
  const [isEditing, setIsEditing] = useState(false);
  const { t } = useTranslation();

  // FINISH.md P3-58. All three handlers below used to call the conversation
  // store's `editMessageAsBranch(id)`, whose name promised a branch and whose
  // body was `messages.slice(0, idx)` -- it DELETED the message being branched
  // from and every message after it out of the local store, then returned that
  // message's `parent_id`. Only the return value was ever wanted.
  //
  // The deletion is what made an edit read as data loss. The server creates a
  // real sibling (internal/chat/service.go:AddMessage repoints the parent's
  // ActiveChildID at the new message), MessageList already hides the abandoned
  // branch by walking the active path, and BranchNavigator already offers the
  // way back -- by counting same-role siblings IN THE STORE. Deleting one of
  // the two siblings is precisely what left it nothing to count, so the edit
  // erased the thread and offered no indicator that anything else existed.
  //
  // `message.parent_id` is the whole of what the handlers needed, and reading
  // it destroys nothing. `editMessageAsBranch` had no other caller and is gone.
  const parentOfThisMessage = message.parent_id ?? undefined;
  // BUG-015 FIX: Use shared context instead of per-bubble useSendMessage()
  // so the streaming infrastructure survives MessageBubble unmount/remount.
  const { sendMessage, regenerateResponse, isSpeculative, cancel, lastModelUpgrade } =
    useSendMessageContext();

  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const isSystem = message.role === 'system';
  const isError = message.content.type === 'error';
  const isFailed = message.status === 'failed';

  // BUG-027 FIX: Guard against undefined text content. The Go backend uses
  // `json:"text,omitempty"` which omits the field when text is empty, so
  // messages with only thinking content (no visible text) arrive with
  // text === undefined. Coalesce to empty string to prevent .replace() crash.
  const rawTextContent =
    message.content.type === 'text' ? (message.content.text ?? '') : '';
  // BUG-020 FIX: Escape angle brackets in user messages so raw HTML-like text
  // (e.g. "<script>") is displayed as literal text instead of being silently
  // dropped by the markdown parser. Assistant messages are left as-is because
  // they may contain intentional markdown/HTML features.
  // When codegen metadata exists (file was generated), strip the <codegen> tags
  // entirely — the CodegenMessageBlock renders the file card with download.
  // When no codegen metadata, convert tags to visible code blocks (BUG-033).
  const hasCodegenResult = isAssistant && !!message.metadata?.codegen;
  // FINISH.md P0-183. This used to be three regexes, and the second was
  // `.replace(/<artifact[\s\S]*$/g, '')` -- delete from the first `<artifact`
  // to the end of the message. That is how "a chat application that cannot
  // display code" happened: go-server's artifact parser emits a REJECTED open
  // tag as text on purpose (its "loud-failure path", so a parser miss is a
  // finding and not a vanished bug), and this deleted the tag together with
  // every code block behind it. `<pre>` count 0, "0 artifacts" in the gallery
  // because the server rejected the same tag, and the full answer still in the
  // export -- the renderer was the only thing that lost it.
  //
  // `stripArtifactMarkers` hides a block only when the block is rendered
  // somewhere else. On a settled message that means "only the ids the backend
  // actually accepted", which is `metadata.artifacts` -- the identical array
  // ArtifactInlineCard renders from, so a card shown and a block hidden are now
  // the same condition rather than two independent guesses. Mid-stream that
  // array does not exist yet (the server's extraction pass runs after
  // CONTENT_STOP), so it falls back to the backend's own structural open-tag
  // rule. `?? []` rather than `?? null` is load-bearing: a finished message
  // with no accepted artifacts must show every marker it has, because nothing
  // else will.
  //
  // Strip applies before any other content shaping so the codegen replacement
  // below runs on clean text.
  const acceptedArtifactIds = React.useMemo<string[]>(() => {
    const raw = (message.metadata as Record<string, unknown> | null)?.artifacts;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((entry) =>
        entry && typeof entry === 'object'
          ? (entry as { id?: unknown }).id
          : undefined,
      )
      .filter((id): id is string => typeof id === 'string');
  }, [message.metadata]);
  const persistedFinishReason = finishReasonFromMetadata(message.metadata);
  const isStoppedTurn =
    isAssistant &&
    (message.status === 'cancelled' || persistedFinishReason === STOPPED_BY_USER_FINISH_REASON);
  const stripArtifacts = (text: string): string => {
    const res = stripArtifactMarkers(text, {
      streaming: isStreaming,
      acceptedIds: isStreaming ? null : acceptedArtifactIds,
      stoppedByUser: isStoppedTurn,
    });
    return deduplicateArtifactCodeFences(res.text, res.removedBodies);
  };
  const textContent = isUser
    ? rawTextContent.replace(/</g, '&lt;').replace(/>/g, '&gt;')
    : hasCodegenResult
      ? stripArtifacts(rawTextContent).replace(/<codegen>([\s\S]*?)<\/codegen>/g, '').trim()
      : stripArtifacts(rawTextContent).replace(
          /<codegen>([\s\S]*?)<\/codegen>/g,
          (_match, code: string) => '```python\n' + code.trim() + '\n```',
        );
  const errorMessage =
    message.content.type === 'error' ? message.content.message : '';
  const isRetryable =
    message.content.type === 'error' ? message.content.retryable : false;
  // FINISH.md P0-194. What RigRun offers to DO about this failure, as tokens.
  // Labels are resolved in ChatErrorOffers so they translate.
  const errorOffers =
    message.content.type === 'error' ? message.content.offers : undefined;
  // FINISH.md P0-542. The OPERANDS those tokens need, persisted beside them.
  // Read off the stored envelope rather than re-derived, because by the time a
  // conversation is reloaded the model it is set to may be a different one --
  // possibly changed by this very offer.
  const errorOfferContext =
    message.content.type === 'error' ? message.content.offer_context : undefined;
  // A `status: 'failed'` message with no error content is a transport failure
  // with nothing measured about it, and Retry is the honest control for that.
  // Only an ERROR ENVELOPE can withhold the button, because only an error
  // envelope carries a measurement that says pressing it cannot help.
  const retryCanHelp = message.content.type === 'error' ? isRetryable : true;

  const handleRetry = useCallback(() => onRetry?.(message.id), [onRetry, message.id]);

  const handleEditStart = useCallback(() => {
    setIsEditing(true);
  }, []);

  const handleEditSave = useCallback(
    async (newContent: string) => {
      // Branch edit: truncate from the edited message onward and create a
      // new sibling user message + stream assistant response (Claude-style).
      //
      // FINISH.md P3-84, third half. Retry and Regenerate below both learned to
      // read the file ids out of `metadata.attachments`; this one still called
      // `sendMessage(newContent, parentId)` with no attachment arguments at
      // all, so EDITING a message silently discarded its attachment. The editor
      // shows the chip and a banner promising a branch, and the saved message
      // arrived with no metadata -- the model then answered "Please provide the
      // document" about a file the UI was still displaying.
      //
      // It carries BOTH, for the reason the row gives: `fileIds` is what the
      // REQUEST needs for the document to reach the model, and `attachments` is
      // what gets PERSISTED so the new branch's own Retry can find them again.
      // Sending one without the other fixes this turn and re-breaks the next.
      const meta = (message.metadata && typeof message.metadata === 'object')
        ? message.metadata as Record<string, unknown>
        : null;
      const fileIds = attachmentFileIds(meta);
      const attachments = meta?.attachments
        ? ({ attachments: meta.attachments } as Record<string, unknown> | undefined)
        : undefined;
      setIsEditing(false);
      await sendMessage(newContent, parentOfThisMessage, fileIds, attachments as undefined);
    },
    [parentOfThisMessage, sendMessage, message.metadata],
  );

  const handleEditCancel = useCallback(() => {
    setIsEditing(false);
  }, []);

  // Retry (user messages): re-send this user message through streaming.
  const handleUserRetry = useCallback(() => {
    if (message.content.type !== 'text' || !message.content.text) return;
    const userText = message.content.text;
    const meta = (message.metadata && typeof message.metadata === 'object')
      ? message.metadata as Record<string, unknown>
      : null;
    // FINISH.md P3-84. This read `meta.fileIds`, which NOTHING WRITES: the
    // send path persists `{ attachments: [...] }` and passes file ids as a
    // top-level request field that is not stored. So Retry re-sent the question
    // with the document detached while the chip above it still showed the
    // filename. The ids were in `meta` the whole time, one level down, under a
    // different name.
    const fileIds = attachmentFileIds(meta);
    const attachments = meta?.attachments
      ? ({ attachments: meta.attachments } as Record<string, unknown> | undefined)
      : undefined;
    sendMessage(userText, parentOfThisMessage, fileIds, attachments as undefined).catch((err: unknown) => {
      console.error('Message retry failed:', err);
    });
  }, [message, parentOfThisMessage, sendMessage]);

  // Regenerate (assistant messages): stream a new response as a child of the
  // existing user message. BUG-014 FIX: uses regenerateResponse instead of
  // sendMessage to avoid creating a duplicate user message bubble.
  const messages = useConversationStore((s) => s.messages);
  const conversations = useConversationStore((s) => s.conversations);
  const memoryUsedSourceTitle = React.useMemo<string | null | undefined>(() => {
    const raw = (message.metadata as Record<string, unknown> | null)?.memory_used;
    if (!raw || typeof raw !== 'object') return undefined;
    const rec = raw as {
      count?: unknown;
      conversation_ids?: unknown;
      titles?: Record<string, unknown>;
    };
    if (typeof rec.count !== 'number' || rec.count <= 0) return undefined;
    const ids = Array.isArray(rec.conversation_ids)
      ? rec.conversation_ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      : [];
    const orderedIds = conversationId
      ? [...ids.filter((id) => id !== conversationId), ...ids.filter((id) => id === conversationId)]
      : ids;
    const isRealTitle = (title: string): boolean =>
      title.length > 0 && !/^(?:new (?:conversation|chat)|untitled)$/i.test(title);
    for (const id of orderedIds) {
      const serverTitle = rec.titles && typeof rec.titles[id] === 'string' ? rec.titles[id].trim() : '';
      if (isRealTitle(serverTitle)) return serverTitle;
      const storeTitle = conversations.find((c) => c.id === id)?.title?.trim() ?? '';
      if (isRealTitle(storeTitle)) return storeTitle;
    }
    return null;
  }, [message.metadata, conversations, conversationId]);
  const handleRegenerate = useCallback(() => {
    // FINISH.md P3-58, second half. This used to find the question by scanning
    // BACKWARDS through the flat messages array for the nearest user message,
    // and then call `editMessageAsBranch` to truncate everything from this
    // message onward. Both only worked because the store was kept linear by
    // that same truncation. With real branches in the array, "the nearest
    // earlier user message" can belong to a branch the user abandoned, so a
    // regenerate would answer a question from a different thread.
    //
    // An assistant message's PARENT is the user message it answers -- that is
    // how the server persists it (useSendMessage's onComplete posts the
    // assistant with `parent_id: parentUserMsgId`). No scan, no ambiguity, and
    // it stays correct however many siblings exist.
    //
    // The truncation is gone too, and `regenerateResponse` is where it always
    // belonged: it removes only the parent's ACTIVE child and repoints the
    // parent at the new placeholder, which is what preserves the other
    // branches instead of deleting them.
    const parentUserMsg = parentOfThisMessage
      ? messages.find((m) => m.id === parentOfThisMessage)
      : undefined;
    if (!parentUserMsg || parentUserMsg.role !== 'user') return;

    const meta = parentUserMsg.metadata as Record<string, unknown> | null;
    // P3-84, the same read in the other handler -- Regenerate lost the
    // attachment for the same reason Retry did.
    const userFileIds = attachmentFileIds(meta);
    const userAttachments = meta?.attachments
      ? { attachments: meta.attachments }
      : undefined;

    // Stream a new assistant response as a child of the existing user message
    regenerateResponse(parentUserMsg.id, {
      ...userAttachments,
      fileIds: userFileIds,
    } as import('@/features/chat/types').SendMetadata).catch((err) => {
      console.error('Regenerate failed:', err);
    });
  }, [messages, parentOfThisMessage, regenerateResponse]);

  // P1(a): Turn Tools on (persisted preference + live toolsStore so the
  // composer toggle and Settings > Capabilities stay in sync) and re-send the
  // parent user message with toolsEnabled: true.
  const handleRunWithTools = useCallback(() => {
    writeCapability(CAP_CODE_EXEC_KEY, true);
    useToolsStore.getState().setToolsEnabled(true);

    const parentUserMsg = parentOfThisMessage
      ? messages.find((m) => m.id === parentOfThisMessage)
      : undefined;
    if (!parentUserMsg || parentUserMsg.role !== 'user') return;

    const meta = parentUserMsg.metadata as Record<string, unknown> | null;
    const userFileIds = attachmentFileIds(meta);
    const userAttachments = meta?.attachments
      ? { attachments: meta.attachments }
      : undefined;

    regenerateResponse(parentUserMsg.id, {
      ...userAttachments,
      fileIds: userFileIds,
      toolsEnabled: true,
    } as import('@/features/chat/types').SendMetadata).catch((err) => {
      console.error('Run with Tools failed:', err);
    });
  }, [messages, parentOfThisMessage, regenerateResponse]);

  // P0-215: Continue (assistant messages whose finish_reason was "length").
  //
  // "Rendered" is not a badge. server.go's own words are that "length" means
  // the reply budget ran out and CONTINUING IS POSSIBLE, so the product offers
  // the thing it can actually do rather than telling the user to retype their
  // question. This is a real follow-up turn, which is why it goes through
  // `sendMessage` and not `regenerateResponse`: regenerating would discard the
  // partial answer the user already has and re-spend the budget that just ran
  // out, which is the one outcome guaranteed not to help.
  //
  // The parent is THIS message, explicitly. Omitting it would attach the
  // continuation to the tail of the active path, which is right only while the
  // cut-off answer happens to be the newest thing in the conversation; passing
  // it makes "continue" mean the same thing on a message from last week, and
  // the server's sibling handling turns that into a branch rather than a
  // rewrite. Same reasoning as the edit-branch path above.
  //
  // A placeholder id is passed as UNDEFINED rather than as itself: the server
  // rejects a parent_id it has never stored, and `sendMessage` falls back to
  // the tail of the active path — which, for a message whose persist has not
  // landed yet, is the same turn. Same omit-rather-than-fabricate rule the
  // persist path applies to `parent_id` itself.
  const handleContinue = useCallback(() => {
    const parent =
      message.id.startsWith('streaming-') || message.id.startsWith('optimistic-')
        ? undefined
        : message.id;
    sendMessage(t('chat:incomplete.continuePrompt'), parent).catch((err: unknown) => {
      console.error('Continue failed:', err);
    });
  }, [sendMessage, t, message.id]);

  // -- System message (centered, no bubble) --
  if (isSystem) {
    return (
      <div className="flex justify-center px-4 py-2">
        <p className="max-w-md text-center text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {textContent}
        </p>
      </div>
    );
  }

  // -- Error message --
  // Polish wave 5b: when a stream fails mid-generation we preserve the
  // partial text content (useSendMessage.onError) and mark status='failed'
  // with metadata.interrupted=true. In that case we want to render the
  // normal text body and a small "Generation interrupted" badge below,
  // NOT the error-only bubble that hides everything. So we only short-
  // circuit here when there is no salvageable text — pure errors or
  // failed messages whose content never made it past the wire.
  const hasInterruptedTextContent =
    message.metadata !== null &&
    (message.metadata as Record<string, unknown>)?.interrupted === true &&
    message.content.type === 'text' &&
    message.content.text.trim().length > 0;

  // FINISH.md P3-32. `useSendMessage.onError` writes THREE fields onto a
  // partially-streamed message -- `interrupted`, `interruptedAt` and
  // `interruptedError` -- and only the first had a reader. The badge below
  // said "Generation interrupted" and stopped there, so the user was told THAT
  // a generation broke and never why, while the reason sat in the message
  // metadata the whole time.
  //
  // That matters here more than in most write-only cases, because the causes
  // are things the user can act on and cannot distinguish by looking: the
  // backend went away, the model refused, the context ran out, the request was
  // rejected upstream. "Interrupted" is the only word that fits all of them,
  // which is exactly why it tells you nothing.
  // FINISH.md P3-62. A generation the USER stopped was drawn as a finished
  // one: the normal completed footer — model chip, Check answer, timestamp,
  // thumbs, regenerate — with nothing saying the text stops mid-thought.
  //
  // The badge below already existed and already worked for the other half of
  // this: a stream ERROR sets `metadata.interrupted` and gets the notice. A
  // user Stop travels a different route — `useSendMessage.cancel` writes
  // `status: 'cancelled'` onto the message and nothing in this file read it —
  // so the one case the user causes deliberately was the one with no feedback.
  //
  // Read from `message.status`, not from live state, for the same reason the
  // web-search provenance notice is: the harm is a truncated answer READING as
  // whole, and that reading happens again on every reopen of the conversation.
  const wasStoppedByUser =
    isAssistant &&
    (message.status === 'cancelled' ||
      (persistedFinishReason === STOPPED_BY_USER_FINISH_REASON && textContent.trim() === ''));
  const stoppedEmpty = wasStoppedByUser && textContent.trim() === '';

  const interruptedMeta = message.metadata as Record<string, unknown> | null;
  const interruptedReason =
    typeof interruptedMeta?.interruptedError === 'string' &&
    interruptedMeta.interruptedError.trim().length > 0
      ? interruptedMeta.interruptedError.trim()
      : null;
  // `interruptedAt` is when it broke. On a reloaded conversation the badge is
  // otherwise undated, and "this failed four days ago" is a different fact
  // from "this just failed".
  const interruptedWhen =
    typeof interruptedMeta?.interruptedAt === 'number' &&
    Number.isFinite(interruptedMeta.interruptedAt)
      ? formatRelativeTime(interruptedMeta.interruptedAt)
      : null;
  // P0-215. Whether the text above stops mid-thought, and what RigRun can do
  // about it. Null on a finished answer, on a reason this build does not know,
  // and on a turn P0-210's reserve already marked IN BAND — that last case is
  // what keeps the marker and this notice from both firing on one turn.
  //
  // Read from `rawTextContent`, not `textContent`: the marker must be looked
  // for in what the server actually sent, before the artifact/codegen strippers
  // have had a pass at it.
  const incompleteAnswer = isAssistant
    ? describeIncompleteAnswer(finishReasonFromMetadata(message.metadata), rawTextContent)
    : null;

  // P0-1642. Whether the web search this turn asked for actually happened.
  //
  // Null when the turn never asked, when the search succeeded, and when the
  // record is a shape this build has no sentence for. Read from message
  // METADATA rather than live state so the notice survives a reload: the harm
  // is an unsourced answer READING as sourced, and that reading happens again
  // every time the conversation is reopened.
  const webSearchProvenance = isAssistant ? describeWebSearch(message.metadata) : null;
  if ((isError || isFailed) && !hasInterruptedTextContent) {
    return (
      <div className="flex justify-start" role="alert" aria-live="assertive">
        <div
          className="max-w-[85%] rounded-[20px] rounded-bl-[4px] px-4 py-3"
          style={{ backgroundColor: 'color-mix(in srgb, var(--c-danger) 15%, transparent)' }}
        >
          <div className="flex items-start gap-2">
            <svg
              className="mt-0.5 h-4 w-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--c-danger)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <p className="text-sm" style={{ color: 'var(--c-danger-hover)' }}>
              {errorMessage || 'An error occurred while generating a response.'}
            </p>
          </div>

          {/* FINISH.md P0-194. The sentence above says what is wrong; this row
              says what RigRun will do about it, and does it. It comes BEFORE
              Retry because on a machine with no model it is the only thing
              that can change the outcome. */}
          <ChatErrorOffers
            offers={errorOffers}
            offerContext={errorOfferContext}
            onRepaired={handleRetry}
          />

          {/* FINISH.md P0-192. This was `(isRetryable || onRetry)`.
              `onRetry` is supplied by every caller in the product — MessageList
              passes it down through MessageGroup to every bubble — so the
              second operand was permanently true and the first could never
              withhold anything. 40B set `retryable: false` on the
              no-model-server envelope precisely to withhold this button and it
              had no effect: a user with no model still got a Retry that would
              fail every time, forever.

              The same dead-operand shape as P0-161's guard and P3-283's
              fallback. Both operands are load-bearing now: `retryCanHelp` is
              the measurement, `onRetry` is whether there is anything to call. */}
          {retryCanHelp && onRetry && (
            <button
              type="button"
              onClick={handleRetry}
              className="mt-2 rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-0"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-danger) 30%, transparent)',
                color: 'var(--c-danger-hover)',
              }}
              onMouseEnter={(e) =>
                (e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 45%, transparent)')
              }
              onMouseLeave={(e) =>
                (e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 30%, transparent)')
              }
              aria-label="Retry message"
            >
              Retry
            </button>
          )}
        </div>
      </div>
    );
  }

  // -- User / Assistant message --
  const bubbleStyle = isUser
    ? {
        backgroundColor: 'var(--c-bg-hover)',
        borderRadius: '20px 20px 4px 20px', // tail bottom-right
      }
    : {
        // Owner, 2026-09-23: no card. The assistant's words sit on the
        // page, so the answer IS the object rather than something inside a
        // container -- measured against claude.ai, where the same reply
        // reads as the page's content and not as a received item.
      };

  const bubble = (
    <div className={`group flex ${isUser ? 'justify-end' : 'justify-start'}`}>
      <style>{markdownStyles}</style>
      <div
        // No card means no inset: the assistant's text should start on the
        // same left edge as everything else in the column and span the full
        // chat measure (BB9). The user's pill keeps its max-w-[85%] and
        // padding, because it still has a right-aligned background to pad.
        className={`relative py-3 ${isUser ? 'max-w-[85%] px-4' : 'w-full min-w-0 max-w-full px-0'}`}
        style={bubbleStyle}
        role="article"
        aria-label={`${isUser ? 'You' : 'Assistant'} said`}
      >
        {/* File attachments (user messages with attached files) */}
        {isUser && Array.isArray(message.metadata?.attachments) && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {(message.metadata.attachments as Array<{
              fileId: string; name: string; mimeType: string; sizeBytes: number;
            }>).map((file) => (
              <button
                key={file.fileId}
                type="button"
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors cursor-pointer"
                style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-secondary)' }}
                onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--c-bg-secondary)')}
                onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)')}
                title={`${file.name} (${formatFileSize(file.sizeBytes)})`}
                onClick={() => {
                  useContentPanelStore.getState().open('file', {
                    fileId: file.fileId,
                    filename: file.name,
                    mimeType: file.mimeType,
                    sizeBytes: file.sizeBytes,
                    url: `${getBackendUrl()}/v1/files/${file.fileId}`,
                  });
                }}
              >
                <FileTypeIcon mimeType={file.mimeType} />
                <span className="max-w-[160px] truncate">{file.name}</span>
                <span style={{ color: 'var(--c-text-tertiary)' }}>{formatFileSize(file.sizeBytes)}</span>
              </button>
            ))}
          </div>
        )}

        {/* Image thumbnails (user messages with image attachments) */}
        {isUser && Array.isArray(message.metadata?.attachments) && (() => {
          const imageAttachments = (message.metadata.attachments as Array<{
            fileId: string; name: string; mimeType: string; sizeBytes: number;
          }>).filter((a) => a.mimeType.startsWith('image/'));
          return imageAttachments.length > 0 ? (
            <MessageImageStrip images={imageAttachments} />
          ) : null;
        })()}

        {/* The server reached for a bigger local model, and until now said
            so only to its log. Measured 2026-09-24: the swap costs 24-62s
            against 0.7s for the model the readiness screen named, and the
            user's entire account of that half-minute was the word
            "Thinking".

            Rendered here rather than inside StreamingPhaseIndicator because
            that component only draws while there is NO thinking content, and
            an upgraded turn nearly always thinks -- so it would disappear at
            the exact moment it became useful. */}
        {isAssistant && isStreaming && lastModelUpgrade && (
          <div
            className="mb-2 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px]"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 12%, transparent)',
              color: 'var(--c-accent)',
            }}
            role="status"
            aria-live="polite"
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
              <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
            </svg>
            <span>{t('chat:stream.modelUpgraded', { model: lastModelUpgrade.to })}</span>
          </div>
        )}

        {/* Persistent memory / RAG provenance chip (B28) */}
        {isAssistant && !isStoppedTurn && memoryUsedSourceTitle !== undefined && (
          <div
            className="mb-2 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px]"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 12%, transparent)',
              color: 'var(--c-text-secondary)',
            }}
            role="status"
            aria-live="polite"
            data-testid="memory-used-chip"
          >
            <span>
              {memoryUsedSourceTitle
                ? t('chat:memory.fromMemoryNamed', { title: memoryUsedSourceTitle })
                : t('chat:memory.fromMemory')}
            </span>
          </div>
        )}

        {/* Thinking block (assistant messages with thinking metadata) */}
        {isAssistant && typeof message.metadata?.thinking === 'string' && (
          <ThinkingBlock
            thinking={message.metadata.thinking}
            summary={typeof message.metadata.thinking_summary === 'string' ? message.metadata.thinking_summary : undefined}
            durationMs={typeof message.metadata.thinking_duration_ms === 'number' ? message.metadata.thinking_duration_ms : undefined}
            isStreaming={isStreaming && typeof message.metadata?.thinking_summary !== 'string'}
            answer={textContent}
          />
        )}

        {/* Research card (assistant messages with research metadata) */}
        {isAssistant && !!message.metadata?.research && (
          <ResearchCard
            research={message.metadata.research as Record<string, unknown>}
          />
        )}

        {/* Build card (assistant messages with build metadata).
            Same shape as research: a one-line card in the transcript, with
            everything heavy behind it in the side panel. */}
        {isAssistant && !!message.metadata?.build && (
          <BuildMessageCard
            buildId={(message.metadata.build as { id: string }).id}
            goal={(message.metadata.build as { goal?: string }).goal}
          />
        )}

        {/* Codegen block (assistant messages with codegen metadata) */}
        {isAssistant && !!message.metadata?.codegen && (
          <CodegenMessageBlock
            codegen={message.metadata.codegen as {
              tool_use_id?: string;
              phase?: string;
              code_preview?: string;
              files?: import('@/stores/codegenStore').CodegenFile[];
              error?: string;
              duration_ms?: number;
              // FINISH.md P3-66. Named here so a persisted exit code reaches
              // the block; without it the cast silently narrows the field out
              // of the type and the failure/success distinction is lost.
              exit_code?: number;
            }}
          />
        )}

        {/* Tool call blocks (assistant messages with agentic tool call metadata) */}
        {isAssistant && Array.isArray(message.metadata?.toolCalls) && (
          <>
            {(message.metadata.toolCalls as ToolCall[]).map((tc) => (
              <ToolCallBlock key={tc.id} toolCall={tc} />
            ))}
            {(() => {
              const calls = message.metadata.toolCalls as ToolCall[];
              const hasApprovalTimeout = calls.some((tc) => tc.outcome === 'approval_timeout');
              const hasRejected = !hasApprovalTimeout && calls.some((tc) => tc.outcome === 'rejected');
              if (!hasApprovalTimeout && !hasRejected) return null;
              return (
                <div
                  role="status"
                  data-testid="tool-did-not-run-notice"
                  className="my-1.5 rounded-md px-3 py-2 text-xs leading-relaxed"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--c-warning, #f59e0b) 35%, transparent)',
                    color: 'var(--c-text-primary)',
                  }}
                >
                  {hasApprovalTimeout
                    ? t('chat:toolApproval.didNotRunTimeoutNotice')
                    : t('chat:toolApproval.didNotRunRejectedNotice')}
                </div>
              );
            })()}
          </>
        )}

        {/* Artifact inline cards (assistant messages with artifact metadata) */}
        {isAssistant && Array.isArray(message.metadata?.artifacts) && (
          <>
            {(message.metadata.artifacts as Array<{
              id: string;
              type: import('@/stores/artifactStore').ArtifactType;
              title: string;
              version?: number;
              language?: string;
            }>).map((art) => (
              <ArtifactInlineCard key={art.id} artifact={art} />
            ))}
          </>
        )}

        {/* Image generation block (assistant messages with imagegen metadata) */}
        {isAssistant && !!message.metadata?.imagegen && (
          <ImagegenMessageBlock
            imagegen={message.metadata.imagegen as {
              generation_id?: string;
              status?: string;
              prompt?: string;
              model?: string;
              provider?: string;
              seed?: number;
              steps?: number;
              duration?: number;
              images?: Array<{ file_id: string; width: number; height: number }>;
              error?: string;
              progress?: number;
              currentStep?: number;
              totalSteps?: number;
            }}
          />
        )}

        {/* I7 / B11: Fixed warning row above the answer whenever every completed
            tool call in the turn printed nothing and the model still wrote text. */}
        {isAssistant &&
          !wasStoppedByUser &&
          Boolean(textContent && textContent.trim().length > 0) &&
          Array.isArray(message.metadata?.toolCalls) &&
          turnToolsPrintedNothing(message.metadata.toolCalls as ToolCall[]) && (
            <div
              role="status"
              aria-live="polite"
              data-testid="tool-printed-nothing-notice"
              className="mb-2.5 rounded-md px-3 py-2 text-xs leading-relaxed"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--c-warning, #f59e0b) 35%, transparent)',
                color: 'var(--c-text-primary)',
              }}
            >
              {t('chat:toolApproval.printedNothingNotice')}
            </div>
          )}

        {/* B40: Fixed Air-gapped notice row rendered by the app itself above the
            answer whenever Air-gapped mode withheld network/execution tools for
            a turn asking to use them — independent of model wording. */}
        {isAssistant &&
          !wasStoppedByUser &&
          (((message.metadata?.routing as { air_gapped_tools_withheld?: boolean } | undefined)
            ?.air_gapped_tools_withheld === true) ||
            (message.metadata as Record<string, unknown> | null)?.air_gapped_tools_withheld === true) && (
            <div
              role="status"
              aria-live="polite"
              data-testid="air-gapped-tools-withheld-notice"
              className="mb-2.5 rounded-md px-3 py-2 text-xs leading-relaxed"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--c-warning, #f59e0b) 35%, transparent)',
                color: 'var(--c-text-primary)',
              }}
            >
              {t('chat:airGapped.toolsWithheldNotice')}
            </div>
          )}

        {/* R1(b): Fixed app-side notice row above the answer whenever the
            agentic WebSearch tool failed on this turn (and no retry succeeded),
            so the reader knows the answer below is from model memory.
            U8: Suppress when the turn failed/interrupted on an error card
            (with Retry), where there is no model-memory answer. */}
        {isAssistant &&
          !wasStoppedByUser &&
          !isError &&
          !isFailed &&
          (message.metadata as Record<string, unknown> | null)?.interrupted !== true &&
          Array.isArray(message.metadata?.toolCalls) &&
          (() => {
            const reason = failedWebSearchToolReason(
              message.metadata.toolCalls as ToolCall[],
            );
            if (reason === null) return null;
            return (
              <div
                role="status"
                aria-live="polite"
                data-testid="web-search-tool-failed-notice"
                className="mb-2.5 rounded-md px-3 py-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--c-warning, #f59e0b) 35%, transparent)',
                  color: 'var(--c-text-primary)',
                }}
              >
                {t('chat:webSearch.toolFailedNotice', { reason })}
              </div>
            );
          })()}

        {/* P1(a) + BB4: Fixed app-side "No code was run" notice above the
            answer whenever (1) Tools were off on a turn that asked to run/compute
            code (with a "Run with Tools" action button), OR (2) Tools were ON for
            this completed turn, the assistant returned a code block or code
            artifact, and zero tool calls were executed. */}
        {isAssistant &&
          !wasStoppedByUser &&
          (() => {
            const meta = message.metadata as Record<string, unknown> | null | undefined;
            const toolsOffForExecution =
              (meta?.routing as { tools_off_for_execution?: boolean } | undefined)
                ?.tools_off_for_execution === true ||
              meta?.tools_off_for_execution === true;
            const toolsEnabledOnTurn =
              meta?.toolsEnabled === true || meta?.tools_enabled === true;
            const hasToolCalls =
              Array.isArray(meta?.toolCalls) && meta.toolCalls.length > 0;
            const hasCodeFence =
              /(?:^|\n)[ \t]*(?:```|~~~)/.test(textContent) ||
              /(?:^|\n)[ \t]*(?:```|~~~)/.test(rawTextContent);
            const hasCodeArtifact =
              Array.isArray(meta?.artifacts) &&
              (meta.artifacts as Array<{ type?: string }>).some(
                (a) => a?.type === 'code',
              );
            const toolsOnCodeNotRun =
              !isStreaming &&
              !isError &&
              !isFailed &&
              meta?.interrupted !== true &&
              !meta?.research &&
              !meta?.build &&
              !meta?.codegen &&
              toolsEnabledOnTurn &&
              !hasToolCalls &&
              (hasCodeFence || hasCodeArtifact);

            if (!toolsOffForExecution && !toolsOnCodeNotRun) return null;

            return (
              <div
                role="status"
                aria-live="polite"
                data-testid="code-not-run-notice"
                className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md px-3 py-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--c-warning, #f59e0b) 35%, transparent)',
                  color: 'var(--c-text-primary)',
                }}
              >
                <span>
                  <strong>{t('chat:toolApproval.codeNotRunTitle')}</strong>{' '}
                  {t('chat:toolApproval.codeNotRunBody')}
                </span>
                {toolsOffForExecution && (
                  <button
                    type="button"
                    disabled={isStreaming}
                    onClick={handleRunWithTools}
                    data-testid="run-with-tools-button"
                    className="shrink-0 cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--c-accent)',
                      color: 'var(--c-bg-primary)',
                    }}
                  >
                    {t('chat:toolApproval.runWithTools')}
                  </button>
                )}
              </div>
            );
          })()}

        {/* Message content (or inline editor when editing) */}
        {/* Hide text content for completed research — the report is in the panel */}
        {(() => {
          const researchMeta = message.metadata?.research as Record<string, unknown> | undefined;
          const isResearchComplete = researchMeta?.phase === 'complete';
          const hasNoTextContent = !textContent || textContent.trim().length === 0;
          const hasThinking = typeof message.metadata?.thinking === 'string' && message.metadata.thinking.length > 0;

          if (isEditing && isUser) {
            return (
              <InlineMessageEditor
                messageId={message.id}
                initialContent={rawTextContent}
                onSave={handleEditSave}
                onCancel={handleEditCancel}
              />
            );
          }

          // Don't render text block for completed research with no/empty content
          if (isAssistant && isResearchComplete && hasNoTextContent && !isStreaming) {
            return null;
          }

          // Phase-aware typing indicator: bouncing dots + rotating label that
          // tells the user what's actually happening during the pre-first-token
          // wait. With rolling-memory enabled this window is ~10-15s while
          // semantic retrieval + summary stitching run server-side; without a
          // label the user sees a silent dot animation and has no signal that
          // work is actually progressing. See StreamingPhaseIndicator for
          // the phase timeline.
          if (isAssistant && isStreaming && hasNoTextContent && !hasThinking) {
            return <StreamingPhaseIndicator />;
          }

          const hasNonTextCard =
            !!message.metadata?.research ||
            !!message.metadata?.build ||
            !!message.metadata?.codegen ||
            !!message.metadata?.imagegen ||
            (Array.isArray(message.metadata?.artifacts) && message.metadata.artifacts.length > 0);
          const isInterrupted = (message.metadata as Record<string, unknown> | null)?.interrupted === true;
          if (
            isAssistant &&
            !isStreaming &&
            hasNoTextContent &&
            !hasThinking &&
            !hasNonTextCard &&
            !wasStoppedByUser &&
            !isInterrupted
          ) {
            return (
              <div
                role="status"
                aria-live="polite"
                data-testid="empty-reply-notice"
                className="rounded-md px-3 py-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--c-text-secondary) 10%, transparent)',
                  color: 'var(--c-text-secondary)',
                }}
              >
                {t('chat:emptyReply.notice')}
              </div>
            );
          }

          const isSpeculativeStreaming = isStreaming && isSpeculative;
          return (
            <div
              className={`rigrun-bubble-content text-sm leading-relaxed ${isSpeculativeStreaming ? 'speculative-text' : ''}`}
              // FINISH.md P3-1953 -- THE HALF NO CHARACTER FILTER CAN FIX.
              //
              // [[P0-1681]] deletes U+202A-U+202E and U+2066-U+2069, which stops
              // an attacker OVERRIDING direction. It does nothing about
              // reordering caused by the text's OWN strong characters, because
              // that is correct rendering of correct text -- and with no `dir`
              // anywhere above it, every message inherited the document's LTR
              // base direction. An Arabic reply then had its neutrals resolved
              // against the wrong base: trailing punctuation, digits and
              // bracketed spans move to the end a reader is not looking at.
              // The product ships an Arabic locale, so this is an everyday
              // rendering question before it is a security one.
              //
              // `dir="auto"` gives this message its own base direction, taken
              // from its own first strong character. `unicode-bidi: isolate`
              // is what makes that bounded: without it the run is reordered
              // against the surrounding paragraph context, so one message could
              // still change how the neutrals at the edge of the next one read.
              // The pair is the renderer-side answer the row asks for; it is
              // NOT a substitute for the filter, and neither is a substitute
              // for the other.
              dir="auto"
              style={{
                color: 'var(--c-text-primary)',
                wordBreak: 'break-word',
                overflowWrap: 'break-word',
                unicodeBidi: 'isolate',
              }}
            >
              <MarkdownRenderer
                content={textContent}
                isStreaming={isStreaming}
                renderBudgetMs={isStreaming ? 16 : 32}
                citationSources={
                  isAssistant && message.metadata?.research
                    ? useResearchStore.getState().sources
                    : undefined
                }
                citationDisplayMode={
                  isAssistant && message.metadata?.research ? 'chip' : undefined
                }
              />
              {isStreaming && (
                <span
                  className="streaming-cursor ml-0.5 inline-block h-[1.1em] w-[2px] align-text-bottom"
                  style={{ backgroundColor: isSpeculativeStreaming ? 'var(--c-text-secondary)' : 'var(--c-accent)' }}
                  aria-hidden="true"
                />
              )}
            </div>
          );
        })()}

        {/* T13-4: Artifact detection chips (code blocks, LaTeX, tables) */}
        {isAssistant && !isStreaming && textContent.length > 0 && (
          <ArtifactRenderer content={textContent} />
        )}

        {/* Polish wave 5b: "Generation interrupted" indicator for messages
            that were streamed partially before the SSE drop. Preserves the
            partial text the user already saw, surfaces the failure mode
            without hiding the content, and offers a Retry control inline.
            Detected via metadata.interrupted set in useSendMessage.onError.

            FINISH.md P3-62 widened the condition to the user's own Stop
            (`status: 'cancelled'`), which reached this file and was read by
            nothing. The two are drawn by one block because they are one fact
            to the reader — the text above stops early — but they are NOT one
            event, so the sentence and the colour differ: danger red and
            "interrupted" for something that broke, a neutral border for
            something the user did on purpose. Calling a deliberate Stop a
            failure would be a new lie in place of the old silence. */}
        {isAssistant && !isStreaming &&
          (wasStoppedByUser ||
            (textContent.length > 0 &&
              (message.metadata as Record<string, unknown> | null)?.interrupted === true)) && (
          <div
            className="mt-2 flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs"
            role="status"
            aria-live="polite"
            data-testid={wasStoppedByUser ? 'reply-stopped-notice' : 'reply-interrupted-notice'}
            style={
              wasStoppedByUser
                ? {
                    backgroundColor: 'color-mix(in srgb, var(--c-text-secondary) 10%, transparent)',
                    color: 'var(--c-text-secondary)',
                  }
                : {
                    backgroundColor: 'color-mix(in srgb, var(--c-danger, #ef4444) 12%, transparent)',
                    color: 'var(--c-danger, #ef4444)',
                  }
            }
          >
            <svg
              className="h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="10" />
              {wasStoppedByUser ? (
                // A stop square, not an alert glyph: the icon is read before
                // the sentence and an exclamation mark says "something went
                // wrong" about an action the user took on purpose.
                <rect x="9" y="9" width="6" height="6" rx="1" />
              ) : (
                <>
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </>
              )}
            </svg>
            <span className="flex-1">
              {/* `chat:incomplete.stopped.title` rather than a new English
                  sentence. P0-215 already owns one phrasing of this exact
                  fact — "You stopped this answer." — translated into every
                  locale the app ships, for the case where the SERVER reports
                  the stop as a finish reason. A user Stop is the same event
                  arriving by the other route, so it gets the same words. Two
                  sentences for one fact is how a product ends up saying it
                  differently in English and identically in Arabic, and adding
                  a second key here would also have grown this file's i18n
                  debt for something already written down.

                  The interrupted branch keeps its literal: it is one of this
                  file's eight recorded strings, and converting it would drop
                  the count, which the gate refuses for the same reason it
                  refuses growth. */}
              {wasStoppedByUser
                ? stoppedEmpty
                  ? t('chat:incomplete.stoppedEmpty.title')
                  : t('chat:incomplete.stopped.title')
                : 'Generation interrupted. The partial response above is preserved.'}
              {!wasStoppedByUser && interruptedReason && (
                <span className="mt-0.5 block break-words opacity-80">
                  {interruptedReason}
                </span>
              )}
              {interruptedWhen && (
                <span className="mt-0.5 block opacity-60">{interruptedWhen}</span>
              )}
            </span>
            {/* Not offered on a user Stop. "Retry" in danger red is a remedy
                for a fault, and there is no fault: the user asked for this.
                The completed footer's Regenerate is the control that fits, and
                it is already on screen — a second, louder one beside a notice
                saying "you did this" invites the user to undo their own
                decision by reflex. */}
            {onRetry && !wasStoppedByUser && (
              <button
                type="button"
                onClick={() => onRetry?.(message.id)}
                className="shrink-0 rounded px-2 py-0.5 text-xs font-medium transition-colors"
                style={{
                  backgroundColor: 'var(--c-danger, #ef4444)',
                  color: 'var(--c-bg-primary)',
                }}
              >
                Retry
              </button>
            )}
          </div>
        )}

        {/* P0-215: a cut-off answer says it was cut off, and where the product
            can continue it, offers that.

            Suppressed while the interrupted badge is up: an interrupted stream
            is already told about, with its own cause and its own Retry, and two
            notices about one broken turn is the duplication this row exists to
            avoid — the same argument as standing down for P0-210's in-band
            marker, which `describeIncompleteAnswer` handles itself. */}
        {/* FINISH.md P0-1642 — the web search this turn asked for did not
            happen, and the text above is therefore the model's own recall.

            This is the half that was missing. The server knew (it logged the
            refused proxy connection), the composer badge stayed lit, and the
            user read a confident uncited answer as a searched one. A capability
            that fails has to say so on the turn it failed, in the place the
            answer is read — not in a log file, and not in a toast that is gone
            before the answer finishes streaming.

            Rendered while streaming as well as after it: the status arrives
            BEFORE the first token, and the whole point is that the reader knows
            what they are reading while they read it. */}
        {isAssistant && webSearchProvenance !== null && (
          <div
            className="mt-2 flex items-start gap-2 rounded-md px-2.5 py-1.5 text-xs"
            role="status"
            aria-live="polite"
            data-testid="web-search-provenance"
            data-status={webSearchProvenance.status}
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-warning, #e0a852) 14%, transparent)',
              color: 'var(--c-text-primary)',
            }}
          >
            <svg
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--c-warning, #e0a852)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="4.9" y1="4.9" x2="19.1" y2="19.1" />
            </svg>
            <span className="flex-1">
              <span className="font-medium">
                {webSearchProvenance.status === 'error' &&
                  t('chat:webSearch.provenance.error.title')}
                {webSearchProvenance.status === 'empty' &&
                  t('chat:webSearch.provenance.empty.title')}
                {webSearchProvenance.status === 'blocked' &&
                  t('chat:webSearch.provenance.blocked.title')}
                {webSearchProvenance.status === 'skipped' &&
                  t('chat:webSearch.provenance.skipped.title')}
              </span>
              <span className="mt-0.5 block opacity-80">
                {webSearchProvenance.status === 'error' &&
                  t('chat:webSearch.provenance.error.detail')}
                {webSearchProvenance.status === 'empty' &&
                  t('chat:webSearch.provenance.empty.detail')}
                {webSearchProvenance.status === 'blocked' &&
                  t('chat:webSearch.provenance.blocked.detail')}
                {webSearchProvenance.status === 'skipped' &&
                  t('chat:webSearch.provenance.skipped.detail')}
              </span>
              {/* The transport error verbatim. It is machine output, so it is
                  labelled as reported rather than presented as our sentence —
                  "proxyconnect tcp: ... refused" is the difference between a
                  user who can fix their proxy and one who cannot. */}
              {webSearchProvenance.detail !== null && (
                <span className="mt-0.5 block font-mono text-[10px] opacity-60">
                  {t('chat:webSearch.provenance.detailLabel', {
                    detail: webSearchProvenance.detail,
                  })}
                </span>
              )}
            </span>
            {/* Only 'error' gets an offer. Retrying a policy refusal, a
                declined query or an empty result set reaches the same answer,
                and a control that cannot work is the P0-1646 defect. */}
            {webSearchProvenance.offer === 'regenerate' && !isStreaming && (
              <button
                type="button"
                onClick={handleRegenerate}
                className="shrink-0 rounded px-2 py-0.5 text-xs font-medium transition-colors"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
              >
                {t('chat:webSearch.provenance.action.regenerate')}
              </button>
            )}
          </div>
        )}

        {/* `&& !wasStoppedByUser` added with FINISH.md P3-62, under this
            block's own existing rule. The stop badge above now fires on
            `status: 'cancelled'`, and a turn where the server ALSO reported a
            stop finish reason would otherwise draw two notices about one
            event — the duplication this suppression was written to avoid. */}
        {isAssistant && !isStreaming && incompleteAnswer !== null && !wasStoppedByUser &&
          (message.metadata as Record<string, unknown> | null)?.interrupted !== true && (
          <div
            className="mt-2 flex items-start gap-2 rounded-md px-2.5 py-1.5 text-xs"
            role="status"
            aria-live="polite"
            // Named, because P0-215's test asked for it as
            // `[role="status"][aria-live="polite"]` -- the FIRST such element on
            // the surface. A fine proxy while this was the only polite region in
            // a bubble; it silently stopped being one when the copy announcement
            // (10.7) was added. A test should be able to name what it means.
            data-testid="reply-truncated-notice"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-warning, #e0a852) 14%, transparent)',
              color: 'var(--c-text-primary)',
            }}
          >
            <svg
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--c-warning, #e0a852)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 9v4" />
              <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
              <path d="M12 17h.01" />
            </svg>
            <span className="flex-1">
              <span className="font-medium">
                {incompleteAnswer.reason === 'length' && t('chat:incomplete.length.title')}
                {incompleteAnswer.reason === 'truncated' && t('chat:incomplete.truncated.title')}
                {incompleteAnswer.reason === 'content_filter' &&
                  t('chat:incomplete.contentFilter.title')}
                {/* P0-239: a stopped answer is now persisted, so it must say so
                    on reload — otherwise a fragment reads as a finished reply,
                    which is the defect P0-215 exists to prevent. */}
                {incompleteAnswer.reason === 'stopped' && t('chat:incomplete.stopped.title')}
              </span>
              <span className="mt-0.5 block opacity-80">
                {incompleteAnswer.reason === 'length' && t('chat:incomplete.length.detail')}
                {incompleteAnswer.reason === 'truncated' && t('chat:incomplete.truncated.detail')}
                {incompleteAnswer.reason === 'content_filter' &&
                  t('chat:incomplete.contentFilter.detail')}
                {incompleteAnswer.reason === 'stopped' && t('chat:incomplete.stopped.detail')}
              </span>
            </span>
            {incompleteAnswer.offer === 'continue' && (
              <button
                type="button"
                onClick={handleContinue}
                className="shrink-0 rounded px-2 py-0.5 text-xs font-medium transition-colors"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
              >
                {t('chat:incomplete.action.continue')}
              </button>
            )}
            {incompleteAnswer.offer === 'regenerate' && (
              <button
                type="button"
                onClick={handleRegenerate}
                className="shrink-0 rounded px-2 py-0.5 text-xs font-medium transition-colors"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
              >
                {t('chat:incomplete.action.regenerate')}
              </button>
            )}
          </div>
        )}

        {/* Agentic progress indicator (shown below streaming content) */}
        {isAssistant && isStreaming && (
          <AgenticProgress onCancel={cancel} />
        )}

        {/* Metadata footer (assistant messages, non-streaming, non-editing) */}
        {isAssistant && !isStreaming && (
          <MetadataFooter
            tier={message.tier}
            tokenCount={
              (message.tokens_input ?? 0) + (message.tokens_output ?? 0) || null
            }
            cost={message.cost}
            model={message.model}
            ttftMs={
              typeof (message.metadata as Record<string, unknown> | null)?.ttftMs === 'number'
                ? ((message.metadata as Record<string, unknown>).ttftMs as number)
                : null
            }
            tokensPerSec={
              typeof (message.metadata as Record<string, unknown> | null)?.tokensPerSec === 'number'
                ? ((message.metadata as Record<string, unknown>).tokensPerSec as number)
                : null
            }
            routing={routingFromMetadata(message.metadata)}
          />
        )}

{/* Inline action bar — hover-only for user messages, always visible for assistant */}
        {!isStreaming && !isEditing && (
          <div className={isUser ? 'opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100' : undefined}>
            <MessageActionBar
              messageId={message.id}
              content={textContent}
              role={message.role as 'user' | 'assistant' | 'system'}
              createdAt={message.created_at}
              onEditStart={isUser ? handleEditStart : undefined}
              onRegenerate={isAssistant ? handleRegenerate : isUser ? handleUserRetry : undefined}
              regenerateOnly={stoppedEmpty}
              extraActions={
                // P1-5: on-demand hallucination check. The analysis costs
                // several extra model calls, so it never runs unless asked.
                // Owner, 2026-09-23: it sits in the toolbar with the other
                // per-message controls rather than on a line of its own.
                isAssistant && !isError ? (
                  <ConfidenceCheck
                    messageId={message.id}
                    model={message.model}
                    conversationId={conversationId}
                  />
                ) : undefined
              }
            />
          </div>
        )}

      </div>
    </div>
  );

  // Wrap in BranchNavigator when conversation context is available.
  // The navigator only shows controls when multiple same-role siblings exist
  // (e.g. after editing a user message or regenerating an assistant reply).
  if (conversationId) {
    return (
      <BranchNavigator messageId={message.id} conversationId={conversationId}>
        {bubble}
      </BranchNavigator>
    );
  }

  return bubble;
});

// ---------------------------------------------------------------------------
// File attachment helpers
// ---------------------------------------------------------------------------

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileTypeIcon({ mimeType }: { mimeType: string }) {
  // Simple document icon (paperclip-style)
  if (mimeType.startsWith('image/')) {
    return (
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="var(--c-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
        <circle cx="8.5" cy="8.5" r="1.5" />
        <polyline points="21,15 16,10 5,21" />
      </svg>
    );
  }
  // Default file icon
  return (
    <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="var(--c-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14,2 14,8 20,8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Markdown + cursor styles (scoped to message bubbles)
// ---------------------------------------------------------------------------

const markdownStyles = `
@keyframes streaming-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0; }
}
.streaming-cursor {
  animation: streaming-blink 1s step-end infinite;
}

/* Scoped markdown styles for message bubbles */
.rigrun-bubble-content .rigrun-markdown-renderer {
  /* Paragraphs */
  & p { margin: 0.25em 0; }
  & p:first-child { margin-top: 0; }
  & p:last-child { margin-bottom: 0; }

  /* Headings */
  & h1, & h2, & h3, & h4, & h5, & h6 {
    font-weight: 600;
    margin: 0.75em 0 0.25em;
    color: var(--c-text-primary);
  }
  & h1 { font-size: 1.25em; }
  & h2 { font-size: 1.125em; }
  & h3 { font-size: 1em; }

  /* Links */
  & a {
    color: var(--c-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  & a:hover { color: var(--c-accent-hover); }

  /* Inline code */
  & code:not(pre code) {
    background-color: var(--c-bg-surface);
    border: 1px solid var(--c-bg-hover);
    border-radius: 4px;
    padding: 0.1em 0.35em;
    font-size: 0.85em;
    font-family: 'JetBrains Mono', 'Fira Code', monospace;
    color: var(--c-text-primary);
  }

  /* Code blocks (handled by CodeBlock component) */
  & pre {
    margin: 0.5em 0;
    border-radius: 8px;
    overflow: hidden;
  }

  /* Lists */
  & ul, & ol {
    margin: 0.25em 0;
    padding-left: 1.5em;
  }
  & ul { list-style-type: disc; }
  & ol { list-style-type: decimal; }
  & li { margin: 0.15em 0; }
  & li > ul, & li > ol { margin: 0.1em 0; }

  /* Blockquotes */
  & blockquote {
    border-left: 3px solid var(--c-accent);
    padding: 0.25em 0 0.25em 1em;
    margin: 0.5em 0;
    color: var(--c-text-secondary);
    background-color: color-mix(in srgb, var(--c-accent) 10%, transparent);
    border-radius: 0 4px 4px 0;
  }

  /* Tables (BB9: never split column headers or inline code mid-word;
     TableWrapper handles horizontal scroll for wide tables) */
  & table {
    border-collapse: collapse;
    margin: 0.5em 0;
    width: 100%;
    font-size: 0.875em;
  }
  & th, & td {
    border: 1px solid var(--c-bg-hover);
    padding: 0.4em 0.75em;
    text-align: left;
    word-break: normal;
    overflow-wrap: break-word;
  }
  & th {
    background-color: var(--c-bg-surface);
    font-weight: 600;
    color: var(--c-text-secondary);
    white-space: nowrap;
    overflow-wrap: normal;
  }
  & th code, & td code {
    white-space: nowrap;
  }
  & tr:nth-child(even) td {
    background-color: color-mix(in srgb, var(--c-bg-surface) 50%, transparent);
  }

  /* Horizontal rule */
  & hr {
    border: none;
    border-top: 1px solid var(--c-bg-hover);
    margin: 0.75em 0;
  }

  /* Strong / emphasis */
  & strong { font-weight: 600; color: var(--c-text-primary); }
  & em { font-style: italic; }

  /* Strikethrough */
  & del { text-decoration: line-through; color: var(--c-text-secondary); }

  /* Math blocks */
  & .katex-display {
    margin: 0.5em 0;
    padding: 0.5em;
    background-color: color-mix(in srgb, var(--c-bg-surface) 50%, transparent);
    border-radius: 6px;
    overflow-x: auto;
  }
}
`;

