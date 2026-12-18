// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { restoreDraft } from '@/features/chat/composer-draft';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getBackendUrlAsync, getBackendUrl, apiFetch, getToken } from '@/lib/api';
import { useConversationStore, updateMessagesForConv, getMessagesForConv } from '@/stores/conversationStore';
import {
  cachedReadiness,
  chatErrorEnvelope,
  probeModelReadiness,
} from '@/features/chat/model-readiness';
import { useStreamingChat, streamErrorRefusal } from '@/features/chat/useStreamingChat';
import { conversationVisiblePath } from '@/features/chat/visible-path';
// P0-239: the one finish reason this client writes itself, when the user stops.
import { STOPPED_BY_USER_FINISH_REASON } from '@/features/chat/incomplete-answer';
import { stripInternalReasoningMarkup } from '@/lib/artifact-markers';
// SSE-AUTH FIX: useAuth removed — see getToken() usage below
import { getActivePath, ingestMessages } from '@rigrun/chat-engine';
// FINISH.md P0-1681. The first sanitize import under hooks/ or features/chat/.
import { sanitizeMessageText } from '@rigrun/shared/sanitize';
import type { Message, MessageContent } from '@rigrun/chat-engine';
import type { ChatMessage, ModelUpgradeInfo, RoutingInfo, SendMetadata, ThinkingMetadata } from '@/features/chat/types';
import {
  useResearchStore,
  type ResearchStartEvent,
  type ResearchPlanEvent,
  type ResearchProgressEvent,
  type ResearchCompleteEvent,
  type ResearchReportEvent,
  type ResearchWaveStartEvent,
  type ResearchWaveCompleteEvent,
  type ResearchStrategy,
  type SourceCredibility,
  type FollowUpQuestion,
} from '@/stores/researchStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useCodegenStore, parseCodegenIsolation } from '@/stores/codegenStore';
import { useToolsStore } from '@/stores/toolsStore';
import { useArtifactStore } from '@/stores/artifactStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useSkillsStore } from '@/stores/skillsStore';
import { reportUnhandledSSEEvent } from '@rigrun/network';
import type {
  ImagegenStartEvent,
  ImagegenProgressEvent,
  ImagegenCompleteEvent,
  ImagegenErrorEvent,
  WebSearchStatusEvent,
  MemoryUsedEvent,
} from '@rigrun/network';
import { resolveModel } from '@/features/chat/components/model-selector';
import { useModelStore } from '@/stores/modelStore';
import { readEffort, readAgentIterations } from '@/lib/effort-prefs';
import { useProjectStore } from '@/stores/projectStore';

// ---------------------------------------------------------------------------
// useSendMessage
//
// Orchestrates the full send-message flow:
//   1. Optimistically add the user message to the conversation store.
//   2. Open an SSE stream to the backend for the assistant reply.
//   3. As content_delta events arrive, update a streaming message in the store.
//   4. On content_stop, finalize the message with token counts and cost.
//   5. On error, mark the message as failed.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Dynamic streaming API base URL (DC-04)
//
// useStreamingChat appends "/v1/chat/completions" to this value.
// In Electron, we read the backend URL from the preference store first,
// falling back to http://localhost:8787.
// In browser / Next.js dev, /api is proxied to the backend.
// ---------------------------------------------------------------------------

/**
 * Synchronous fallback used until the async preference read resolves.
 *
 * FINISH.md P0-205. This was `typeof window !== 'undefined' ? 'http://localhost:8787'
 * : '/api'` -- a rule INVERTED relative to the one lib/api.ts exists to enforce.
 * api.ts decides by environment (`isElectron() ? DEFAULT_BACKEND_URL :
 * SAME_ORIGIN`) precisely because P0-61 found that an absolute default leaking
 * into browser mode silently connected a dev UI to the developer's production
 * backend. `typeof window !== 'undefined'` is true in EVERY browser, so this
 * constant handed the browser back the exact default P0-61 removed -- and it is
 * not decorative: it seeds `apiUrl` state, and `getBackendUrlAsync()` only
 * replaces it after a promise resolves. A message sent inside that window
 * POSTed the user's conversation to whatever holds 8787.
 *
 * `getBackendUrl()` is that one rule, read synchronously: the browser override
 * from localStorage if there is one (seeded synchronously at module load for
 * this reason), the Electron default inside Electron, and SAME_ORIGIN ('')
 * otherwise -- which makes the append at the call sites `/v1/chat/completions`,
 * a relative path next.config.mjs's `/v1/:path*` rewrite routes to whichever
 * backend the dev server was pointed at. That rewrite block's own header states
 * the rule this line broke: "Silently reaching the default backend is the
 * behaviour that has to stay impossible."
 *
 * Note this is now evaluated per hook instance (see the `useState` initialiser)
 * rather than frozen at module load, because the override can be written after
 * this module is imported.
 */
function defaultApiUrl(): string {
  return getBackendUrl();
}

// ---------------------------------------------------------------------------
// Auto-title generation
//
// After the first assistant response in a conversation, fire a lightweight
// non-streaming LLM call to generate a concise title from the user's message
// and the assistant's reply.  Updates the conversation store + backend.
// ---------------------------------------------------------------------------

/** Conversations with these titles have never been renamed or given a fallback title. */
const UNTOUCHED_TITLE_RE = /^(New (conversation|Chat)|Untitled)$/i;

/**
 * BB8: Track provisional titles set immediately from the first words of the
 * user's question so auto-titling and Research report titles can upgrade them
 * without ever overwriting a manual rename by the user.
 */
const provisionalTitles = new Map<string, string>();

const PROVISIONAL_TITLE_MAX_CHARS = 56;

/**
 * Derive a clean single-line provisional title from the opening words of the
 * user's first question (BB8). Strips markdown links/formatting, collapses
 * whitespace, and breaks cleanly on a word boundary when truncated.
 */
export function buildProvisionalTitle(userMessage: string): string {
  const cleaned = userMessage
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*\-\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= PROVISIONAL_TITLE_MAX_CHARS) return cleaned;
  const slice = cleaned.slice(0, PROVISIONAL_TITLE_MAX_CHARS);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= 20 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}\u2026`;
}

/** Record that `convId` currently carries a provisional title set at creation. */
export function markProvisionalTitle(convId: string, title: string): void {
  if (convId && title) {
    provisionalTitles.set(convId, title);
  }
}

/**
 * Immediately apply a provisional title to an untouched conversation (BB8) in
 * local store state (for <50ms header/sidebar feedback) and persist via PATCH.
 */
export function applyProvisionalTitleIfUntouched(convId: string, userMessage: string): string | null {
  const state = useConversationStore.getState();
  const current =
    state.conversations.find((c) => c.id === convId) ??
    (state.activeConversation?.id === convId ? state.activeConversation : null);
  if (!current || !UNTOUCHED_TITLE_RE.test(current.title)) {
    return null;
  }
  const provisional = buildProvisionalTitle(userMessage);
  if (!provisional) return null;

  provisionalTitles.set(convId, provisional);
  // Optimistically update header & sidebar synchronously so a slow local model
  // or multi-minute Research run never sits on "New conversation".
  useConversationStore.setState((s) => ({
    conversations: s.conversations.map((c) =>
      c.id === convId ? { ...c, title: provisional } : c,
    ),
    activeConversation:
      s.activeConversation?.id === convId
        ? { ...s.activeConversation, title: provisional }
        : s.activeConversation,
  }));
  // Persist to backend best-effort without letting a late PATCH response
  // overwrite a newer manual rename in Zustand state.
  void apiFetch(`/conversations/${convId}`, {
    method: 'PATCH',
    body: JSON.stringify({ title: provisional }),
  }).catch(() => {});
  return provisional;
}

function isProvisionalTitleForConv(convId: string, title: string): boolean {
  return provisionalTitles.get(convId) === title;
}

function canUpgradeAutoTitle(convId: string): boolean {
  const state = useConversationStore.getState();
  const convs = state.conversations;
  const current = Array.isArray(convs)
    ? (convs.find((c) => c.id === convId) ??
      (state.activeConversation?.id === convId ? state.activeConversation : undefined))
    : undefined;
  if (!current) return true;
  return (
    UNTOUCHED_TITLE_RE.test(current.title) ||
    isProvisionalTitleForConv(convId, current.title) ||
    current.title.endsWith('...')
  );
}

function canWriteFallbackTitle(convId: string): boolean {
  const convs = useConversationStore.getState().conversations;
  if (!Array.isArray(convs)) return true;
  const current = convs.find((c) => c.id === convId);
  return !current || UNTOUCHED_TITLE_RE.test(current.title);
}

function buildFallbackTitle(userMessage: string): string {
  const plain = userMessage.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
  return plain.slice(0, 60).trim() + '...';
}

/**
 * Generate a short conversation title using a fast local model call.
 * Runs in the background — failures are silently ignored.
 *
 * Exported for the test that pins its classification header (FINISH.md
 * P0-94). There is no user-facing control to drive: this call has no button,
 * no toggle and no visible result beyond a title appearing in the sidebar, so
 * the function IS the entry point.
 */
export async function generateAutoTitle(
  convId: string,
  userMessage: string,
  assistantReply: string,
  apiBaseUrl: string,
  authToken?: string | null,
  activeModel?: string,
  classification?: string | null,
): Promise<void> {
  // Truncate inputs to keep the request small.
  // Strip <codegen> blocks and code fences from the assistant reply so the
  // title model sees clean prose instead of Python code.
  const userSnippet = userMessage.slice(0, 200);
  let assistantClean = assistantReply
    .replace(/<codegen>[\s\S]*?<\/codegen>/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .trim();
  const assistantSnippet = assistantClean.slice(0, 300);

  const titlePrompt = [
    {
      role: 'system' as const,
      content:
        'You are a title generator. Output ONLY a short title (3-7 words) that summarizes this conversation. ' +
        'No explanation, no code, no quotes, no punctuation at the end. Just the title words.',
    },
    {
      role: 'user' as const,
      content: `User asked: ${userSnippet}\n\nAssistant replied: ${assistantSnippet}\n\nTitle:`,
    },
  ];

  // Resolve UI composite IDs (e.g. local/qwen2.5:7b) to backend model IDs, or
  // fall back to the server's reported default model ('auto' if unknown).
  const rawTitleModel = activeModel
    ? resolveModel(activeModel).backendId
    : (useModelStore.getState().servedModel ?? 'auto');
  const titleModel = rawTitleModel.startsWith('local/')
    ? rawTitleModel.slice('local/'.length)
    : rawTitleModel;

  try {
    const titleHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) {
      titleHeaders['Authorization'] = `Bearer ${authToken}`;
    }
    // FINISH.md P0-94. This call is DERIVED FROM the user's message, so it
    // carries whatever that message carried — and it used to arrive with no
    // marking at all, which the backend logged as
    // `ROUTE_DECISION | model=auto tier=GPT-4o classification=UNCLASSIFIED`
    // immediately after refusing the very same content for cloud routing.
    // Cloud happened to be unconfigured, so nothing left the machine; the
    // classification was still being dropped on the way.
    //
    // Set when known, omitted when not. NOT defaulted to UNCLASSIFIED: an
    // absent header is a caller that did not say, which the server already
    // documents as UNCLASSIFIED, while a present one is a claim — and a
    // fabricated claim is P0-99 (FOUO stamped CONFIDENTIAL) by another route.
    if (classification) {
      titleHeaders['X-Classification'] = classification;
    }
    const res = await fetch(`${apiBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: titleHeaders,
      body: JSON.stringify({
        model: titleModel,
        messages: titlePrompt,
        stream: false,
        max_tokens: 20,
      }),
      // Extended timeout — model swaps can take 15-20s on first load
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      if (process.env.NODE_ENV === 'development') {
        console.warn(`[AUTO_TITLE] API returned ${res.status} for conv ${convId}`);
      }
      // Fallback: write truncated first user message only when the title is
      // still an untouched placeholder; never overwrite an existing fallback.
      if (canWriteFallbackTitle(convId)) {
        const fallbackTitle = buildFallbackTitle(userMessage);
        if (fallbackTitle.length >= 5) {
          await useConversationStore.getState().updateConversation(convId, { title: fallbackTitle });
        }
      }
      return;
    }
    const json = await res.json();
    const raw: string = json?.choices?.[0]?.message?.content ?? '';
    // Clean up: strip quotes, trailing punctuation
    const title = raw.replace(/^["'\s]+|["'\s.!]+$/g, '').trim();
    if (!title || title.length < 2 || title.length > 80) {
      if (process.env.NODE_ENV === 'development') {
        console.warn(`[AUTO_TITLE] Bad title for conv ${convId}: "${raw}"`);
      }
      return;
    }

    // Update in conversation store + backend unless the user manually renamed
    // the conversation while title generation was in flight.
    if (!canUpgradeAutoTitle(convId)) {
      provisionalTitles.delete(convId);
      return;
    }
    provisionalTitles.delete(convId);
    await useConversationStore.getState().updateConversation(convId, { title });
  } catch (err) {
    // Auto-title is best-effort — never block the user
    if (process.env.NODE_ENV === 'development') {
      console.warn('[AUTO_TITLE] Failed:', err);
    }
    try {
      if (canWriteFallbackTitle(convId)) {
        const fallbackTitle = buildFallbackTitle(userMessage);
        if (fallbackTitle.length >= 5) {
          await useConversationStore.getState().updateConversation(convId, { title: fallbackTitle });
        }
      }
    } catch { /* ignore fallback errors */ }
  }
}

// ---------------------------------------------------------------------------
// User personalization system message
//
// Reads the user's preferred nickname (callName), work role, and personal
// preferences from localStorage and returns a system-role ChatMessage that
// will be prepended to the message history. The backend's identity system
// prompt is injected first (server-side), then this personalization message
// follows, giving the LLM context about the user without modifying the
// server's canonical system prompt.
// ---------------------------------------------------------------------------

function buildPersonalizationMessage(): ChatMessage | null {
  if (typeof window === 'undefined') return null;

  const callName = localStorage.getItem('rigrun:user:callName');
  const workRole = localStorage.getItem('rigrun:user:workRole');
  const personalPreferences = localStorage.getItem('rigrun:personalPreferences');

  // Collect user-specific info. Prefix with explicit disambiguation so
  // small models don't confuse the user's profile with the AI's identity.
  const parts: string[] = [];

  if (callName) {
    parts.push(`User's name: ${callName}.`);
  }
  if (workRole) {
    parts.push(`The user works in: ${workRole}.`);
  }
  if (personalPreferences) {
    parts.push(`The user prefers: ${personalPreferences}`);
  }

  if (parts.length === 0) return null;

  return {
    id: 'personalization',
    role: 'system',
    content: 'About THE USER you are talking to (not about you the AI): ' + parts.join(' '),
    timestamp: 0,
  };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Project context message
//
// When an active project has context (custom instructions, documents),
// build a system-role ChatMessage containing the assembled project context.
// This is injected before the message history so the LLM has the project
// context available for every conversation in the project.
// ---------------------------------------------------------------------------

function buildProjectContextMessage(): ChatMessage | null {
  const { activeProjectId, getProjectContext } = useProjectStore.getState();
  if (!activeProjectId) return null;

  const context = getProjectContext(activeProjectId);
  if (!context.trim()) return null;

  return {
    id: 'project-context',
    role: 'system',
    content: context,
    timestamp: 0,
  };
}

export interface UseSendMessageReturn {
  sendMessage: (text: string, parentId?: string, fileIds?: string[], metadata?: SendMetadata) => Promise<void>;
  /** BUG-014 FIX: Stream a new assistant response for an existing user message
   *  without creating a duplicate user message. Used by the Regenerate action. */
  regenerateResponse: (parentUserMsgId: string, metadata?: SendMetadata) => Promise<void>;
  isStreaming: boolean;
  /** Whether the current stream is in speculative mode (fast model, pending real model). */
  isSpeculative: boolean;
  /** The conversation ID currently streaming, or null if idle. */
  streamingConvId: string | null;
  /** The actual model name being used during the current stream (e.g. "gemma4-30b-a3b"). */
  streamingModel: string | null;
  cancel: () => void;
  lastRoutingInfo: RoutingInfo | null;
  /** Set while a turn is running that swapped to a bigger model. */
  lastModelUpgrade: ModelUpgradeInfo | null;
  /**
   * Polish wave 4: number of messages queued behind the currently
   * streaming one. When > 0 the composer shows a small "N queued"
   * indicator so the user can see their follow-ups are pending.
   * Drained automatically as each stream completes.
   */
  queueLength: number;
  /**
   * Polish wave 5: current SSE reconnect attempt count (0 when not
   * reconnecting). UI uses this with reconnectMax to render a soft
   * "Reconnecting… (N/M)" banner instead of letting brief drops
   * surface as a hard 'Backend unreachable' error.
   */
  reconnectAttempt: number;
  reconnectMax: number;
  /**
   * What happened to web search on the most recent turn that asked for one,
   * or null when no turn this session has (FINISH.md P0-1642).
   *
   * The composer's web-search pill reads this so it can stop asserting a
   * capability that just failed. It is SESSION state and not message state
   * deliberately: the pill describes what the NEXT send will do, and the best
   * available evidence for that is what the LAST send actually did. The
   * per-message record lives in message metadata, which is what survives a
   * reload; this is the live one.
   */
  lastWebSearchStatus: WebSearchStatusEvent | null;
}

/**
 * Build the content string sent to the LLM for a stored message. Research
 * assistant messages only carry a short summary in their visible text — the
 * full report lives in metadata.research.reportMarkdown. Inline it here so
 * follow-up turns can actually read and reason over the research that was
 * carried out (otherwise the model only sees "I completed my research… click
 * the panel" and appears to have no memory of the findings).
 */
function llmContentForMessage(m: Message): string {
  const base = m.content.type === 'text' ? m.content.text : '';
  if (m.role !== 'assistant') return base;
  const research = (m.metadata as Record<string, unknown> | null | undefined)?.research as
    | { reportMarkdown?: string; title?: string }
    | undefined;
  const report = research?.reportMarkdown;
  if (!report || typeof report !== 'string') return base;
  const title = research.title ? `: ${research.title}` : '';
  return `${base}\n\n[Full research report${title} — use this to answer follow-up questions]\n\n${report}`;
}

export function useSendMessage(): UseSendMessageReturn {
  // Routing info from last response (for toast display)
  const [lastRoutingInfo, setLastRoutingInfo] = useState<RoutingInfo | null>(null);
  // Cleared when a turn finishes: it explains a WAIT, and a note that
  // outlived the wait would be describing something already on screen.
  const [lastModelUpgrade, setLastModelUpgrade] = useState<ModelUpgradeInfo | null>(null);
  // FINISH.md P0-1642. The composer pill reads this to retract itself when the
  // last search did not happen. Null until a turn has actually asked for one --
  // "no search has been attempted" and "the last search failed" must not be one
  // value, which is the same rule the Go half states for `searched`.
  const [lastWebSearchStatus, setLastWebSearchStatus] = useState<WebSearchStatusEvent | null>(null);
  // BUG: streamingConvId was previously read from ref during render (not reactive).
  // Now tracked as state so consuming components re-render when streaming starts/stops.
  const [streamingConvId, setStreamingConvId] = useState<string | null>(null);

  // DC-04: Resolve backend URL from preferences asynchronously
  const [apiUrl, setApiUrl] = useState(defaultApiUrl);
  const apiUrlRef = useRef(apiUrl);
  apiUrlRef.current = apiUrl;
  useEffect(() => {
    getBackendUrlAsync().then(setApiUrl).catch((e) => console.error('[useSendMessage] Failed to resolve backend URL, using default:', e));
  }, []);

  // F-78: Use individual selectors instead of subscribing to the entire
  // conversation store. This prevents unnecessary re-renders when unrelated
  // store fields (e.g. conversations list, searchQuery) change.
  const addMessage = useConversationStore((s) => s.addMessage);
  const activeClassification = useConversationStore(
    (s) => s.activeConversation?.classification,
  );
  // SSE-AUTH FIX: Removed useAuth() — it created a separate AuthStateMachine
  // that never received LOGIN_SUCCESS. Token is now read via getToken().
  const streamingMsgIdRef = useRef<string | null>(null);
  /** Tracks the real (backend) ID of the user message that triggered the current stream. */
  const userMsgIdRef = useRef<string | null>(null);
  /** Tracks the user's message text for auto-titling after the first response. */
  const userTextRef = useRef<string | null>(null);
  /** The classification that message was sent under, for the same reason. */
  const userClassificationRef = useRef<string | null>(null);
  /** Tracks which conversation ID is currently streaming so input is only locked for that conversation. */
  const streamingConvIdRef = useRef<string | null>(null);
  const tokenBufferRef = useRef('');
  const tokenRafRef = useRef(false);
  /** BUG-4 FIX: Generation counter to prevent stale RAFs from clearing a new stream's buffer. */
  const streamGenRef = useRef(0);
  /** Accumulated thinking content for extended thinking models. */
  const thinkingBufferRef = useRef('');
  const thinkingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * FINISH.md P0-104. The routing_info event for the stream in flight.
   *
   * A ref, not the `lastRoutingInfo` state below, because onComplete needs the
   * value SYNCHRONOUSLY at persist time and a setState from an SSE handler is
   * not guaranteed to have been applied by then. `lastRoutingInfo` still exists
   * for the override toast, which is allowed to be a render behind.
   *
   * Cleared at the end of every terminal path so a second turn cannot inherit
   * the first one's tier — attributing turn 2 to turn 1's route is the same
   * class of lie as attributing it to no route at all.
   */
  const routingInfoRef = useRef<RoutingInfo | null>(null);
  // W1: Track whether the in-flight stream is a Research turn whose completed
  // assistant message is persisted authoritatively by the server
  // (persistResearchMessage). Reset at the start of every turn and cleared on
  // terminal paths so onComplete never POSTs a duplicate sibling assistant
  // message ("2 / 2" with no report card) on top of the server's persisted one.
  const isResearchTurnRef = useRef<boolean>(false);
  const researchFailedRef = useRef<boolean>(false);
  const persistedResearchMsgIdRef = useRef<string | null>(null);
  // BB4: remember whether Tools were enabled on the active turn so a finished
  // reply with a code block/artifact and zero tool calls can render the honest
  // "No code was run" notice even after reload.
  const toolsEnabledForTurnRef = useRef<boolean>(false);

  /**
   * CHAT-H01 FIX: Include X-Classification header on all API requests.
   * This ensures the backend routing layer knows the classification level
   * of the current conversation and can enforce routing rules (e.g., CUI
   * must not be sent to cloud providers).
   */
  // Read active project ID for X-Project-Id header
  const activeProjectId = useProjectStore((s) => s.activeProjectId);

  // SSE-AUTH FIX: Build auth headers lazily via a ref-based getter so the
  // Authorization header is always read fresh from the global token accessor
  // (wired by page.tsx via setTokenAccessor). Using useMemo here would cache
  // a stale null token because this hook's useAuth() creates a separate
  // AuthStateMachine that never receives LOGIN_SUCCESS.
  const classificationRef = useRef(activeClassification);
  classificationRef.current = activeClassification;
  const projectIdRef = useRef(activeProjectId);
  projectIdRef.current = activeProjectId;

  const getAuthHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    // FINISH.md P3-168. This read `classificationRef.current ??
    // ClassificationLevel.UNCLASSIFIED` -- the exact fallback 31B forbade and
    // 32E honoured one file over, in features/orchestrator/api.ts, sitting
    // unreconciled in the chat client. 31B's rule, verbatim:
    //
    //   Omitting the header and sending a fabricated marking are not the same
    //   thing, and the second is worse.
    //
    // The server documents an absent X-Classification as UNCLASSIFIED for the
    // callers that genuinely have no conversation to read (the TUI, the CLI, a
    // scripted build). A desktop that fills the gap in with a literal converts
    // "nobody said" into "the app said UNCLASSIFIED" -- and P3-192 is the row
    // recording what that costs: a fabricated marking is indistinguishable from
    // a chosen one to every gate downstream, and 'unclassified' is the single
    // value both egress gates permit.
    //
    // Lower risk here than in the orchestrator (a chat request nearly always
    // has an active conversation) but identical in shape, and the shape is the
    // thing being fixed.
    if (classificationRef.current) {
      headers['X-Classification'] = classificationRef.current;
    }
    if (projectIdRef.current) {
      headers['X-Project-Id'] = projectIdRef.current;
    }
    return headers;
  }, []);
  // For useStreamingChat, pass a snapshot that gets refreshed every render
  const authHeaders = getAuthHeaders();

  // RESEARCH RECONCILE: research runs are durable on the server — the pipeline
  // finishes and persists its report even if the live SSE connection drops
  // (transient network blip, switching chats, long quiet digest phases). When
  // that happens we must NOT poison the message with a hard error; instead we
  // poll the conversation until the persisted report lands and splice it in.
  // This is what makes "many researches in separate chats" feel flawless.
  const researchReconcileRef = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map());

  const startResearchReconcile = useCallback((convId: string, _msgId: string) => {
    const timers = researchReconcileRef.current;
    if (timers.has(convId)) return; // already reconciling this conversation
    const startedAt = Date.now();
    const POLL_MS = 6000;
    const MAX_MS = 45 * 60 * 1000; // give even very large runs time to finish

    const stop = () => {
      const id = timers.get(convId);
      if (id) clearInterval(id);
      timers.delete(convId);
    };

    const tick = async () => {
      try {
        const resp = await apiFetch<{ messages?: Message[] }>(`/conversations/${convId}`);
        // P3-20. This poller is the ONE message-ingestion route that does not go
        // through conversationStore: `updateMessagesForConv(convId, () => msgs)`
        // below REPLACES the transcript with whatever the server just sent. It
        // needs the same boundary as the store's four, or a malformed research
        // response takes the app down by a path the store guard never sees.
        const msgs = ingestMessages(resp?.messages ?? []);
        const done = msgs.find((m) => {
          if (m.role !== 'assistant') return false;
          const r = (m.metadata as Record<string, unknown> | null | undefined)?.research as
            | Record<string, unknown>
            | undefined;
          return !!r && (r.phase === 'complete' || r.phase === 'error');
        });
        if (done) {
          // Splice the authoritative server messages into the right place
          // (active store or background cache) and hydrate the card if visible.
          updateMessagesForConv(convId, () => msgs);
          if (useConversationStore.getState().activeConversationId === convId) {
            const r = (done.metadata as Record<string, unknown>).research;
            useResearchStore.getState().hydrateFromMessageMetadata(convId, done.id, r);
          }
          stop();
        } else if (Date.now() - startedAt > MAX_MS) {
          stop();
        }
      } catch {
        // Transient fetch failure — keep polling until MAX_MS.
      }
    };

    const id = setInterval(() => void tick(), POLL_MS);
    timers.set(convId, id);
    void tick(); // fire immediately
  }, []);

  // Clear any reconcile timers on unmount.
  useEffect(() => {
    const timers = researchReconcileRef.current;
    return () => {
      for (const id of timers.values()) clearInterval(id);
      timers.clear();
    };
  }, []);

  /**
   * FINISH.md P3-170 — REATTACH to a research run that is still going.
   *
   * `startResearchReconcile` had exactly ONE caller, inside the SSE-drop path,
   * so it could only ever attach to a stream that dropped IN THIS SESSION.
   * Reload the app and it remounted with nothing in flight and no poller
   * started: the run continued server-side, finished, persisted its report, and
   * the user sat looking at a half-written card that would never move. The last
   * open piece of P3-106's remediation line.
   *
   * The signal is on disk already. `persistResearchMessage` writes
   * `metadata.research` before any failable SSE write, and `phase` reaches
   * 'complete' or 'error' only when the run is over -- so an assistant message
   * carrying research metadata in any OTHER phase is, by construction, a run
   * that had not finished when it was last written down.
   *
   * Keyed on the active conversation rather than mount alone, because the same
   * defect exists on a chat SWITCH: opening a conversation whose research is
   * mid-flight has to attach too, and a mount-only effect would miss it.
   * `startResearchReconcile` dedupes per conversation and stops itself when the
   * report lands (or after 45 minutes), so re-running this is cheap and cannot
   * stack pollers.
   *
   * NOT started while this conversation is streaming: the live SSE connection
   * is already delivering the run, and the drop path re-arms the poller if it
   * goes away. Polling underneath a healthy stream would just be a second
   * source of the same truth.
   */
  const activeConversationId = useConversationStore((s) => s.activeConversationId);
  const activeMessages = useConversationStore((s) => s.messages);
  useEffect(() => {
    if (!activeConversationId) return;
    if (streamingConvIdRef.current === activeConversationId) return;

    const unfinished = activeMessages.find((m) => {
      if (m.role !== 'assistant') return false;
      const r = (m.metadata as Record<string, unknown> | null | undefined)?.research as
        | Record<string, unknown>
        | undefined;
      if (!r) return false;
      return r.phase !== 'complete' && r.phase !== 'error';
    });
    if (!unfinished) return;

    startResearchReconcile(activeConversationId, unfinished.id);
  }, [activeConversationId, activeMessages, startResearchReconcile]);

  const {
    streamingState,
    streamingContent,
    streamingModel: activeModel,
    isSpeculative,
    reconnectAttempt,
    reconnectMax,
    sendMessage: startStream,
    cancelStream,
  } = useStreamingChat({
    apiUrl,
    headers: authHeaders,
    onModelUpgraded: (info: ModelUpgradeInfo) => {
      setLastModelUpgrade(info);
    },
    onRoutingInfo: (info: RoutingInfo) => {
      // P0-104: keep it for the persist in onComplete as well as the toast.
      routingInfoRef.current = info;
      setLastRoutingInfo(info);
      // Render the tier on the message the moment the server names it, so the
      // live turn and the reloaded turn say the same thing. Before this, the
      // tier badge existed in the footer and no code path ever set it.
      const msgId = streamingMsgIdRef.current;
      const convId = streamingConvIdRef.current;
      if (!msgId || !convId) return;
      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) => {
          if (m.id !== msgId) return m;
          if (!info.air_gapped_tools_withheld && !info.tools_off_for_execution) {
            return { ...m, tier: info.tier };
          }
          const prevMeta = (m.metadata ?? {}) as Record<string, unknown>;
          const prevRouting = (prevMeta.routing ?? {}) as Record<string, unknown>;
          return {
            ...m,
            tier: info.tier,
            metadata: {
              ...prevMeta,
              routing: {
                ...prevRouting,
                tier: info.tier,
                reason: info.reason,
                override: info.override,
                requested_model: info.requested_model,
                ...(info.air_gapped_tools_withheld ? { air_gapped_tools_withheld: true } : {}),
                ...(info.tools_off_for_execution ? { tools_off_for_execution: true } : {}),
              },
            },
          };
        }),
      );
    },
    onThinkingToken: (token: string) => {
      // Buffer thinking tokens and flush to store at a throttled rate (150ms)
      // instead of every requestAnimationFrame (~16ms). Thinking text is read,
      // not watched at 60fps, so 6-7 updates/sec is smooth enough and avoids
      // the cascading re-renders that cause choppiness.
      const msgId = streamingMsgIdRef.current;
      if (!msgId) return;

      thinkingBufferRef.current += token;
      if (!thinkingTimerRef.current) {
        thinkingTimerRef.current = setTimeout(() => {
          thinkingTimerRef.current = null;
          const buffered = thinkingBufferRef.current;
          const id = streamingMsgIdRef.current;
          const convId = streamingConvIdRef.current;
          if (!id || !convId) return;
          // BUG-016 FIX: Route thinking metadata to the correct conversation.
          updateMessagesForConv(convId, (msgs) =>
            msgs.map((m) => {
              if (m.id !== id) return m;
              return {
                ...m,
                metadata: {
                  ...(m.metadata as Record<string, unknown> | null),
                  thinking: buffered,
                },
              };
            }),
          );
        }, 150);
      }
    },
    onThinkingComplete: (meta: ThinkingMetadata) => {
      const msgId = streamingMsgIdRef.current;
      const convId = streamingConvIdRef.current;
      if (!msgId || !convId) return;

      // BUG-016 FIX: Route thinking metadata to the correct conversation.
      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) => {
          if (m.id !== msgId) return m;
          return {
            ...m,
            metadata: {
              ...(m.metadata as Record<string, unknown> | null),
              thinking: meta.thinking,
              thinking_summary: meta.summary,
              thinking_duration_ms: meta.duration_ms,
            },
          };
        }),
      );
    },
    onResearchEvent: (
      eventName: string,
      data: unknown,
      ctx?: { conversationId: string | null; messageId: string | null },
    ) => {
      if (!data || typeof data !== 'object') return; // Guard against null/non-object data
      // Prefer the per-stream identity so concurrent research runs in different
      // chats each route to the right conversation; fall back to the shared refs
      // for non-research single-stream callers.
      const msgId = ctx?.messageId ?? streamingMsgIdRef.current;
      const convId = ctx?.conversationId ?? streamingConvIdRef.current;
      const store = useResearchStore.getState();
      // Gate: only touch the LIVE research store and content panel when the
      // event belongs to the conversation the user is currently viewing.
      // Background conversations still get their message metadata updated
      // below via updateMessagesForConv, so returning to them rehydrates
      // from the authoritative per-message record.
      const activeConvId = useConversationStore.getState().activeConversationId;
      const isActiveConv = !!convId && convId === activeConvId;

      switch (eventName) {
        case 'research_start': {
          isResearchTurnRef.current = true;
          const d = data as ResearchStartEvent;
          if (isActiveConv) store.startResearch(d, msgId ?? '', convId ?? null);
          // Update message metadata with research info
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: { id: d.research_id, phase: 'starting', query: d.query },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'research_plan': {
          const d = data as ResearchPlanEvent;
          if (isActiveConv) {
            store.setPlan(d);
            // Auto-open the research detail panel only when viewing this convo
            useContentPanelStore.getState().open('research', {
              researchId: useResearchStore.getState().activeResearchId ?? '',
            });
          }
          // BB8: upgrade provisional/placeholder title once the research plan names the topic.
          const planTitle = typeof d.title === 'string' ? d.title.trim() : '';
          if (convId && planTitle && canUpgradeAutoTitle(convId)) {
            provisionalTitles.delete(convId);
            void useConversationStore.getState().updateConversation(convId, { title: planTitle }).catch(() => {});
          }
          break;
        }
        case 'research_progress': {
          const d = data as ResearchProgressEvent;
          if (isActiveConv) store.updateProgress(d);
          // Keep message metadata in sync for persistence
          if (msgId && convId) {
            const rs = useResearchStore.getState();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      id: rs.activeResearchId,
                      phase: rs.phase,
                      query: rs.query,
                      totalSources: rs.totalSources,
                      queriesCompleted: rs.queriesCompleted,
                      queriesTotal: rs.queriesTotal,
                      elapsedSeconds: rs.elapsedSeconds,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'research_complete': {
          isResearchTurnRef.current = true;
          const d = data as ResearchCompleteEvent;
          if (d.message_id) persistedResearchMsgIdRef.current = d.message_id;
          if (isActiveConv) store.completeResearch(d);
          const rs = useResearchStore.getState();
          // W1: Only pull live researchStore slices when the store belongs to
          // THIS conversation; when the user switched away during a background
          // run, rs holds another chat's empty state and must not overwrite
          // this conversation's metadata.
          const rsMatchesConv = isActiveConv || rs.conversationId === convId;
          // Persist full research data in message metadata for historical viewing
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingResearch = (m.metadata as Record<string, unknown> | null)?.research as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      ...existingResearch,
                      id: rsMatchesConv ? rs.activeResearchId : (existingResearch?.id ?? null),
                      phase: 'complete',
                      query: rsMatchesConv ? rs.query : (existingResearch?.query ?? ''),
                      title: d.title,
                      totalSources: d.total_sources,
                      totalQueries: d.total_queries,
                      elapsedSeconds: d.elapsed_seconds,
                      ...(rsMatchesConv
                        ? {
                            plan: rs.plan,
                            digests: rs.digests,
                            subTopics: rs.subTopics,
                            sources: rs.sources,
                            waves: rs.waves,
                            domainCounts: rs.domainCounts,
                            verification: rs.verification,
                            verificationStatus: rs.verificationStatus,
                          }
                        : {}),
                      pdfUrl: d.pdf_url,
                      responseId: d.response_id,
                      reportMarkdown: d.report_markdown ?? '',
                    },
                  },
                };
              }),
            );
          }
          // V3: Reflect the server-persisted research report title immediately
          // in the sidebar/header if the conversation still has a placeholder title.
          if (convId && d.title && d.title.trim()) {
            const reportTitle = d.title.trim();
            useConversationStore.setState((state) => {
              const target = state.conversations.find((c) => c.id === convId);
              if (!target || !UNTOUCHED_TITLE_RE.test(target.title)) return state;
              return {
                conversations: state.conversations.map((c) =>
                  c.id === convId ? { ...c, title: reportTitle } : c,
                ),
                activeConversation:
                  state.activeConversation?.id === convId
                    ? { ...state.activeConversation, title: reportTitle }
                    : state.activeConversation,
              };
            });
          }
          break;
        }
        case 'research_report': {
          isResearchTurnRef.current = true;
          // Dedicated event carrying the full report markdown (sent after pipeline completes)
          const d = data as ResearchReportEvent;
          if (d.message_id) persistedResearchMsgIdRef.current = d.message_id;
          if (isActiveConv) {
            store.setReportMarkdown(d.report_markdown);
            if (d.pdf_url) {
              useResearchStore.setState({ pdfUrl: d.pdf_url, responseId: d.response_id ?? null });
            }
          }

          // NOTE: backend persistence intentionally deferred to
          // `research_followup` — that event arrives last and carries the
          // full picture (strategy, credibility, followups). Persisting here
          // would create a duplicate assistant message.
          // If followup generation fails or is disabled, nothing persists for
          // reload — that's acceptable for the v1 fix.
          // Update message metadata with report markdown
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingResearch = (m.metadata as Record<string, unknown> | null)?.research as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      ...existingResearch,
                      reportMarkdown: d.report_markdown,
                      pdfUrl: d.pdf_url,
                      responseId: d.response_id,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'research_wave': {
          // Wave events carry either start data (has reason) or complete data (has sources_added).
          const d = data as Record<string, unknown>;
          if (isActiveConv) {
            if ('reason' in d && typeof d.reason === 'string' && 'wave_number' in d && typeof d.wave_number === 'number') {
              store.startWave(d as unknown as ResearchWaveStartEvent);
            } else if ('sources_added' in d && typeof d.sources_added === 'number') {
              store.completeWave(d as unknown as ResearchWaveCompleteEvent);
            }
          }
          break;
        }
        case 'research_error': {
          isResearchTurnRef.current = true;
          researchFailedRef.current = true;
          const d = data as { error?: string; message?: string };
          const errorMsg = d.error ?? d.message ?? 'Research failed';
          if (isActiveConv) store.setError(errorMsg);
          // Update message metadata to reflect the failure
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      ...(m.metadata as Record<string, unknown> | null)?.research as Record<string, unknown> | undefined,
                      phase: 'error',
                      error: errorMsg,
                    },
                  },
                };
              }),
            );
          }
          break;
        }

        // --- Enhanced research events (Feature 5) ---

        case 'research_strategy': {
          const d = data as ResearchStrategy;
          if (isActiveConv) store.setStrategy(d);
          // Persist strategy to message metadata
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingResearch = (m.metadata as Record<string, unknown> | null)?.research as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      ...existingResearch,
                      strategy: d,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'research_credibility': {
          const payload = data as { sources: SourceCredibility[] };
          if (payload.sources) {
            payload.sources.forEach(s => {
              store.setSourceCredibility(s.url, s);
            });
          }
          // Persist credibility data to message metadata (as array for serialization)
          if (msgId && convId) {
            const rs = useResearchStore.getState();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingResearch = (m.metadata as Record<string, unknown> | null)?.research as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      ...existingResearch,
                      sourceCredibility: Array.from(rs.sourceCredibility.values()),
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'research_followup': {
          const d = data as { questions: FollowUpQuestion[] };
          if (isActiveConv) store.setFollowUpQuestions(d.questions);
          // Persist follow-up questions to message metadata
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingResearch = (m.metadata as Record<string, unknown> | null)?.research as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    research: {
                      ...existingResearch,
                      followUpQuestions: d.questions,
                    },
                  },
                };
              }),
            );
          }

          // P3-89: THE CLIENT NO LONGER PERSISTS RESEARCH. It cannot.
          //
          // What was here re-POSTed the whole research snapshot with a bare
          // relative `fetch('/api/v1/conversations/.../messages')` carrying no
          // Authorization header. That worked in dev because the Next rewrite
          // proxies /api/v1, and was DEAD in the packaged app, where the origin
          // is app:// and resolves to static files under out/ with no
          // passthrough — so it survived review by working on exactly one
          // machine. The correct pattern (apiFetch, which resolves the backend
          // URL and attaches the token) sits ~200 lines below in this same file.
          //
          // It also POSTed a NEW assistant message rather than updating the
          // existing one, so wherever it DID reach the server it appended a
          // duplicate full report — visible after the next reload — and the
          // `research_followup_snapshot: true` marker it wrote had zero readers.
          //
          // The server already has all of this and now writes it:
          // persistResearchMessage runs before any failable SSE write, and
          // buildResearchMetadata renders plan, digests, subTopics, waves,
          // domainCounts, sourceCredibility, followUpQuestions and
          // verificationStatus into metadata.research — the same camelCase
          // shape researchStore.hydrateFromMessageMetadata reads. Server-side
          // is also the only place that survives the SSE stream dropping, which
          // for a multi-minute research run it routinely does.
          break;
        }
        default:
          reportUnhandledSSEEvent('useSendMessage/research', String(eventName));
          break;
      }
    },
    onCodegenEvent: (eventName: string, data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const msgId = streamingMsgIdRef.current;
      const convId = streamingConvIdRef.current;
      const d = data as Record<string, unknown>;

      switch (eventName) {
        case 'codegen.start': {
          const store = useCodegenStore.getState();
          // FINISH.md P0-352 / P0-540. `isolation` is the server's statement
          // of WHERE this code is about to run, and it was dropped here for
          // as long as the field has existed. `parseCodegenIsolation` returns
          // null for an absent or unrecognised value; null renders as
          // not-known and never as "contained".
          const startIsolation = parseCodegenIsolation(d.isolation);
          store.startCodegen(
            {
              tool_use_id: d.tool_use_id as string,
              code_preview: d.code_preview as string,
              isolation: startIsolation,
            },
            msgId ?? '',
          );
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    codegen: {
                      tool_use_id: d.tool_use_id,
                      phase: 'running',
                      code_preview: d.code_preview,
                      // Persisted for the same reason `exit_code` is: a
                      // reloaded conversation must still say where the code
                      // ran. `undefined` when nothing stated it — the field is
                      // omitted rather than written as a guess.
                      isolation: startIsolation ?? undefined,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        // FINISH.md P0-352 / P0-540 — THE DOWNGRADE, WHILE THE CODE IS RUNNING.
        //
        // This event was registered in scripts/wiring-gate.mjs as a declared
        // debt whose own text said: render it or DELETE the event, because an
        // exemption that outlives its owner is how a 382-entry list happens.
        // This is the arm that closes it, and the exemption is removed in the
        // same change.
        //
        // The server emits it at the instant `CreateSandbox` fails and the run
        // falls back to the host. `codegen.start` has ALREADY said "sandbox" by
        // then. Reconciling only at completion would mean the user learns after
        // their code ran; this is the difference between being able to stop it
        // and not.
        case 'codegen.isolation': {
          const store = useCodegenStore.getState();
          const downgraded = parseCodegenIsolation(d.isolation);
          store.noteIsolation({
            tool_use_id: d.tool_use_id as string,
            isolation: downgraded,
            reason: typeof d.reason === 'string' ? d.reason : undefined,
          });
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const prevMeta = (m.metadata as Record<string, unknown> | null) ?? {};
                const prevCodegen = (prevMeta.codegen as Record<string, unknown> | undefined) ?? {};
                return {
                  ...m,
                  metadata: {
                    ...prevMeta,
                    codegen: {
                      ...prevCodegen,
                      tool_use_id: d.tool_use_id,
                      // The phase is NOT touched: the run is still running,
                      // and only where it runs has changed.
                      isolation: downgraded ?? prevCodegen.isolation,
                      isolation_downgraded: true,
                      isolation_reason: typeof d.reason === 'string' ? d.reason : undefined,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'codegen.file': {
          const store = useCodegenStore.getState();
          store.addFile({
            tool_use_id: d.tool_use_id as string,
            file_id: d.file_id as string,
            filename: d.filename as string,
            mime_type: d.mime_type as string,
            size_bytes: d.size_bytes as number,
            url: d.url as string,
          });
          // Auto-open the file preview panel
          useContentPanelStore.getState().open('file', {
            fileId: d.file_id as string,
            filename: d.filename as string,
            mimeType: d.mime_type as string,
            sizeBytes: d.size_bytes as number,
            url: `${apiUrlRef.current}${d.url as string}`,
          });
          break;
        }
        case 'codegen.complete': {
          const store = useCodegenStore.getState();
          store.completeCodegen({
            tool_use_id: d.tool_use_id as string,
            exit_code: d.exit_code as number,
            duration_ms: d.duration_ms as number,
            files_count: d.files_count as number,
            stdout: d.stdout as string | undefined,
            // P0-352. The ACTUAL isolation, stated on every branch. This is
            // the authoritative one: /health's `isolated` is a prediction
            // about an execution that had not happened, and this is the
            // report of the one that did.
            isolation: parseCodegenIsolation(d.isolation),
          });
          if (msgId && convId) {
            const cs = useCodegenStore.getState();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    codegen: {
                      tool_use_id: d.tool_use_id,
                      phase: 'complete',
                      files: cs.files,
                      duration_ms: d.duration_ms,
                      // FINISH.md P3-66 / 36C's rule. Narrowing the phase
                      // inside CodegenMessageBlock is inert on reload unless
                      // the exit code survives the write that persists the
                      // message -- this is the point of DERIVATION, and it
                      // used to drop the field the component needs to tell a
                      // crashed run from a successful one. Undefined when the
                      // event carried no number, which the block renders as
                      // unknown rather than as zero.
                      exit_code: typeof d.exit_code === 'number' ? d.exit_code : undefined,
                      // P0-540. Same derivation rule as exit_code above: the
                      // store holds the answer a downgrade may have corrected,
                      // so the persisted value comes from the store rather
                      // than from this one event.
                      isolation: cs.isolation ?? undefined,
                      isolation_downgraded: cs.isolationDowngraded || undefined,
                      isolation_reason: cs.isolationReason ?? undefined,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'codegen.error': {
          const store = useCodegenStore.getState();
          store.setError({
            tool_use_id: d.tool_use_id as string,
            error: d.error as string,
            stderr: d.stderr as string | undefined,
            isolation: parseCodegenIsolation(d.isolation),
          });
          if (msgId && convId) {
            const cs = useCodegenStore.getState();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    codegen: {
                      tool_use_id: d.tool_use_id,
                      phase: 'error',
                      error: d.error,
                      isolation: cs.isolation ?? undefined,
                      isolation_downgraded: cs.isolationDowngraded || undefined,
                      isolation_reason: cs.isolationReason ?? undefined,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        default:
          reportUnhandledSSEEvent('useSendMessage/codegen', String(eventName));
          break;
      }
    },
    onToolEvent: (eventName: string, data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const msgId = streamingMsgIdRef.current;
      const convId = streamingConvIdRef.current;
      const d = data as Record<string, unknown>;
      const store = useToolsStore.getState();

      switch (eventName) {
        case 'tool_use': {
          store.addToolCall({
            tool_call_id: d.tool_call_id as string,
            tool_name: d.tool_name as string,
            tool_input: (d.tool_input as Record<string, unknown>) ?? {},
          });
          // Persist tool call metadata in message
          if (msgId && convId) {
            const ts = useToolsStore.getState();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    toolCalls: ts.activeToolCalls,
                  },
                };
              }),
            );
          }
          break;
        }
        case 'tool_result': {
          store.completeToolCall({
            tool_call_id: d.tool_call_id as string,
            output: d.output as string,
            is_error: d.is_error as boolean,
            duration_ms: d.duration_ms as number,
            outcome: d.outcome as import('@/stores/toolsStore').ToolCallOutcome | undefined,
          });
          // Update tool call metadata with result
          if (msgId && convId) {
            const ts = useToolsStore.getState();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    toolCalls: ts.activeToolCalls,
                  },
                };
              }),
            );
          }
          break;
        }
        case 'tool_pending_approval': {
          // P3-165 / P3-93: the server has sent isolation, runs_code_on_host,
          // risk_level and the answering deadline on this event since 31B, and
          // this handler read three fields and dropped the rest. A producer
          // shipped ahead of its consumer, so the one dialog whose entire job
          // is to let a person judge a tool call was judging it on the name.
          //
          // Undefined where the server said nothing, never a reassuring
          // default: the dialog renders what it was told and is silent about
          // what it was not.
          store.requestApproval({
            tool_call_id: d.tool_call_id as string,
            tool_name: d.tool_name as string,
            tool_input: (d.tool_input as Record<string, unknown>) ?? {},
            runs_code_on_host: d.runs_code_on_host as boolean | undefined,
            isolation: d.isolation as string | undefined,
            risk_level: d.risk_level as string | undefined,
            timeout_seconds: d.timeout_seconds as number | undefined,
          });
          break;
        }
        // P0-92: the backend states what an "Always Allow" click actually
        // bought — which tool, which run, and when it expires — at the moment
        // it records the grant. Surfaced by AgenticProgress, with a Revoke.
        case 'tool_always_allow_granted': {
          store.recordGrant({
            tool_name: d.tool_name as string,
            session_id: d.session_id as string,
            call_id: d.tool_call_id as string,
            granted_at: d.granted_at as string,
            expires_at: d.expires_at as string,
          });
          break;
        }
        case 'agentic_step': {
          store.updateAgenticStep({
            step: d.step as number,
            max_steps: d.max_steps as number,
            tool_name: d.tool_name as string | undefined,
            status: d.status as string | undefined,
          });
          break;
        }
        case 'agentic_complete': {
          store.completeAgentic();
          break;
        }
        default:
          reportUnhandledSSEEvent('useSendMessage/tool', String(eventName));
          break;
      }
    },
    onArtifactEvent: (eventName: string, data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const msgId = streamingMsgIdRef.current;
      const convId = streamingConvIdRef.current;
      const d = data as Record<string, unknown>;
      const store = useArtifactStore.getState();

      switch (eventName) {
        case 'artifact_start': {
          store.startArtifact(
            {
              artifact_id: d.artifact_id as string,
              type: d.type as import('@/stores/artifactStore').ArtifactType,
              title: d.title as string,
              language: d.language as string | undefined,
              // Server-sanitized project-relative path ("cmd/server/main.go").
              // Absent when the model gave no path — export falls back to the title.
              path: (d.path as string | undefined) || undefined,
            },
            convId ?? '',
            msgId ?? '',
          );
          // FINISH.md [[P3-87]]. THIS USED TO `open('artifact', ...)` HERE,
          // so the model commandeered half the window with no user action and
          // no way to know beforehand what the panel would run.
          //
          // The artifact is still created and still announced -- the inline
          // card in the message renders from the store either way, and
          // clicking it opens the panel through the same call. What changed is
          // that OPENING IS A USER ACT. A panel that appears on its own, under
          // the app's own chrome and the model's chosen title, gives the reader
          // no moment at which they could have declined.
          //
          // Deliberately NOT replaced with a conditional auto-open: "open it
          // unless X" is the same decision with a condition on it, and every
          // value of X still takes over the window without being asked.
          break;
        }
        case 'artifact_delta': {
          store.appendContent({
            artifact_id: d.artifact_id as string,
            content: d.content as string,
          });
          break;
        }
        case 'artifact_stop': {
          store.completeArtifact({
            artifact_id: d.artifact_id as string,
            version: d.version as number,
            messageId: msgId ?? '',
          });
          // Persist artifact reference in message metadata
          if (msgId && convId) {
            const as = useArtifactStore.getState();
            const artifact = as.artifacts.get(d.artifact_id as string);
            if (artifact) {
              updateMessagesForConv(convId, (msgs) =>
                msgs.map((m) => {
                  if (m.id !== msgId) return m;
                  const existingArtifacts = Array.isArray(
                    (m.metadata as Record<string, unknown> | null)?.artifacts,
                  )
                    ? ((m.metadata as Record<string, unknown>).artifacts as Array<Record<string, unknown>>)
                    : [];
                  return {
                    ...m,
                    metadata: {
                      ...(m.metadata as Record<string, unknown> | null),
                      artifacts: [
                        ...existingArtifacts,
                        {
                          id: artifact.id,
                          type: artifact.type,
                          title: artifact.title,
                          version: d.version,
                          language: artifact.language,
                        },
                      ],
                    },
                  };
                }),
              );
            }
          }
          break;
        }
        default:
          reportUnhandledSSEEvent('useSendMessage/artifact', String(eventName));
          break;
      }
    },
    // FINISH.md P0-1642. The provenance of the answer lands ON THE MESSAGE,
    // not in a toast and not in component state.
    //
    // A toast would be gone by the time the answer finished streaming, and the
    // whole defect is that a turn READS as sourced when it is not -- including
    // on reload, days later, when nobody remembers whether the search worked.
    // So it goes in message metadata, beside `thinking` and the tier, and
    // survives the persist for the same reason those do.
    onWebSearchStatus: (
      status: WebSearchStatusEvent,
      ctx?: { conversationId: string | null; messageId: string | null },
    ) => {
      setLastWebSearchStatus(status);
      const msgId = ctx?.messageId ?? streamingMsgIdRef.current;
      const convId = ctx?.conversationId ?? streamingConvIdRef.current;
      if (!msgId || !convId) return;
      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) =>
          m.id === msgId
            ? {
                ...m,
                metadata: {
                  ...(m.metadata as Record<string, unknown> | null),
                  web_search_status: status,
                },
              }
            : m,
        ),
      );
    },
    onMemoryUsed: (
      used: MemoryUsedEvent,
      ctx?: { conversationId: string | null; messageId: string | null },
    ) => {
      const msgId = ctx?.messageId ?? streamingMsgIdRef.current;
      const convId = ctx?.conversationId ?? streamingConvIdRef.current;
      if (!msgId || !convId) return;
      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) =>
          m.id === msgId
            ? {
                ...m,
                metadata: {
                  ...(m.metadata as Record<string, unknown> | null),
                  memory_used: used,
                },
              }
            : m,
        ),
      );
    },
    onImagegenEvent: (eventName: string, data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const msgId = streamingMsgIdRef.current;
      const convId = streamingConvIdRef.current;
      const d = data as Record<string, unknown>;
      const store = useImagegenStore.getState();

      switch (eventName) {
        case 'imagegen_start': {
          const startData = d as unknown as ImagegenStartEvent;
          store.startGeneration(
            startData.generation_id,
            startData.provider,
            startData.model,
            startData.prompt,
          );
          // Persist imagegen metadata in message
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    imagegen: {
                      generation_id: startData.generation_id,
                      status: 'generating',
                      prompt: startData.prompt,
                      model: startData.model,
                      provider: startData.provider,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'imagegen_progress': {
          const progressData = d as unknown as ImagegenProgressEvent;
          store.updateProgress(
            progressData.generation_id,
            progressData.step,
            progressData.total_steps,
            progressData.progress,
          );
          // Update progress in message metadata
          if (msgId && convId) {
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingImagegen = (m.metadata as Record<string, unknown> | null)?.imagegen as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    imagegen: {
                      ...existingImagegen,
                      progress: progressData.progress,
                      currentStep: progressData.step,
                      totalSteps: progressData.total_steps,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'imagegen_complete': {
          const completeData = d as unknown as ImagegenCompleteEvent;
          store.completeGeneration(
            completeData.generation_id,
            completeData.images.map((img, i) => ({ ...img, index: i })),
            completeData.seed,
            completeData.duration,
          );
          // Persist completed generation in message metadata
          if (msgId && convId) {
            const gen = useImagegenStore.getState().generations.get(completeData.generation_id);
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                const existingImagegen = (m.metadata as Record<string, unknown> | null)?.imagegen as Record<string, unknown> | undefined;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    imagegen: {
                      ...existingImagegen,
                      status: 'complete',
                      images: completeData.images,
                      seed: completeData.seed,
                      duration: completeData.duration,
                      steps: gen?.request.steps,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        case 'imagegen_error': {
          const errorData = d as unknown as ImagegenErrorEvent;
          store.setError(errorData.generation_id, errorData.error);
          if (msgId && convId) {
            const existingImagegen = (() => {
              const currentMsgs = getMessagesForConv(convId);
              const currentMsg = currentMsgs.find((m) => m.id === msgId);
              return (currentMsg?.metadata as Record<string, unknown> | null)?.imagegen as Record<string, unknown> | undefined;
            })();
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id !== msgId) return m;
                return {
                  ...m,
                  metadata: {
                    ...(m.metadata as Record<string, unknown> | null),
                    imagegen: {
                      ...existingImagegen,
                      status: 'error',
                      error: errorData.error,
                    },
                  },
                };
              }),
            );
          }
          break;
        }
        default:
          reportUnhandledSSEEvent('useSendMessage/imagegen', String(eventName));
          break;
      }
    },
    onToken: (token: string) => {
      // Buffer tokens and flush via requestAnimationFrame to prevent
      // cascading re-renders ("Maximum update depth exceeded")
      const msgId = streamingMsgIdRef.current;
      if (!msgId) return;

      tokenBufferRef.current += token;
      if (!tokenRafRef.current) {
        tokenRafRef.current = true;
        // BUG-4 FIX: Capture the current stream generation so the RAF callback
        // can verify it still matches. If the user sends a new message before
        // this RAF fires, the generation will have incremented and the stale
        // callback will bail out instead of clearing the new stream's buffer.
        const gen = streamGenRef.current;
        requestAnimationFrame(() => {
          tokenRafRef.current = false;
          // BUG-4 FIX: Bail if a new stream has started since this RAF was scheduled
          if (gen !== streamGenRef.current) return;
          const buffered = tokenBufferRef.current;
          tokenBufferRef.current = '';
          const id = streamingMsgIdRef.current;
          const convId = streamingConvIdRef.current;
          if (!id || !convId) return;
          // BUG-016 FIX: Route token updates to the correct conversation
          // (active store or background cache) via updateMessagesForConv.
          updateMessagesForConv(convId, (msgs) =>
            msgs.map((m) => {
              if (m.id !== id) return m;
              const prevText =
                m.content.type === 'text' ? m.content.text : '';
              return {
                ...m,
                content: { type: 'text' as const, text: prevText + buffered },
                status: 'pending' as const,
              };
            }),
          );
        });
      }
    },
    onComplete: (chatMsg: ChatMessage) => {
      // The upgrade note explains a WAIT. The wait is over, and a note that
      // outlived it would sit on the next turn describing something that did
      // not happen to it.
      setLastModelUpgrade(null);

      // The agentic spinner belongs to the stream, so it must end when the
      // stream does — on EVERY terminal path, not just when an
      // agentic_complete event happens to arrive.
      //
      // It was cleared only by that event and by cancel(), so a backend crash,
      // a timeout, or a stream that ended without emitting the event left
      // "running tools" spinning forever with nothing behind it. Placed before
      // the early return below, which fires whenever the message refs are
      // missing and would otherwise skip cleanup entirely.
      if (useToolsStore.getState().isAgenticActive) {
        useToolsStore.getState().completeAgentic();
      }

      // Finalize the streaming message with real data
      const msgId = streamingMsgIdRef.current;
      // BUG-016 FIX: Use the streaming conversation ID — the user may have
      // switched to a different conversation while streaming was in progress.
      const convId = streamingConvIdRef.current;
      if (!msgId || !convId) return;

      // FIX: Flush any remaining buffered tokens synchronously before
      // finalizing. The rAF callback bails when streamingMsgIdRef is null,
      // so any tokens still in the buffer would be dropped.
      if (tokenBufferRef.current) {
        const remainingTokens = tokenBufferRef.current;
        tokenBufferRef.current = '';
        tokenRafRef.current = false;
        updateMessagesForConv(convId, (msgs) =>
          msgs.map((m) => {
            if (m.id !== msgId) return m;
            const prevText = m.content.type === 'text' ? m.content.text : '';
            return {
              ...m,
              content: { type: 'text' as const, text: prevText + remainingTokens },
            };
          }),
        );
      }

      const model = chatMsg.model ?? '';
      // FINISH.md P3-280. `?? 0` is gone from both halves.
      //
      // The server sends no usage block at all when the upstream reported
      // none, deliberately, so that absent can mean unknown. Defaulting it to
      // 0 here turned "we do not know" into "zero tokens" one line before the
      // number reaches a footer that renders anything greater than zero -- and
      // the streaming hook had already filled the same hole with a count of
      // SSE frames, which is how a non-measurement got the "tokens" label.
      //
      // Both halves are carried now: prompt_tokens has been on the wire the
      // whole time with no reader, so the footer's "total tokens" was only ever
      // the completion half even when it was right.
      const tokensOutput = chatMsg.tokenCount;
      const tokensInput = chatMsg.promptTokenCount;
      // COST IS NO LONGER COMPUTED HERE -- FINISH.md P3-1892 (owner decision,
      // 2026-09-21), P3-3220, P3-3204.
      //
      // `calculateCost` and the eight-model table behind it are DELETED. The
      // table had drifted 21 entries behind the Go one, and worse, it was keyed
      // on bare names like `gpt-4o` while the product sends `openai/gpt-4o` --
      // so an unknown model hit its `return 0` and the footer rendered a paid
      // cloud turn as free. The server prices the turn now, from the model it
      // actually routed to, and answers with the number on the persisted
      // message (`savedMsg.cost` below).
      //
      // The cost therefore appears a beat AFTER the stream finishes rather
      // than at the last token. That is the cost of the decision and it is
      // worth naming: a figure that is right and a moment late beats one that
      // is instant and says a paid turn was free.
      // Cost is derived from a token count; with no count there is no cost, and
      // 0 would read as "this turn was free" rather than "not measured".
      //
      // P0-217: the input half is PASSED now. This line read
      // `calculateCost(model, 0, tokensOutput)` — a literal zero in the
      // parameter named `inputTokens`, one line below `tokensInput`, which
      // P3-280 had just finished wiring up for the footer. Every priced model
      // in chat-engine's table bills both directions, and on the cloud tiers the
      // prompt is usually the LARGER half by token count, so the displayed cost
      // was systematically short by roughly the whole input side of the bill.
      //
      // Which number it wants is the question P0-217 asks of every consumer,
      // and for a bill the answer is TOTAL WORK DONE. That is also why the
      // reserve pass's second prompt belongs in it: when P0-210 rescues a turn
      // the provider prefills twice and charges for both, so `promptTokensSeen`
      // summing the two passes is exactly the number a cost is owed — not the
      // ~650 attributable to the visible answer.
      //
      // Both halves must be MEASURED. A cost built from a known completion half
      // and an assumed-zero prompt half is not a smaller cost, it is a wrong one
      // wearing a measurement's label — the same substitution P3-280 removed
      // from the token counter itself. Unknown stays unknown and no cost is
      // shown, which is this file's existing rule two lines up.

      // Polish wave 4: persist latency telemetry into the message's metadata
      // bag so MetadataFooter can render TTFT + tok/s badges. We attach them
      // to metadata (not first-class Message fields) because the chat-engine
      // Message shape is a backend-mirrored contract that's already settled;
      // metadata is its escape hatch for optional client-side data. If either
      // value is undefined (cancel-before-first-token, zero-token replies),
      // we just omit it — the footer renders nothing for missing values.
      const telemetryMeta: Record<string, unknown> = {};
      if (typeof chatMsg.ttftMs === 'number') {
        telemetryMeta.ttftMs = chatMsg.ttftMs;
      }
      if (typeof chatMsg.tokensPerSec === 'number') {
        telemetryMeta.tokensPerSec = chatMsg.tokensPerSec;
      }
      // P0-215: the truncation signal gets a reader.
      //
      // `finishReason` is written onto this very object at useStreamingChat.ts
      // :716 and :1311, and every other field of it was destructured three
      // lines up while this one was stepped over. The whole chain behind it is
      // correct — llamacpp_translate.go sets DoneReason, the synthesised [DONE]
      // no longer overwrites it, server.go publishes WHICH limit ended the
      // answer, openapi.yaml declares it — and a user still saw a half-answer
      // presented as complete, because the last hop was missing.
      //
      // It goes in metadata for the same reason ttftMs and routing do (the
      // chat-engine Message shape is a backend-mirrored contract), and that is
      // also what persists it: the POST below sends `msgMetadata`, so a
      // conversation reopened tomorrow still knows which answers are fragments.
      // "stop" is omitted rather than stored — the default state needs no
      // record, and storing it would make every message carry a field whose
      // only value is the one that means "nothing to say".
      if (typeof chatMsg.finishReason === 'string' && chatMsg.finishReason !== 'stop') {
        telemetryMeta.finishReason = chatMsg.finishReason;
      }
      // P0-104: the routing decision travels WITH the message.
      //
      // The server has always emitted this on routing_info and the app has
      // always parsed it; the only consumer was a 4-second toast gated on
      // `override`, which is empty on the default auto path. So on the path
      // every new chat uses, the user was told nothing, and after a reload even
      // the model name was gone. Model/tier/tokens/cost go in the first-class
      // columns the backend Message has always declared; the REASON goes in
      // metadata, which is where this file already puts optional per-message
      // facts (ttftMs, tokensPerSec, thinking) rather than growing the
      // backend-mirrored Message contract for a display string.
      const routing = routingInfoRef.current;
      if (routing) {
        telemetryMeta.routing = {
          tier: routing.tier,
          reason: routing.reason,
          override: routing.override,
          requested_model: routing.requested_model,
          ...(routing.air_gapped_tools_withheld ? { air_gapped_tools_withheld: true } : {}),
          ...(routing.tools_off_for_execution ? { tools_off_for_execution: true } : {}),
        };
      }
      if (toolsEnabledForTurnRef.current) {
        telemetryMeta.toolsEnabled = true;
      }

      // BUG-016 FIX: Route final message state to the correct conversation.
      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) => {
          if (m.id !== msgId) return m;
          const prevMeta = (m.metadata ?? {}) as Record<string, unknown>;
          return {
            ...m,
            content: { type: 'text' as const, text: chatMsg.content },
            model,
            tier: routing?.tier ?? m.tier,
            ...(typeof tokensInput === 'number' ? { tokens_input: tokensInput } : {}),
            ...(typeof tokensOutput === 'number' ? { tokens_output: tokensOutput } : {}),
            status: 'delivered' as const,
            metadata: { ...prevMeta, ...telemetryMeta },
          };
        }),
      );

      // Persist assistant message to backend with parent_id pointing to the
      // user message that triggered this response (proper tree structure).
      // Include metadata (codegen files, etc.) so it survives conversation reload.
      const parentUserMsgId = userMsgIdRef.current;
      // BUG-016 FIX: Read messages from the correct conversation context.
      const currentMsg = getMessagesForConv(convId).find((m) => m.id === msgId);
      const msgMetadata = currentMsg?.metadata ?? undefined;
      const researchMeta = (msgMetadata as Record<string, unknown> | undefined)?.research as
        | Record<string, unknown>
        | undefined;
      // W1: A completed Research run is persisted authoritatively server-side
      // by persistResearchMessage (with full metadata.research and the report
      // card) BEFORE research_report / summary tokens stream. Posting a second
      // assistant message here created a duplicate sibling ("2 / 2") whose
      // default copy had no report card when the user switched chats during
      // the run. Reconcile from GET /conversations/{convId} instead of POSTing.
      const isServerPersistedResearch =
        (isResearchTurnRef.current || !!researchMeta) &&
        !researchFailedRef.current &&
        researchMeta?.phase !== 'error';
      const persistedResearchMsgId = persistedResearchMsgIdRef.current;

      if (isServerPersistedResearch) {
        if (persistedResearchMsgId) {
          updateMessagesForConv(convId, (msgs) =>
            msgs.map((m) => {
              if (m.id === msgId) {
                return { ...m, id: persistedResearchMsgId, status: 'delivered' as const };
              }
              if (m.active_child_id === msgId) {
                return { ...m, active_child_id: persistedResearchMsgId };
              }
              return m;
            }),
          );
        }
        apiFetch(`/conversations/${convId}`)
          .then((raw) => {
            const resp =
              typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
            const serverMsgs = ingestMessages(
              Array.isArray(resp.messages) ? (resp.messages as Message[]) : [],
            );
            if (serverMsgs.length === 0) return;
            updateMessagesForConv(convId, () => serverMsgs);
            if (typeof resp.title === 'string' && resp.title.trim()) {
              const serverTitle = resp.title.trim();
              useConversationStore.setState((state) => {
                const target = state.conversations.find((c) => c.id === convId);
                if (!target || !UNTOUCHED_TITLE_RE.test(target.title)) return state;
                return {
                  conversations: state.conversations.map((c) =>
                    c.id === convId ? { ...c, title: serverTitle } : c,
                  ),
                  activeConversation:
                    state.activeConversation?.id === convId
                      ? { ...state.activeConversation, title: serverTitle }
                      : state.activeConversation,
                };
              });
            }
          })
          .catch((e) => {
            console.error('[useSendMessage] Failed to reconcile persisted research message:', e);
          });
      } else {
        // Only include parent_id if it's a real backend ID (not a streaming placeholder)
        const hasRealParentId = parentUserMsgId && !parentUserMsgId.startsWith('streaming-');
        // P0-104: persist the provenance alongside the text.
        //
        // Every field here is OMITTED rather than defaulted when it is not known.
        // `model` is computed as `chatMsg.model ?? ''` above for the local render,
        // and sending that '' would have written a message claiming a model named
        // "" — the server rejects it for exactly that reason. A turn cancelled
        // before the first token has no model, no tier and no cost, and the
        // honest record of that is a message with those fields absent, not one
        // with them zeroed. Same rule as the X-Classification header in P3-164:
        // omitting and fabricating are not the same thing, and the second is
        // worse.
        apiFetch<Message>(`/conversations/${convId}/messages`, {
          method: 'POST',
          body: JSON.stringify({
            role: 'assistant',
            content: { type: 'text', text: chatMsg.content },
            ...(hasRealParentId ? { parent_id: parentUserMsgId } : {}),
            ...(msgMetadata ? { metadata: msgMetadata } : {}),
            ...(model ? { model } : {}),
            ...(routing?.tier ? { tier: routing.tier } : {}),
            ...(typeof tokensInput === 'number' && tokensInput > 0 ? { tokens_input: tokensInput } : {}),
            ...(typeof tokensOutput === 'number' && tokensOutput > 0 ? { tokens_output: tokensOutput } : {}),
          }),
        }).then((savedMsg) => {
          // BUG-016 FIX: Replace streaming ID in the correct conversation.
          // BUG-025 FIX: Also update any parent message whose active_child_id
          // still points to the old streaming-* ID, so getActivePath() can
          // traverse the full chain after persist.
          updateMessagesForConv(convId, (msgs) =>
            msgs.map((m) => {
              if (m.id === msgId) {
                // P3-3220: the cost arrives HERE, computed by the server from
                // the model it routed to. `?? null` is deliberate and is the
                // Message contract's own spelling for "not measured" -- the
                // server omits the field for a model it cannot price rather
                // than sending 0, so a turn of unknown cost renders as nothing
                // instead of as free.
                return {
                  ...m,
                  id: savedMsg.id,
                  cost: savedMsg.cost ?? null,
                  status: 'delivered' as const,
                };
              }
              if (m.active_child_id === msgId) return { ...m, active_child_id: savedMsg.id };
              return m;
            }),
          );
        }).catch((e) => {
          // Keep local message even if backend persist fails — but log the error
          // so persistence issues don't go unnoticed during development.
          console.error('[useSendMessage] Failed to persist message to backend:', e);
        });
      }

      // Auto-title: if the conversation still has an untouched placeholder title,
      // a BB8 provisional title, or a fallback "..." title within the first two
      // answers, generate a real title from the user's question + reply.
      const conv = useConversationStore.getState().conversations.find((c) => c.id === convId);
      const assistantTurnCount = getMessagesForConv(convId).filter(
        (m) => m.role === 'assistant',
      ).length;
      const needsTitle =
        !isServerPersistedResearch &&
        conv &&
        (UNTOUCHED_TITLE_RE.test(conv.title) ||
          isProvisionalTitleForConv(convId, conv.title) ||
          (conv.title.endsWith('...') && assistantTurnCount <= 2));
      if (needsTitle && userTextRef.current) {
        generateAutoTitle(convId, userTextRef.current, chatMsg.content, apiUrlRef.current, getToken(), conv.model, userClassificationRef.current);
      }

      // If research was active, the report panel stays open showing the research breakdown.
      // The report markdown was already captured via the research_report SSE event.

      // Flush any remaining thinking tokens before clearing refs
      if (thinkingBufferRef.current && msgId && convId) {
        const bufferedThinking = thinkingBufferRef.current;
        updateMessagesForConv(convId, (msgs) =>
          msgs.map((m) => {
            if (m.id !== msgId) return m;
            return {
              ...m,
              metadata: {
                ...(m.metadata as Record<string, unknown> | null),
                thinking: bufferedThinking,
              },
            };
          }),
        );
      }
      thinkingBufferRef.current = '';
      if (thinkingTimerRef.current) {
        clearTimeout(thinkingTimerRef.current);
        thinkingTimerRef.current = null;
      }

      streamingMsgIdRef.current = null;
      streamingConvIdRef.current = null;
      setStreamingConvId(null);
      userMsgIdRef.current = null;
      userTextRef.current = null;
      // P0-104: the next turn gets its own routing_info or none at all.
      routingInfoRef.current = null;
      isResearchTurnRef.current = false;
      researchFailedRef.current = false;
      persistedResearchMsgIdRef.current = null;
      toolsEnabledForTurnRef.current = false;
    },
    onError: (error: Error, ctx?: { conversationId: string | null; messageId: string | null }) => {
      // The agentic spinner belongs to the stream, so it must end when the
      // stream does — on EVERY terminal path, not just when an
      // agentic_complete event happens to arrive.
      //
      // It was cleared only by that event and by cancel(), so a backend crash,
      // a timeout, or a stream that ended without emitting the event left
      // "running tools" spinning forever with nothing behind it. Placed before
      // the early return below, which fires whenever the message refs are
      // missing and would otherwise skip cleanup entirely.
      if (useToolsStore.getState().isAgenticActive) {
        useToolsStore.getState().completeAgentic();
      }

      // Prefer the errored stream's OWN identity (threaded via ctx) over the
      // single-slot refs, which a concurrently-started stream may have already
      // overwritten — essential for several researches running in parallel.
      const msgId = ctx?.messageId ?? streamingMsgIdRef.current;
      // BUG-016 FIX: Use the streaming conversation ID.
      const convId = ctx?.conversationId ?? streamingConvIdRef.current;
      if (!msgId || !convId) return;

      // RESEARCH DURABILITY: a research run keeps going on the server and
      // persists its report regardless of this live connection. A dropped SSE
      // stream (chat switch, network blip, long quiet digest phase) must NOT
      // surface as a hard "network error" — that's the "I don't see anything
      // for this chat" bug. Show a calm "still running" placeholder and poll
      // for the persisted report, which then replaces the placeholder.
      //
      // Detect research either from the live store (active chat) OR from the
      // errored message's own metadata (background chat, where the store tracks
      // a different conversation), so concurrent runs are classified correctly.
      const liveResearchPhase = useResearchStore.getState().phase;
      const liveResearchActive =
        useResearchStore.getState().conversationId === convId &&
        liveResearchPhase !== 'idle' &&
        liveResearchPhase !== 'complete' &&
        liveResearchPhase !== 'error';
      const erroredMsg = getMessagesForConv(convId).find((m) => m.id === msgId);
      const msgHasResearch = !!(erroredMsg?.metadata as Record<string, unknown> | undefined)?.research;
      const researchInProgress = liveResearchActive || msgHasResearch;
      if (researchInProgress) {
        updateMessagesForConv(convId, (msgs) =>
          msgs.map((m) => {
            if (m.id !== msgId) return m;
            const prevMeta = (m.metadata as Record<string, unknown> | undefined) ?? {};
            const prevResearch = (prevMeta.research as Record<string, unknown> | undefined) ?? {};
            return {
              ...m,
              content: {
                type: 'text' as const,
                text: 'Research is still running on the server — the full report will appear here automatically when it finishes. (You can safely switch chats or wait.)',
              },
              status: 'pending' as const,
              metadata: {
                ...prevMeta,
                research: { ...prevResearch, phase: 'report', background: true },
              },
            };
          }),
        );
        // Keep the live card from being stuck; mark store as background-running.
        startResearchReconcile(convId, msgId);

        // Only tear down the shared single-slot stream refs if THIS errored
        // stream is the one they point at — otherwise a concurrent run loses
        // its tracking.
        if (streamingConvIdRef.current === convId) {
          if (thinkingTimerRef.current) {
            clearTimeout(thinkingTimerRef.current);
            thinkingTimerRef.current = null;
          }
          thinkingBufferRef.current = '';
          streamingMsgIdRef.current = null;
          streamingConvIdRef.current = null;
          setStreamingConvId(null);
          userMsgIdRef.current = null;
          userTextRef.current = null;
          isResearchTurnRef.current = false;
          researchFailedRef.current = false;
          persistedResearchMsgIdRef.current = null;
          toolsEnabledForTurnRef.current = false;
        }
        return;
      }

      // Polish wave 5b: preserve any partial assistant content that was
      // streamed before the failure. Without this, the user loses everything
      // the model produced up to the moment the SSE drop happened — it gets
      // overwritten by the error envelope. With this, we keep the partial
      // text as the message content, mark the status as 'failed', and stash
      // the error info in metadata. The bubble renderer reads that metadata
      // to draw a small "Generation interrupted" badge + a Retry button
      // below the partial text, so the user can use the text, copy it, or
      // regenerate from where it left off.
      //
      // If nothing streamed (failure before first token), fall back to the
      // previous behaviour: replace content with an error envelope so the
      // bubble shows the error directly.
      // P0-185: composed ONCE and used for both the bubble and the sidebar's
      // error line, so the two surfaces cannot tell the user different stories
      // about the same failure.
      // FINISH.md P0-197. The server's own refusal, if it sent one, recovered
      // from the error `useStreamingChat` handed over.
      //
      // 40C's routing fix returns `no_provider_available` with a body naming
      // BOTH fixes, and 41A came to key an offer button on it and could not:
      // `humanizeStreamError` had already flattened every 503 into "The chat
      // service is overloaded", and grepping `urn:rigrun:error` across the
      // renderer returned only `generated/api-types.ts`. So 41A keyed its
      // offers on the readiness measurement instead — which covers the real
      // and common case, a machine with no model server, and is NOT replaced
      // here. `chatErrorEnvelope` prefers a refusal it RECOGNISES and falls
      // through to that readiness path for everything else, so the working
      // path stays the default and the refusal is the exception that outranks
      // it. It has to outrank it: on a machine whose model server is up and
      // healthy, readiness says "not a missing-model problem, offers: []" and
      // is right about the machine and silent about the turn.
      const refusal = streamErrorRefusal(error);
      const envelope = chatErrorEnvelope(cachedReadiness(), error.message, refusal);

      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) => {
          if (m.id !== msgId) return m;
          const partialText =
            m.content.type === 'text' ? m.content.text.trim() : '';
          if (partialText.length > 0) {
            const prevMeta = (m.metadata as Record<string, unknown> | null) ?? {};
            return {
              ...m,
              status: 'failed' as const,
              metadata: {
                ...prevMeta,
                interrupted: true,
                interruptedAt: Date.now(),
                interruptedError: error.message,
              },
            };
          }
          // FINISH.md P0-185. This used to be
          // `{ error_type: 'stream_error', message: error.message, retryable: true }`,
          // and `error.message` at this point is the string useStreamingChat
          // manufactures for every non-ok response and every server `error`
          // event: "Request failed. Please try again.". So a stranger whose
          // machine had no model server at all read a sentence that named
          // nothing, offered a Retry that could not ever succeed, and never
          // said the words "model" or "Ollama" -- while /health, polled by this
          // same app every 30 seconds, was reporting
          // `{state:"none", detail:"no model server answered; still checking every 30s"}`.
          //
          // `cachedReadiness()` is the most recent /health this process saw, so
          // the FIRST paint already names the cause. The probe below then
          // re-measures and rewrites this same message when the live machine
          // disagrees with the cache.
          return {
            ...m,
            content: envelope,
            status: 'failed' as const,
          };
        }),
      );

      // Confirm against the live machine and correct the sentence if the cached
      // /health was stale. Fire-and-forget on purpose: onError must not await,
      // or the bubble stays blank while three IPC round trips run. Scoped to
      // the message it already wrote, so a concurrent stream's error is not
      // overwritten, and it only touches a message that is STILL the error it
      // put there.
      //
      // probeModelReadiness never calls `fetch` -- every probe crosses the
      // preload bridge, so no socket is opened from the renderer.
      void probeModelReadiness().then((live) => {
        // The refusal is re-supplied: it is a fact about what the SERVER
        // decided, and a fresh probe of THIS machine is not evidence that
        // decision changed. Dropping it here would have the live probe quietly
        // overwrite the refusal's sentence and its buttons with a readiness
        // sentence a second later — the same failure this row is about,
        // rebuilt inside the correction path.
        const fresh = chatErrorEnvelope(live, error.message, refusal);
        updateMessagesForConv(convId, (msgs) =>
          msgs.map((m) => {
            if (m.id !== msgId) return m;
            if (m.content.type !== 'error') return m;
            if (m.content.message === fresh.message) return m;
            return { ...m, content: fresh };
          }),
        );
        // The sidebar's error line reads this. Both surfaces move together or
        // they end up telling the user two different stories about one failure.
        useConversationStore.setState({ error: fresh.message });
      });

      useConversationStore.setState({ error: envelope.message });

      if (thinkingTimerRef.current) {
        clearTimeout(thinkingTimerRef.current);
        thinkingTimerRef.current = null;
      }
      thinkingBufferRef.current = '';

      streamingMsgIdRef.current = null;
      streamingConvIdRef.current = null;
      setStreamingConvId(null);
      userMsgIdRef.current = null;
      userTextRef.current = null;
      // P0-104: a failed turn must not lend its route to the next one.
      routingInfoRef.current = null;
      isResearchTurnRef.current = false;
      researchFailedRef.current = false;
      persistedResearchMsgIdRef.current = null;
      toolsEnabledForTurnRef.current = false;
    },
  });

  /**
   * Is a stream in flight right now?
   *
   * Derived HERE, immediately after the hook that produces `streamingState`,
   * rather than 400 lines further down where it used to sit. FINISH.md P3-27
   * needs `regenerateResponse` to be able to see it, and a callback cannot read
   * a `const` declared after it -- the dependency array is evaluated during
   * render, so a later declaration is a temporal-dead-zone ReferenceError, not
   * a stale value.
   *
   * A plain value and not a ref on purpose: the ref-mirror pattern used further
   * down (`isStreamingRef.current = isStreaming` during render) is the shape
   * the react-hooks rules flag, and adding a second one to work around
   * ordering would be paying that cost twice for a value that is already in
   * this scope.
   */
  const isStreaming =
    streamingState === 'connecting' ||
    streamingState === 'streaming' ||
    streamingState === 'reconnecting';

  // Abort any in-flight stream and clear pending timers when the component
  // unmounts to prevent state updates after unmount (memory leak).
  useEffect(() => {
    return () => {
      cancelStream();
      if (thinkingTimerRef.current) {
        clearTimeout(thinkingTimerRef.current);
        thinkingTimerRef.current = null;
      }
    };
  }, [cancelStream]);

  const sendMessage = useCallback(
    async (rawText: string, parentId?: string, fileIds?: string[], metadata?: SendMetadata): Promise<void> => {
      // FINISH.md P0-1681 — DOOR 1 of 3: the user's own text.
      //
      // `packages/shared/src/sanitize.ts` has stripped bidi overrides from
      // titles, previews and templates since VAL-C02 was filed, and there were
      // ZERO sanitize imports anywhere under features/chat or hooks. Paste is
      // the door everyone looks at, and it moved: `use-paste-handler.ts` is
      // gone and the handler now lives in `tiptap-editor.tsx` as a ProseMirror
      // `editorProps.handlePaste` (which is why `grep onPaste` finds nothing),
      // and it ends `return false // Let Tiptap handle text/HTML paste
      // natively`. So `invoice<U+202E>gnp.exe` went from the clipboard into the
      // editor, into the store, and into the model's context verbatim, and it
      // renders as `invoiceexe.png`.
      //
      // The filter is HERE rather than in the paste handler on purpose. Paste
      // is one of at least five ways text reaches this call -- typing, a
      // restored draft (`setContent`), ArrowUp recall, a suggestion chip, a
      // retry -- and guarding the clipboard would have left the other four
      // open while looking closed. This is the single point every one of them
      // funnels through before a message exists or a byte reaches the wire.
      const text = sanitizeMessageText(rawText);
      const convId = useConversationStore.getState().activeConversationId;
      if (!convId) {
        throw new Error('No active conversation');
      }

      const conv = useConversationStore.getState().activeConversation;
      const uiModelId = conv?.model ?? 'auto';

      // Resolve the UI model ID to backend-compatible model + thinking depth
      const { backendId: model, thinkingDepth: modelThinkingDepth } = resolveModel(uiModelId);

      // Thinking depth precedence: explicit per-message metadata, then the
      // conversation's model selection, then the user's Settings default.
      // The settings default is LAST so it never overrides a deliberate
      // per-conversation choice — and it is present at all so the preference
      // actually reaches the wire instead of being stored and ignored.
      const resolvedDepth =
        metadata?.thinkingDepth ?? modelThinkingDepth ?? readEffort();
      // Wave 17: Collect all enabled skill IDs for multi-skill injection
      const enabledSkillIds = useSkillsStore.getState().skills
        .filter(s => s.enabled)
        .map(s => s.id);

      const effectiveMetadata: SendMetadata = {
        ...metadata,
        conversationId: convId,
        thinkingDepth: resolvedDepth,
        // Only meaningful when the agentic loop runs, but harmless otherwise —
        // the server ignores it on non-tool turns. Sent unconditionally so the
        // setting is not silently inert depending on which path a turn takes.
        maxIterations: metadata?.maxIterations ?? readAgentIterations(),
        extendedThinking: !!resolvedDepth || undefined,
        fileIds: fileIds && fileIds.length > 0 ? fileIds : undefined,
        speculativeModel: metadata?.speculativeModel,
        skillIds: metadata?.skillIds ?? (enabledSkillIds.length > 0 ? enabledSkillIds : undefined),
      };

      // Reset thinking buffer for this new message
      thinkingBufferRef.current = '';
      isResearchTurnRef.current = !!effectiveMetadata.researchMode;
      researchFailedRef.current = false;
      persistedResearchMsgIdRef.current = null;
      toolsEnabledForTurnRef.current = Boolean(effectiveMetadata.toolsEnabled);

      // BUG-4 FIX: Increment stream generation to invalidate any pending RAFs from prior streams
      streamGenRef.current += 1;

      // Track which conversation is streaming
      streamingConvIdRef.current = convId;
      setStreamingConvId(convId);

      // BB8: Immediately set a provisional title from the opening words of the
      // question so a slow local answer or multi-minute Research run does not
      // leave the sidebar and header stuck on "New conversation".
      applyProvisionalTitleIfUntouched(convId, text);

      // 1. Optimistically add the user message
      // BUG-025 FIX: Use getActivePath() to find the tail of the active branch,
      // then use that as parent_id. The old code walked backwards through the
      // flat messages array, which could pick a message from a sibling branch
      // (creating a branch instead of a continuation). Now we follow the
      // active_child_id chain from the root to find the actual last message on
      // the visible path.
      const effectiveParentId =
        parentId ??
        (() => {
          const state = useConversationStore.getState();
          const msgs = state.messages;
          const rootId = state.activeConversation?.root_id;
          if (rootId) {
            const activePath = getActivePath(msgs, rootId);
            // Walk backwards from the tail to find a real (persisted) message
            for (let i = activePath.length - 1; i >= 0; i--) {
              const id = activePath[i].id;
              if (!id.startsWith('streaming-') && !id.startsWith('optimistic-')) {
                return id;
              }
            }
          }
          // Fallback: walk backwards through the flat array (for new conversations
          // where root_id may not be set yet)
          for (let i = msgs.length - 1; i >= 0; i--) {
            const id = msgs[i].id;
            if (!id.startsWith('streaming-') && !id.startsWith('optimistic-')) {
              return id;
            }
          }
          return undefined;
        })();

      const userContent: MessageContent = { type: 'text', text };
      const userMsg = await addMessage({
        parent_id: effectiveParentId,
        role: 'user',
        content: userContent,
        ...(fileIds && fileIds.length > 0 ? { file_ids: fileIds } : {}),
        ...(effectiveMetadata.attachments ? { metadata: { attachments: effectiveMetadata.attachments } } : {}),
      });

      // Store the real backend ID so the assistant persist can reference it
      userMsgIdRef.current = userMsg.id;
      userTextRef.current = text;
      // The marking THIS send was made under. Read here rather than at
      // auto-title time because auto-title fires after the stream ends, by
      // which point the user may be looking at a different conversation and
      // the store's activeConversation is somebody else's marking.
      userClassificationRef.current = classificationRef.current ?? null;

      // 2. Create a placeholder assistant message for streaming
      // CHAT-H04: Use crypto.randomUUID() instead of Date.now() to prevent collision
      const streamingId = `streaming-${crypto.randomUUID()}`;
      streamingMsgIdRef.current = streamingId;

      const assistantPlaceholder: Message = {
        id: streamingId,
        conversation_id: convId,
        parent_id: userMsg.id,
        active_child_id: null,
        role: 'assistant',
        content: { type: 'text', text: '' },
        model,
        tier: null,
        tokens_input: null,
        tokens_output: null,
        cost: null,
        created_at: new Date().toISOString(),
        edited_at: null,
        status: 'pending',
        metadata: null,
      };

      // BUG-025 FIX: Also update the user message's active_child_id to point to
      // this assistant placeholder, so getActivePath() includes it in the branch.
      useConversationStore.setState((state) => ({
        messages: state.messages
          .map((m) =>
            m.id === userMsg.id ? { ...m, active_child_id: streamingId } : m,
          )
          .concat(assistantPlaceholder),
      }));

      // 3. Build the message history for the LLM
      //
      // FINISH.md P3-58. This read the FLAT `messages` array, which is the whole
      // TREE. It was correct only for as long as `editMessageAsBranch` deleted
      // every sibling the instant an edit created one, which kept the tree a
      // line. Editing now leaves a real branch behind, and the flat array is a
      // transcript that never happened: both versions of an edited question,
      // plus the answer to the one the user discarded. Resolved by the same
      // function the transcript on screen uses, so the model is sent what the
      // user is looking at.
      const messages = conversationVisiblePath(
        useConversationStore.getState().messages,
        useConversationStore.getState().activeConversation?.root_id,
      );
      const chatMessages: ChatMessage[] = messages
        .filter(
          (m): m is Message & { content: { type: 'text'; text: string } } =>
            m.content.type === 'text' && m.id !== streamingId,
        )
        .map((m) => ({
          id: m.id,
          role: m.role as 'user' | 'assistant' | 'system',
          content: llmContentForMessage(m),
          timestamp: new Date(m.created_at).getTime(),
        }));

      // Inject user personalization (nickname, role, preferences) as a system
      // message at the beginning of the history. The backend prepends its own
      // identity system prompt, so this will appear right after it.
      const personalization = buildPersonalizationMessage();
      if (personalization) {
        chatMessages.unshift(personalization);
      }

      // Project context is injected server-side via the X-Project-Id header
      // (see injectProjectContext in project_handlers.go). Do NOT also inject
      // it client-side, as that would double the context in the prompt.

      // 4. Start the SSE stream with metadata
      effectiveMetadata.messageId = streamingId;
      await startStream(chatMessages, model, effectiveMetadata);
    },
    [addMessage, startStream],
  );

  // BUG-014 FIX: Regenerate streams a new assistant response for an existing
  // user message without creating a duplicate user message bubble.
  const regenerateResponse = useCallback(
    async (parentUserMsgId: string, metadata?: SendMetadata): Promise<void> => {
      // FINISH.md P3-27. Regenerate is the OTHER way into `startStream`, and it
      // is the unguarded one.
      //
      // The composer path goes through `enqueueOrSend`, which parks a send that
      // arrives mid-stream. This one called `startStream` directly with no
      // `isStreaming` check -- and the Retry/Regenerate action bar is hidden
      // only on the STREAMING bubble, so every other message in the transcript
      // kept a live Regenerate button for the whole duration of a stream. One
      // click started a second stream on top of the first.
      //
      // It returns rather than queueing: a regenerate is a request to replace
      // an answer that is on screen now, and firing it minutes later when the
      // current stream happens to finish is not what the click meant. The
      // button reappears the moment streaming ends.
      if (isStreaming) return;

      const convId = useConversationStore.getState().activeConversationId;
      if (!convId) {
        throw new Error('No active conversation');
      }

      const conv = useConversationStore.getState().activeConversation;
      const uiModelId = conv?.model ?? 'auto';
      const { backendId: model, thinkingDepth: modelThinkingDepth2 } = resolveModel(uiModelId);
      // Same precedence as the send path — a regenerate must not silently
      // drop to a different effort than the message it is replacing.
      const resolvedDepth2 =
        metadata?.thinkingDepth ?? modelThinkingDepth2 ?? readEffort();

      // Wave 17: Collect all enabled skill IDs for regeneration
      const regenSkillIds = useSkillsStore.getState().skills
        .filter(s => s.enabled)
        .map(s => s.id);

      const effectiveMetadata: SendMetadata = {
        ...metadata,
        conversationId: convId,
        thinkingDepth: resolvedDepth2,
        extendedThinking: !!resolvedDepth2 || undefined,
        speculativeModel: metadata?.speculativeModel,
        skillIds: metadata?.skillIds ?? (regenSkillIds.length > 0 ? regenSkillIds : undefined),
      };

      // Reset thinking buffer and prior turn routing info so regenerating
      // (e.g. "Run with Tools") never inherits stale tools_off_for_execution.
      thinkingBufferRef.current = '';
      routingInfoRef.current = null;
      isResearchTurnRef.current = !!effectiveMetadata.researchMode;
      researchFailedRef.current = false;
      persistedResearchMsgIdRef.current = null;
      toolsEnabledForTurnRef.current = Boolean(
        effectiveMetadata.toolsEnabled ?? useToolsStore.getState().toolsEnabled,
      );

      // BUG-4 FIX: Increment stream generation to invalidate any pending RAFs from prior streams
      streamGenRef.current += 1;

      // Track which conversation is streaming
      streamingConvIdRef.current = convId;
      setStreamingConvId(convId);

      // Point to the existing user message so the onComplete handler persists
      // the assistant response with the correct parent_id.
      userMsgIdRef.current = parentUserMsgId;

      // Create a placeholder assistant message for streaming
      const streamingId = `streaming-${crypto.randomUUID()}`;
      streamingMsgIdRef.current = streamingId;

      const assistantPlaceholder: Message = {
        id: streamingId,
        conversation_id: convId,
        parent_id: parentUserMsgId,
        active_child_id: null,
        role: 'assistant',
        content: { type: 'text', text: '' },
        model,
        tier: null,
        tokens_input: null,
        tokens_output: null,
        cost: null,
        created_at: new Date().toISOString(),
        edited_at: null,
        status: 'pending',
        metadata: null,
      };

      // THE PREVIOUS ANSWER IS KEPT AS A SIBLING, not deleted.
      //
      // This used to filter the active assistant child out before adding the
      // new placeholder, so a regenerate destroyed the answer it replaced:
      // measured in the packaged build as a real request whose branch counter
      // never moved off 2/2, with no way back to what had been on screen.
      //
      // Everything needed to show both was already here. branch-navigator.tsx
      // filters siblings by role and names this exact case in its own comment
      // -- "two user edits or two assistant regenerations" -- it is mounted on
      // every bubble, and an edit already produces this shape for user
      // messages. One filter stood between the two halves.
      //
      // BUG-2's concern was PRESERVING siblings ("not ALL assistant branches"),
      // so not removing one honours it rather than undoing it. BUG-026's
      // active_child_id repoint is untouched below and is what makes the NEW
      // answer the visible one: getActivePath walks that pointer, so the older
      // siblings sit off the active path until the navigator selects one.
      useConversationStore.setState((state) => ({
        messages: [
          ...state.messages.map((m) =>
            m.id === parentUserMsgId
              ? { ...m, active_child_id: streamingId }
              : m,
          ),
          assistantPlaceholder,
        ],
      }));

      // Build message history from the VISIBLE PATH, which is now the only
      // thing keeping the replaced answer out of the prompt.
      //
      // FINISH.md P3-58, the same defect as in `sendMessage` above: the flat
      // array is the TREE. Regenerating an answer inside a conversation the user
      // has edited would otherwise hand the model every abandoned branch as
      // though it were part of the conversation.
      //
      // That resolution carries more weight since the answer being regenerated
      // stopped being deleted: it is a sibling in this array now, and sending it
      // would ask the model to redo an answer while showing it that answer.
      // `conversationVisiblePath` follows active_child_id, which was repointed at
      // the placeholder above, so the sibling falls off the path.
      const messages = conversationVisiblePath(
        useConversationStore.getState().messages,
        useConversationStore.getState().activeConversation?.root_id,
      );
      const chatMessages: ChatMessage[] = messages
        .filter(
          (m): m is Message & { content: { type: 'text'; text: string } } =>
            m.content.type === 'text' &&
            m.id !== streamingId &&
            !(m.role === 'assistant' && m.parent_id === parentUserMsgId),
        )
        .map((m) => ({
          id: m.id,
          role: m.role as 'user' | 'assistant' | 'system',
          content: llmContentForMessage(m),
          timestamp: new Date(m.created_at).getTime(),
        }));

      // Inject user personalization for regeneration as well
      const personalization = buildPersonalizationMessage();
      if (personalization) {
        chatMessages.unshift(personalization);
      }

      // Project context is injected server-side via X-Project-Id header.

      // Start the SSE stream
      effectiveMetadata.messageId = streamingId;
      await startStream(chatMessages, model, effectiveMetadata);
    },
    [startStream, isStreaming],
  );

  // Queue state lives above cancel() because cancel() clears it: Stop must not
  // leave messages lined up behind a stream the user just stopped.
  //
  // The full queue rationale is in the "message queue while streaming" section
  // below, which is where the queue is actually driven.
  const messageQueueRef = useRef<Array<{
    text: string;
    parentId?: string;
    fileIds?: string[];
    metadata?: SendMetadata;
    convId: string;
  }>>([]);
  const [queueLength, setQueueLength] = useState(0);

  const cancel = useCallback(() => {
    // Stop clears anything queued behind the current stream. Leaving the queue
    // in place would either fire the next message (which is what Stop was
    // doing) or strand items the badge still counts as pending but which can
    // never be sent.
    //
    // The queued text is NOT thrown away. It is text the user typed and never
    // got back, so discarding it to honour the button would trade one silent
    // loss for another. Each item goes back into the composer draft for the
    // conversation it was composed in — which is not necessarily the active
    // one, since a queued send remembers where it came from.
    if (messageQueueRef.current.length > 0) {
      const discarded = messageQueueRef.current;
      messageQueueRef.current = [];
      setQueueLength(0);

      const byConversation = new Map<string, string[]>();
      for (const item of discarded) {
        const list = byConversation.get(item.convId) ?? [];
        list.push(item.text);
        byConversation.set(item.convId, list);
      }
      for (const [conv, texts] of byConversation) {
        restoreDraft(conv, texts);
      }
    }

    // BUG-1 FIX: Capture ref values BEFORE calling cancelStream(), because
    // cancelStream() may synchronously trigger error callbacks that null these refs.
    const msgId = streamingMsgIdRef.current;
    const convId = streamingConvIdRef.current;
    // Captured for the same reason as the two above: `cancelStream()` can
    // synchronously run error callbacks that null the refs.
    const parentUserMsgId = userMsgIdRef.current;
    cancelStream();
    if (msgId && convId) {
      // BUG-016 FIX: Route cancel to the correct conversation.
      updateMessagesForConv(convId, (msgs) =>
        msgs.map((m) =>
          m.id === msgId ? { ...m, status: 'cancelled' as const } : m,
        ),
      );

      // ---------------------------------------------------------------------
      // FINISH.md P0-239 — Stop worked and then threw the answer away.
      //
      // The stop itself was correct: 322 characters, flat across ten samples in
      // the packaged build. But the persistence POST lived ONLY on the
      // completion path, so this function marked `status:'cancelled'` in memory
      // and wrote nothing. Reopen the conversation and the text the user had
      // just finished reading was gone, replaced by chat-layout's *"The
      // assistant didn't reply — likely interrupted."* — which fires precisely
      // because the last persisted message is the user's.
      //
      // "I have seen enough" is the most common way a person ends a long
      // answer, so this was the most common way the product destroyed work the
      // user could see. Same shape as P0-238: work the user can see is never
      // written durably while the UI keeps describing it.
      //
      // WHAT IS WRITTEN, AND WHAT IS NOT
      //   - Nothing at all when there is no text. A turn stopped before the
      //     first token produced no answer, and inventing an empty assistant
      //     message would make the transcript claim a reply that never existed.
      //     The interrupted banner is the honest output for that case and it
      //     still appears.
      //   - `finishReason: 'stopped'` goes in metadata beside the rest of the
      //     per-message facts, so the reopened conversation SAYS the text is a
      //     fragment. Persisting a partial answer that reloads looking complete
      //     is the exact defect P0-215 exists to prevent; fixing P0-239 without
      //     this would have reintroduced it through the back door.
      //   - Every optional field is OMITTED rather than zeroed, matching the
      //     completion path's rule: a turn cancelled early has no model, no
      //     tier and no cost, and the honest record of that is their absence.
      // ---------------------------------------------------------------------
      const stopped = getMessagesForConv(convId).find((m) => m.id === msgId);
      const rawStoppedText =
        stopped && stopped.content.type === 'text' ? stopped.content.text : '';
      const stoppedText = stripInternalReasoningMarkup(rawStoppedText, { stoppedByUser: true });
      {
        const prevMeta = { ...((stopped?.metadata ?? {}) as Record<string, unknown>) };
        delete prevMeta.memory_used;
        const hasRealParentId = parentUserMsgId && !parentUserMsgId.startsWith('streaming-');
        apiFetch<Message>(`/conversations/${convId}/messages`, {
          method: 'POST',
          body: JSON.stringify({
            role: 'assistant',
            content: { type: 'text', text: stoppedText },
            ...(hasRealParentId ? { parent_id: parentUserMsgId } : {}),
            metadata: { ...prevMeta, finishReason: STOPPED_BY_USER_FINISH_REASON },
            ...(stopped?.model ? { model: stopped.model } : {}),
            ...(stopped?.tier ? { tier: stopped.tier } : {}),
            ...(typeof stopped?.tokens_input === 'number' && stopped.tokens_input > 0
              ? { tokens_input: stopped.tokens_input }
              : {}),
            ...(typeof stopped?.tokens_output === 'number' && stopped.tokens_output > 0
              ? { tokens_output: stopped.tokens_output }
              : {}),
            // No `cost` -- FINISH.md P3-3220. The server prices the turn
            // from the model and the two token counts above. Sending one
            // from here would be sending the number the client used to
            // compute out of a table that no longer exists.
          }),
        })
          .then((savedMsg) => {
            // Same id swap as the completion path (BUG-025): without it the
            // `active_child_id` chain still points at the streaming-* id and
            // `getActivePath` cannot walk past this turn.
            updateMessagesForConv(convId, (msgs) =>
              msgs.map((m) => {
                if (m.id === msgId) {
                  return {
                    ...m,
                    id: savedMsg.id,
                    metadata: {
                      ...((m.metadata ?? {}) as Record<string, unknown>),
                      finishReason: STOPPED_BY_USER_FINISH_REASON,
                    },
                  };
                }
                if (m.active_child_id === msgId) return { ...m, active_child_id: savedMsg.id };
                return m;
              }),
            );
          })
          .catch((e) => {
            // Loud, and it does NOT pretend the text is safe. The in-memory
            // copy survives until the conversation is reloaded, which is
            // exactly the state this row is about, so it must be visible.
            console.error('[useSendMessage] Failed to persist the stopped answer:', e);
          });
      }

      streamingMsgIdRef.current = null;
      streamingConvIdRef.current = null;
      setStreamingConvId(null);
      isResearchTurnRef.current = false;
      researchFailedRef.current = false;
      persistedResearchMsgIdRef.current = null;
      toolsEnabledForTurnRef.current = false;
    }
    // Clear thinking buffer timer to prevent state updates after cancel
    if (thinkingTimerRef.current) {
      clearTimeout(thinkingTimerRef.current);
      thinkingTimerRef.current = null;
    }
    thinkingBufferRef.current = '';
    // If research was active, transition to error so the ResearchCard
    // stops showing "In progress" after the user cancelled.
    const researchPhase = useResearchStore.getState().phase;
    if (researchPhase !== 'idle' && researchPhase !== 'complete' && researchPhase !== 'error') {
      useResearchStore.getState().setError('Cancelled by user');
    }
    // If agentic tool use was active, complete it on cancel.
    if (useToolsStore.getState().isAgenticActive) {
      useToolsStore.getState().completeAgentic();
    }
  }, [cancelStream]);

  // `isStreaming` is derived immediately after useStreamingChat above (P3-27).

  // -------------------------------------------------------------------------
  // Polish wave 4: message queue while streaming.
  //
  // Without a queue, anything the user types during a stream is either
  // visually blocked (Send button disabled) or silently swallowed. The
  // queue lets the user line up follow-ups; each is auto-fired the moment
  // the current stream reaches a terminal state.
  //
  // Per-queue-item we snapshot the activeConversationId so a queued send
  // routes back to the conversation it was composed in — even if the user
  // switches to another conversation while it's pending.
  // -------------------------------------------------------------------------
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;

  const enqueueOrSend = useCallback(
    async (
      text: string,
      parentId?: string,
      fileIds?: string[],
      metadata?: SendMetadata,
    ): Promise<void> => {
      if (isStreamingRef.current) {
        const convId = useConversationStore.getState().activeConversationId;
        if (!convId) {
          throw new Error('No active conversation');
        }
        messageQueueRef.current.push({ text, parentId, fileIds, metadata, convId });
        setQueueLength(messageQueueRef.current.length);
        return;
      }
      await sendMessageRef.current(text, parentId, fileIds, metadata);
    },
    [],
  );

  // Drain the queue exactly once whenever a stream transitions to a terminal
  // state. We compare against the previous value so we only fire on the edge
  // (not every re-render while the state stays in 'complete').
  const prevStreamingStateRef = useRef(streamingState);
  useEffect(() => {
    const wasInFlight = ['connecting', 'streaming', 'reconnecting'].includes(
      prevStreamingStateRef.current,
    );
    // 'cancelled' is deliberately NOT a drain trigger. Stop means stop: with
    // three messages queued, pressing Stop used to abort the current answer and
    // immediately fire the next one, so the button appeared to do nothing —
    // the user had to press it once per queued message to actually halt.
    const isDone = ['complete', 'idle', 'error'].includes(streamingState);
    prevStreamingStateRef.current = streamingState;
    if (!wasInFlight || !isDone) return;
    if (messageQueueRef.current.length === 0) return;
    const next = messageQueueRef.current.shift()!;
    setQueueLength(messageQueueRef.current.length);
    // Route back to the conversation the queued message was composed in.
    const currentConvId = useConversationStore.getState().activeConversationId;
    if (next.convId !== currentConvId) {
      useConversationStore.getState().setActiveConversation(next.convId);
    }
    // Defer to the next event-loop turn so React can settle the
    // streamingState transition before we kick off a new stream.
    setTimeout(() => {
      void sendMessageRef.current(next.text, next.parentId, next.fileIds, next.metadata);
    }, 50);
  }, [streamingState]);

  return {
    sendMessage: enqueueOrSend,
    regenerateResponse,
    isStreaming,
    isSpeculative,
    streamingConvId,
    streamingModel: activeModel,
    cancel,
    lastRoutingInfo,
    lastModelUpgrade,
    lastWebSearchStatus,
    queueLength,
    reconnectAttempt,
    reconnectMax,
  };
}
