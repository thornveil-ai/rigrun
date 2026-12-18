// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// CHAT-C04: Added connection timeout (30s) and inter-chunk response timeout
// (120s) to prevent indefinite SSE stream hangs. Timeouts are managed via
// AbortController with a rolling timer that resets on each received chunk.

import { applyContentDelta } from './content-accumulator';
// FINISH.md P0-1681 — door 2 of 3, the model's answer. See the CONTENT_DELTA
// case and the non-streaming JSON path below.
import { sanitizeMessageText } from '@rigrun/shared/sanitize';
import { useState, useRef, useCallback, useEffect } from 'react';

import {
  parseServerRefusal,
  type ServerRefusal,
} from '@/features/chat/model-readiness';
import { getToken, refreshAuthToken, getChatCompletionsBase, refreshRollingMemoryCache } from '@/lib/api';
import { readMaxTokens } from '@/lib/capability-prefs';
import { getStylePreset, DEFAULT_STYLE_ID } from './components/style-presets';
import { useCustomStylesStore } from './stores/customStylesStore';
import {
  StreamMultiplexer,
  SSE_EVENT,
  reportUnhandledSSEEvent,
  type SSEEvent,
  type SSEClientState,
} from '@rigrun/network';
import type {
  MessageStartEvent,
  ContentDeltaEvent,
  ContentStopEvent,
  StreamErrorEvent,
  ThinkingDeltaEvent,
  ThinkingStopEvent,
  WebSearchStatusEvent,
  MemoryUsedEvent,
} from '@rigrun/network';
import type {
  StreamingState,
  ChatMessage,
  SendMetadata,
  UseStreamingChatOptions,
  RoutingInfo,
  ModelUpgradeInfo,
  ThinkingMetadata,
} from './types';

/**
 * Builds the request `messages` array, prepending the selected style preset's
 * fragment as a system message. The 'Use style' presets used to be a placebo —
 * the id was sent as `style` but the backend never read it (req.Style has no
 * consumers) and the fragments live only client-side. Injecting the fragment as
 * a system message makes the styles actually take effect, no backend change.
 */
function buildStyledMessages(
  messages: ReadonlyArray<{ role: string; content: string }>,
  stylePresetId: string | undefined,
): Array<{ role: string; content: string }> {
  const base = messages.map(({ role, content }) => ({ role, content }));
  if (!stylePresetId || stylePresetId === DEFAULT_STYLE_ID) return base;
  const fragment =
    getStylePreset(stylePresetId).fragment ||
    useCustomStylesStore.getState().styles.find((s) => s.id === stylePresetId)?.fragment ||
    '';
  return fragment ? [{ role: 'system', content: fragment }, ...base] : base;
}

// ---------------------------------------------------------------------------
// OpenAI SSE Adapter
//
// The Go backend sends OpenAI-compatible SSE chunks:
//   data: {"id":"...","choices":[{"delta":{"content":"token"},"finish_reason":null}]}
// Without named event: fields, so the SSE parser yields event.event = "message".
//
// The frontend handler (handleSSEEvent) expects named events:
//   event: message_start  → { id, model, role }
//   event: content_delta  → { content, index }
//   event: content_stop   → { finish_reason, usage }
//   event: error          → { code, message }
//
// This adapter converts OpenAI chunks into the expected named event format.
// ---------------------------------------------------------------------------

interface OpenAIChoice {
  index: number;
  delta: {
    role?: string;
    content?: string;
    // Reasoning models (Nemotron 3 Super, DeepSeek-R1, Qwen3, gpt-oss) split
    // their chain of thought out of `content` when the server runs a
    // reasoning parser (vLLM `--reasoning-parser`). Those deltas arrive with
    // content empty and reasoning_content populated.
    //
    // This field was previously absent from the type AND unhandled below, so
    // every reasoning token was dropped on the floor: the UI saw a long run
    // of deltas with nothing renderable, showed a placeholder the whole time,
    // then painted the finished answer in one frame. That is the "it says
    // Generating response and then snaps onto the screen" behavior — the
    // model WAS streaming, the client just had nowhere to put it.
    //
    // `reasoning` is the alias some OpenAI-compatible shims emit.
    reasoning_content?: string;
    reasoning?: string;
  };
  finish_reason: string | null;
}

interface OpenAIChunk {
  id: string;
  model: string;
  choices: OpenAIChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

/**
 * Per-stream adapter state.
 *
 * The OpenAI wire format has no "thinking started" / "thinking ended"
 * markers — it just stops sending reasoning_content and starts sending
 * content. Detecting those edges needs one bit of memory across chunks,
 * so the adapter takes a state object owned by the caller (one per stream).
 */
interface AdapterState {
  thinkingOpen: boolean;
}

function createAdapterState(): AdapterState {
  return { thinkingOpen: false };
}

function adaptOpenAIEvent(event: SSEEvent, state: AdapterState): SSEEvent[] {
  // Pass through events that are already named (not default "message")
  if (event.event !== 'message') return [event];

  // [DONE] marker ends the stream
  if (event.data === '[DONE]') {
    return [];
  }

  let chunk: OpenAIChunk;
  try {
    chunk = JSON.parse(event.data);
  } catch {
    return [];
  }

  const choice = chunk.choices?.[0];
  if (!choice) return [event];

  const delta = choice.delta ?? {};
  const results: SSEEvent[] = [];

  // BUG-3 FIX: Emit message_start whenever delta.role is present, regardless
  // of whether delta.content is also present in the same chunk. Previously the
  // condition `delta.role && !delta.content` would skip message_start when both
  // role and content arrived together, leaving the stream stuck in 'connecting'.
  if (delta.role) {
    results.push({
      ...event,
      event: SSE_EVENT.MESSAGE_START,
      data: JSON.stringify({ id: chunk.id, model: chunk.model, role: delta.role }),
    });
  }

  // Final chunk: has finish_reason → content_stop
  if (choice.finish_reason) {
    // A stream can end while thinking is still open — a reasoning model that
    // hits max_tokens mid-thought, or is cancelled. Close the block first or
    // the ThinkingBlock stays spinning forever after the stream is done.
    if (state.thinkingOpen) {
      state.thinkingOpen = false;
      results.push({
        ...event,
        event: SSE_EVENT.THINKING_STOP,
        data: JSON.stringify({}),
      });
    }
    results.push({
      ...event,
      event: SSE_EVENT.CONTENT_STOP,
      data: JSON.stringify({ finish_reason: choice.finish_reason, usage: chunk.usage }),
    });
    return results;
  }

  // Reasoning → the EXISTING thinking event family, so the ThinkingBlock the
  // app already renders lights up instead of needing a parallel mechanism.
  // Emitted before the content check so a delta carrying both surfaces the
  // thinking first, in the order the model produced it.
  const reasoningText = delta.reasoning_content ?? delta.reasoning;
  if (reasoningText !== undefined && reasoningText !== '') {
    if (!state.thinkingOpen) {
      state.thinkingOpen = true;
      results.push({
        ...event,
        event: SSE_EVENT.THINKING_START,
        data: JSON.stringify({ block_id: chunk.id }),
      });
    }
    results.push({
      ...event,
      event: SSE_EVENT.THINKING_DELTA,
      data: JSON.stringify({ content: reasoningText }),
    });
  }

  // First real content after a reasoning run closes the thinking block. The
  // wire format gives no explicit end marker — the transition from
  // reasoning_content to content IS the marker.
  if (state.thinkingOpen && delta.content !== undefined && delta.content !== '') {
    state.thinkingOpen = false;
    results.push({
      ...event,
      event: SSE_EVENT.THINKING_STOP,
      data: JSON.stringify({}),
    });
  }

  // Content chunk: has delta.content → content_delta
  // This now also fires when role+content arrive in the same delta.
  if (delta.content !== undefined && delta.content !== '') {
    results.push({
      ...event,
      event: SSE_EVENT.CONTENT_DELTA,
      // generation_id is the upstream response id. It is carried so the
      // accumulator can tell "more of the same answer" from "a second answer",
      // which is what a reconnect produces.
      data: JSON.stringify({
        content: delta.content,
        index: choice.index ?? 0,
        generation_id: chunk.id,
      }),
    });
  }

  // Empty delta (happens between role and first content sometimes)
  return results;
}

const MAX_SSE_FAILURES = 3;

// ---------------------------------------------------------------------------
// CHAT-C04: Timeout constants for SSE streams
// ---------------------------------------------------------------------------

/** Maximum time to wait for the initial SSE connection (30 seconds). */
const CONNECTION_TIMEOUT_MS = 30_000;

/** Maximum time to wait between SSE data chunks (120 seconds). */
const RESPONSE_TIMEOUT_MS = 120_000;

/** Extended timeout for research mode — multi-agent research can have long gaps (5 minutes). */
const RESEARCH_TIMEOUT_MS = 300_000;

/** Extended timeout for extended thinking — model loading + CoT prompt processing (3 minutes). */
const EXTENDED_THINKING_TIMEOUT_MS = 180_000;

/** Timeout for non-streaming fallback requests (30 seconds). */
const NON_STREAMING_TIMEOUT_MS = 30_000;

/**
 * Reconnect budget for an ordinary chat stream.
 *
 * FINISH.md P3-31. The number the client actually uses and the number the
 * banner counts to have to be THE SAME NUMBER, so there is one of them. It is
 * NOT sse-client.ts's DEFAULT_MAX_RECONNECT_ATTEMPTS (5) -- this hook overrides
 * that on every createStream call, which is what made the banner's "(3/5)" a
 * fiction.
 */
const STREAM_RECONNECT_ATTEMPTS = 3;

/**
 * Reconnect budget for a RESEARCH stream: none.
 *
 * A reconnect re-POSTs the request, which starts a brand-new multi-minute
 * research run (duplicate work, duplicate conversation). The server persists
 * the completed report regardless of the live connection, so a transient drop
 * ends the live view and the report arrives via the reconcile poller.
 */
const RESEARCH_RECONNECT_ATTEMPTS = 0;

/**
 * The server's RFC 7807 refusal carried on a stream error, or null.
 *
 * FINISH.md P0-197. `SSEHttpError` (packages/network) now attaches the problem
 * body it used to discard, and `humanizeStreamError` wraps errors in a NEW
 * Error whose `cause` is the original — so the refusal is one hop away by the
 * time `useSendMessage.onError` sees it. This is the one function that knows
 * how to reach it, and every consumer goes through it rather than reaching
 * into `cause` by hand.
 *
 * One level of unwrapping, deliberately: `cause` chains longer than that mean
 * something re-wrapped an already-wrapped error, and following an unbounded
 * chain would be guessing at a structure nothing in this file creates.
 */
export function streamErrorRefusal(error: unknown): ServerRefusal | null {
  if (typeof error !== 'object' || error === null) return null;
  const direct = parseServerRefusal((error as { problem?: unknown }).problem);
  if (direct) return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) return null;
  return parseServerRefusal((cause as { problem?: unknown }).problem);
}

/**
 * Map raw stream/fetch errors to user-facing strings.
 *
 * Without this, the error bubble shows whatever the browser threw, which is
 * almost always "Failed to fetch" — accurate but useless. We translate the
 * most common cases into plain-English text with a hint about what to check.
 * The original error is left untouched (we just wrap the user-visible
 * message), so logs and telemetry still capture the raw cause.
 *
 * Exported for FINISH.md P0-197's falsification test, which has to assert the
 * SENTENCE a refusal now produces and the sentence it must no longer produce.
 * The hook's own call sites are unchanged and no product code imports it.
 */
export function humanizeStreamError(error: Error): string {
  const msg = error.message || '';

  // FINISH.md P0-197 — this branch goes FIRST, and that position is the fix.
  //
  // 40C's routing work made the server distinguish SEVEN refusals and write,
  // for each, a body naming the screen that resolves it. Five arrive as HTTP
  // 503 and the two budget refusals as 402. The `/\b503\b/` branch below
  // turned all five into "The chat service is overloaded. Try again in a
  // moment." before anything downstream could look — so a refusal that named two facts and two
  // fixes reached the user as a sentence that was wrong about both: nothing was
  // overloaded, and a moment changes nothing about a configuration. The two
  // 402s fared no better: they fell through to the trailing `Error: ${msg}`
  // and reached the user as "SSE connection failed: 402 Payment Required".
  //
  // A refusal is preferred over EVERY status-code bucket, including types this
  // build does not recognise, because the server troubled itself to say
  // something specific and a generic sentence is strictly less true. The
  // OFFERS, which are a claim about what pressing a button will do, are gated
  // on recognition separately — see `describeChatFailure` in model-readiness.
  const refusal = streamErrorRefusal(error);
  if (refusal) {
    const detail = refusal.detail?.trim();
    const title = refusal.title?.trim();
    if (detail) return title ? `${title}. ${detail}` : detail;
    if (title) return title;
  }
  if (/Failed to fetch|NetworkError|ERR_CONNECTION_REFUSED|ERR_NETWORK/i.test(msg)) {
    return 'Backend unreachable. Check that the chat service is running and the configured URL is reachable.';
  }
  if (error.name === 'TimeoutError' || /timed?\s*out|deadline/i.test(msg)) {
    return 'Request timed out. The backend took too long to respond — try again, or check that the model is loaded.';
  }
  if (/\b401\b|Unauthorized/i.test(msg)) {
    return 'Session expired or unauthorized. Sign in again to continue.';
  }
  if (/\b502\b|Bad Gateway/i.test(msg)) {
    return 'The chat service can\'t reach the local model. Check that the local model service is running.';
  }
  if (/\b503\b|Service Unavailable|overload/i.test(msg)) {
    return 'The chat service is overloaded. Try again in a moment.';
  }
  if (/\b5\d{2}\b/.test(msg)) {
    return 'The chat service returned an internal error. Check the server log for details.';
  }
  // FINISH.md P3-102. A URL that cannot be constructed is a CONFIGURATION
  // fault, not a network one, and the raw DOMException the user actually saw --
  // "Failed to construct URL: Invalid URL" -- named neither the URL nor
  // anything they could do about it. It sat beside a Retry button that could
  // not possibly work. `resolveSseUrl` in packages/network now stops this at
  // the source for the same-origin case; this branch is what any REMAINING
  // unparseable address gets instead of a DOMException string. The name is
  // matched as well as the text because the browser is free to reword the
  // message and the fact lives in the name.
  if (/Invalid URL|construct.*URL|SSE URL/i.test(msg)) {
    return `The chat service address is not a usable URL, so no request was sent. ${msg}`;
  }
  // Fallback: surface whatever string we have, prefixed for clarity.
  return msg ? `Error: ${msg}` : 'An error occurred while generating a response.';
}

/**
 * F-06: Absolute safety timeout for the entire stream lifecycle.
 * If the stream has not reached a terminal state (content_stop, error, or
 * cancel) within this window, it is forcibly aborted to prevent the UI from
 * getting permanently stuck in the 'streaming' state (disabled input, stuck
 * Stop button). 5 minutes is generous enough for research-mode + extended-
 * thinking responses while still guaranteeing eventual recovery.
 */
const STREAM_SAFETY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes for normal chat
const RESEARCH_SAFETY_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes for research mode

// F-54: Replace Math.random() with crypto.randomUUID() to avoid
// predictable IDs. Math.random() is not cryptographically secure.
function generateStreamId(): string {
  return `stream-${crypto.randomUUID()}`;
}

function generateMessageId(): string {
  return `msg-${crypto.randomUUID()}`;
}

/**
 * Map SSEClient connection states to our StreamingState.
 */
function mapClientState(clientState: SSEClientState): StreamingState {
  switch (clientState) {
    case 'connecting':
      return 'connecting';
    case 'open':
      return 'streaming';
    case 'reconnecting':
      return 'reconnecting';
    case 'closed':
      return 'complete';
    case 'failed':
      return 'error';
    default:
      return 'idle';
  }
}

export function useStreamingChat(options: UseStreamingChatOptions) {
  const { apiUrl, headers, onToken, onComplete, onError, onRoutingInfo, onModelUpgraded, onThinkingToken, onThinkingComplete, onResearchEvent, onCodegenEvent, onToolEvent, onArtifactEvent, onImagegenEvent, onWebSearchStatus, onMemoryUsed, maxConcurrent = 3 } = options;

  const [streamingState, setStreamingState] = useState<StreamingState>('idle');
  // Polish wave 5: surface SSE reconnect-attempt count so the UI can show
  // "Reconnecting… (2/3)" instead of either a silent backoff or a premature
  // "Backend unreachable" error. Resets to 0 at each new send and at clean
  // completion.
  const [reconnectAttempt, setReconnectAttempt] = useState(0);

  /**
   * The reconnect budget of the stream currently in flight.
   *
   * FINISH.md P3-31. This was `const RECONNECT_MAX = 5`, described as
   * "mirrors the max from sse-client.ts DEFAULT_MAX_RECONNECT_ATTEMPTS" -- and
   * that default is exactly what this hook does NOT use. `createStream` passes
   * `maxReconnectAttempts: metadata?.researchMode ? 0 : 3`, so the banner
   * counted to a ceiling that never applied: the user watched
   * "Reconnecting (3/5)" and then the stream died two attempts early, with the
   * count still implying there was more to come.
   *
   * A ref rather than state because it is written inside `sendMessage` and read
   * by the banner one render later; the value that matters is the one belonging
   * to the stream now in flight. Research streams are one-shot (0), so the
   * banner correctly never claims a retry is coming for them.
   */
  const reconnectMaxRef = useRef(STREAM_RECONNECT_ATTEMPTS);
  const [reconnectMax, setReconnectMax] = useState(STREAM_RECONNECT_ATTEMPTS);
  const [streamingContent, setStreamingContent] = useState<string>('');
  // P3-280: renamed from streamingTokenCount. It is the number of content
  // frames received so far, which is a liveness signal, not a token count.
  const [streamingDeltaCount, setStreamingDeltaCount] = useState<number>(0);
  const [activeStreams, setActiveStreams] = useState<number>(0);
  /** The actual model name being used during the current stream (from message_start). */
  const [streamingModel, setStreamingModel] = useState<string | null>(null);

  /** Whether the current stream is in speculative mode (fast model, not yet switched). */
  const [isSpeculative, setIsSpeculative] = useState(false);
  /** The target model that speculative streaming will switch to. */
  const [speculativeTarget, setSpeculativeTarget] = useState<string | null>(null);

  // F-07/F-14: Ref mirrors streamingState so closures (timeouts, callbacks)
  // always read the *current* value instead of a stale capture.
  const streamingStateRef = useRef<StreamingState>(streamingState);
  streamingStateRef.current = streamingState;

  // Stable refs to avoid recreating on every render
  const multiplexerRef = useRef<StreamMultiplexer | null>(null);
  const contentRef = useRef<string>('');
  /**
   * Upstream response id of the generation currently being accumulated.
   * A change means the server started over (a reconnect re-POSTs the original
   * request), so the partial we hold is superseded rather than continued.
   */
  const generationIdRef = useRef<string | undefined>(undefined);
  // FINISH.md P3-280. Two refs, because they are two different facts.
  //
  // `deltaCountRef` counts content_delta EVENTS. It is a liveness signal and
  // nothing more. It used to be called tokenCountRef and was used as the
  // fallback token count whenever the server sent no usage block -- which is
  // how a frame count reached the message footer under the label "N tokens".
  //
  // `usageRef` holds what the SERVER measured, and stays undefined when the
  // server measured nothing. streamUsage on the Go side returns nil rather
  // than zeros precisely so a client can tell "no tokens" from "unknown";
  // substituting a locally invented number threw that distinction away.
  const deltaCountRef = useRef<number>(0);
  const usageRef = useRef<{ prompt?: number; completion?: number }>({});
  const modelRef = useRef<string | undefined>(undefined);
  const startTimeRef = useRef<number | undefined>(undefined);
  // Polish wave 4: latency telemetry. Captured at the first CONTENT_DELTA so
  // we can compute TTFT (time-to-first-token = first - start) and tok/s
  // (total_completion_tokens / (now - start)) at CONTENT_STOP. Both numbers
  // get attached to the completed message so MetadataFooter can render them.
  const firstTokenTimeRef = useRef<number | undefined>(undefined);
  const sseFailureCountRef = useRef<number>(0);
  const currentStreamIdRef = useRef<string | null>(null);
  // NET-F05 SSE: tracks whether we've already attempted a 401 token refresh
  // for the active stream. Reset at the top of each sendMessage call.
  const sseAuthRetryRef = useRef<boolean>(false);

  // CHAT-C04: Refs for stream timeout management
  const connectionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * FINISH.md [[P3-1883]]. The id of the stream that has delivered at least one
   * SSE event. `null` until data arrives.
   *
   * The connection timeout used to be guarded on
   * `streamingStateRef.current === 'connecting'` and ALSO cleared outright when
   * the socket reached `'open'` -- and `mapClientState('open')` is `'streaming'`,
   * so both halves stopped protecting the same moment: the instant the server
   * accepted the connection, before it had said anything. `resetResponseTimeout`
   * is only reachable from `onEvent`, so an open-then-silent stream armed
   * NEITHER timer and hung until the five-minute safety net.
   *
   * Connection-open and first-byte are different facts. This ref is the second
   * one, and it is what the connection timeout is guarded on now.
   */
  const firstDataStreamIdRef = useRef<string | null>(null);
  const responseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamAbortControllerRef = useRef<AbortController | null>(null);

  // F-06: Absolute safety timeout — prevents permanently stuck streaming state
  const safetyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // T1-F1: Tracks whether the active stream's cancel was triggered by us at
  // CONTENT_STOP (clean end-of-stream) vs. an upstream/network failure. When
  // true, the AbortError that surfaces through onError is suppressed because
  // it's the *expected* result of `cancelStream()` aborting the underlying
  // fetch; treating it as a real error spams the console on every successful
  // generation. Reset at the top of each sendMessage.
  const isCleanCloseRef = useRef<boolean>(false);

  // RAF batching ref for CONTENT_DELTA state updates
  const rafPendingRef = useRef(false);
  /** BUG-5 FIX: Store the RAF handle so we can cancel it on unmount. */
  const rafIdRef = useRef<number>(0);

  // Extended thinking accumulation
  const thinkingContentRef = useRef<string>('');
  const thinkingStartTimeRef = useRef<number | undefined>(undefined);

  // Speculative streaming state
  const isSpeculativeRef = useRef(false);
  const speculativeContentRef = useRef<string>('');
  // Backup of speculative content preserved across model_switch to prevent
  // silent data loss if the real model completes with empty content.
  const speculativeBackupRef = useRef<string>('');

  // Research mode uses a longer inter-chunk timeout (5 min vs 2 min)
  // because multi-agent research can have long pauses between SSE events.
  const isResearchModeRef = useRef(false);
  // Extended thinking uses a longer timeout (3 min) because model loading +
  // CoT prompt processing on CPU can take 30-60s before first content token.
  const isExtendedThinkingRef = useRef(false);

  // Keep headers ref current so sendMessage/sendNonStreaming always read the
  // latest auth headers without recreating their callbacks on every render.
  // This fixes the SSE 401 bug where the callback captured an empty headers
  // object before the auth session was populated.
  const headersRef = useRef(headers);
  headersRef.current = headers;

  // Keep callback refs current without causing re-renders
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onRoutingInfoRef = useRef(onRoutingInfo);
  onRoutingInfoRef.current = onRoutingInfo;
  const onModelUpgradedRef = useRef(onModelUpgraded);
  onModelUpgradedRef.current = onModelUpgraded;
  const onThinkingTokenRef = useRef(onThinkingToken);
  onThinkingTokenRef.current = onThinkingToken;
  const onThinkingCompleteRef = useRef(onThinkingComplete);
  onThinkingCompleteRef.current = onThinkingComplete;
  const onResearchEventRef = useRef(onResearchEvent);
  onResearchEventRef.current = onResearchEvent;
  const onCodegenEventRef = useRef(onCodegenEvent);
  onCodegenEventRef.current = onCodegenEvent;
  const onToolEventRef = useRef(onToolEvent);
  onToolEventRef.current = onToolEvent;
  const onArtifactEventRef = useRef(onArtifactEvent);
  onArtifactEventRef.current = onArtifactEvent;
  const onImagegenEventRef = useRef(onImagegenEvent);
  onImagegenEventRef.current = onImagegenEvent;
  const onWebSearchStatusRef = useRef(onWebSearchStatus);
  onWebSearchStatusRef.current = onWebSearchStatus;
  const onMemoryUsedRef = useRef(onMemoryUsed);
  onMemoryUsedRef.current = onMemoryUsed;

  // Lazily initialize the multiplexer
  function getMultiplexer(): StreamMultiplexer {
    if (!multiplexerRef.current) {
      multiplexerRef.current = new StreamMultiplexer(maxConcurrent);
    }
    return multiplexerRef.current;
  }

  /**
   * CHAT-C04 / F-06: Clear all stream-related timeouts, including the
   * absolute safety timeout.
   */
  function clearStreamTimeouts(): void {
    if (connectionTimeoutRef.current !== null) {
      clearTimeout(connectionTimeoutRef.current);
      connectionTimeoutRef.current = null;
    }
    if (responseTimeoutRef.current !== null) {
      clearTimeout(responseTimeoutRef.current);
      responseTimeoutRef.current = null;
    }
    if (safetyTimeoutRef.current !== null) {
      clearTimeout(safetyTimeoutRef.current);
      safetyTimeoutRef.current = null;
    }
  }

  /**
   * CHAT-C04: Reset the inter-chunk response timeout. Called each time
   * a data chunk is received from the SSE stream. If no data arrives
   * within RESPONSE_TIMEOUT_MS, the stream is aborted.
   */
  function resetResponseTimeout(streamId: string): void {
    if (responseTimeoutRef.current !== null) {
      clearTimeout(responseTimeoutRef.current);
    }
    const timeoutMs = isResearchModeRef.current
      ? RESEARCH_TIMEOUT_MS
      : isExtendedThinkingRef.current
        ? EXTENDED_THINKING_TIMEOUT_MS
        : RESPONSE_TIMEOUT_MS;
    const timeoutLabel = isResearchModeRef.current
      ? '5 minutes'
      : isExtendedThinkingRef.current
        ? '3 minutes'
        : '2 minutes';
    responseTimeoutRef.current = setTimeout(() => {
      if (currentStreamIdRef.current === streamId) {
        const mux = getMultiplexer();
        mux.cancelStream(streamId);
        streamAbortControllerRef.current?.abort();
        setStreamingState('error');
        onErrorRef.current?.(
          new Error(`Stream timed out. No data received for ${timeoutLabel}. Please try again.`)
        );
      }
    }, timeoutMs);
  }

  /**
   * Non-streaming fallback: POST to the same endpoint without stream: true.
   * CHAT-C04: Now includes AbortSignal.timeout for the fetch call.
   */
  const sendNonStreaming = useCallback(
    async (messages: ChatMessage[], model?: string, metadata?: SendMetadata): Promise<string> => {
      // Read at send time, not at mount: the slider can move while a chat is open.
      const maxTokens = readMaxTokens();
      const messageId = generateMessageId();
      setStreamingState('connecting');
      contentRef.current = '';
      deltaCountRef.current = 0;
      usageRef.current = {};
      setStreamingContent('');
      setStreamingDeltaCount(0);
      startTimeRef.current = Date.now();

      try {
        // SSE-AUTH FIX: Same direct token read as streaming path
        const nonStreamHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          ...headersRef.current,
        };
        const nonStreamToken = getToken();
        if (nonStreamToken && !nonStreamHeaders['Authorization']) {
          nonStreamHeaders['Authorization'] = `Bearer ${nonStreamToken}`;
        }

        // Route chat completions through the rolling-memory proxy when
        // configured; falls back to the configured backend URL otherwise.
        // getChatCompletionsBase reads the cached rolling_memory_url pref.
        const chatBase = getChatCompletionsBase();
        const response = await fetch(`${chatBase}/v1/chat/completions`, {
          method: 'POST',
          headers: nonStreamHeaders,
          body: JSON.stringify({
            messages: buildStyledMessages(messages, metadata?.stylePreset),
            model,
            stream: false,
            // conversation_id was missing here while the streaming path sent
            // it. Without it the server does not attach the turn to a
            // conversation, so nothing this request produces is persisted —
            // artifacts most visibly, since the artifact pipeline keys entirely
            // off the conversation id and silently stores nothing without one.
            ...(metadata?.conversationId ? { conversation_id: metadata.conversationId } : {}),
            ...(metadata?.webSearch ? { web_search: true } : {}),
            ...(metadata?.researchMode ? { research_mode: true } : {}),
            ...(metadata?.researchMode && metadata?.researchDepth ? { research_depth: metadata.researchDepth } : {}),
            ...(metadata?.toolsEnabled ? { tools_enabled: true } : {}),
            // PARITY 8.10: the Response Length slider. The server half has been
            // complete the whole time -- max_tokens is accepted, range-checked
            // against MaxTokensLimit and applied to the backend's NumPredict by
            // applyRequestGenerationOptions, whose own comment records that these
            // parameters were once 'accepted on the wire, validated ... and then
            // discarded'. That was fixed in Go; the desktop simply never sent the
            // field, so the control stayed a preference nothing read.
            //
            // Omitted at MAX_TOKENS_NO_LIMIT rather than sent as 0: the server
            // reads 0 as unspecified anyway, and a request should not carry a
            // parameter that states nothing.
            ...(maxTokens > 0 ? { max_tokens: maxTokens } : {}),
            // thinking_depth was dropped too, so a request that fell back to
            // non-streaming quietly lost the user's effort setting and answered
            // at the default depth.
            ...(metadata?.thinkingDepth
              ? { thinking_depth: metadata.thinkingDepth, extended_thinking: true }
              : metadata?.extendedThinking ? { extended_thinking: true } : {}),
            ...(metadata?.fileIds ? { file_ids: metadata.fileIds } : {}),
            ...(metadata?.maxIterations ? { max_iterations: metadata.maxIterations } : {}),
            ...(metadata?.skillIds?.length ? { skill_ids: metadata.skillIds } : {}),
          }),
          // CHAT-C04: Timeout for non-streaming requests
          signal: AbortSignal.timeout(NON_STREAMING_TIMEOUT_MS),
        });

        if (!response.ok) {
          // Do not leak server details in error messages
          if (process.env.NODE_ENV === 'development') {
            console.error('API error:', response.status, response.statusText);
          }
          throw new Error('Request failed. Please try again.');
        }

        const data = await response.json();
        if (data.memory_used && typeof data.memory_used === 'object') {
          onMemoryUsedRef.current?.(data.memory_used as MemoryUsedEvent, {
            conversationId: metadata?.conversationId ?? null,
            messageId: metadata?.messageId ?? null,
          });
        }
        // P0-1681: the non-streaming answer enters the client here. Same door
        // as CONTENT_DELTA below, different transport.
        const assistantContent: string = sanitizeMessageText(
          data.choices?.[0]?.message?.content ?? '',
        );
        const finishReason: string = data.choices?.[0]?.finish_reason ?? 'stop';
        // P3-280: the `?? 0` is gone. A response with no usage block has an
        // UNKNOWN token count, and 0 is a measurement claim.
        const completionTokens: number | undefined = data.usage?.completion_tokens;
        const promptTokens: number | undefined = data.usage?.prompt_tokens;
        const responseModel: string = data.model ?? model ?? '';

        contentRef.current = assistantContent;
        usageRef.current = { prompt: promptTokens, completion: completionTokens };
        setStreamingContent(assistantContent);
        setStreamingState('complete');

        const completeMessage: ChatMessage = {
          id: messageId,
          role: 'assistant',
          content: assistantContent,
          model: responseModel,
          timestamp: Date.now(),
          streaming: false,
          ...(typeof completionTokens === 'number' ? { tokenCount: completionTokens } : {}),
          ...(typeof promptTokens === 'number' ? { promptTokenCount: promptTokens } : {}),
          finishReason,
        };

        onCompleteRef.current?.(completeMessage);
        return messageId;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setStreamingState('error');
        // Provide user-friendly timeout message
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
          const timeoutError = new Error('Request timed out. Please try again.');
          onErrorRef.current?.(timeoutError);
          throw timeoutError;
        }
        onErrorRef.current?.(error);
        throw error;
      }
    },
    [apiUrl],
  );

  /**
   * Send a message and start an SSE stream.
   * Falls back to non-streaming after MAX_SSE_FAILURES consecutive SSE failures.
   */
  const sendMessage = useCallback(
    async (messages: ChatMessage[], model?: string, metadata?: SendMetadata): Promise<string> => {
      // Read at send time, not at mount: the slider can move while a chat is open.
      const maxTokens = readMaxTokens();
      // If SSE has failed too many times, use non-streaming fallback
      if (sseFailureCountRef.current >= MAX_SSE_FAILURES) {
        return sendNonStreaming(messages, model, metadata);
      }
      // FINISH.md P3-27. The id of the stream this send REPLACES, captured
      // before the ref is overwritten.
      //
      // This is why the old "abort the previous AbortController" block could
      // not work: `currentStreamIdRef.current = streamId` ran here, so by the
      // time that block executed the previous id was already gone and
      // `cancelStream` -- the only call that actually stops a stream -- had
      // nothing to be given. The controller it aborted was never handed to the
      // SSE client, so aborting it was a no-op on top of that.
      const previousStreamId = currentStreamIdRef.current;
      const streamId = generateStreamId();
      const messageId = generateMessageId();
      currentStreamIdRef.current = streamId;

      // Per-stream identity (conversation + assistant message) captured in this
      // closure so concurrent research streams route their events to the right
      // conversation regardless of which one is currently in the foreground.
      const researchCtx = {
        conversationId: metadata?.conversationId ?? null,
        messageId: metadata?.messageId ?? null,
      };

      // Reset streaming state
      contentRef.current = '';
      deltaCountRef.current = 0;
      usageRef.current = {};
      modelRef.current = undefined;
      startTimeRef.current = Date.now();
      firstTokenTimeRef.current = undefined;
      thinkingContentRef.current = '';
      thinkingStartTimeRef.current = undefined;
      isResearchModeRef.current = !!metadata?.researchMode;
      isExtendedThinkingRef.current = !!metadata?.extendedThinking;
      isSpeculativeRef.current = false;
      speculativeContentRef.current = '';
      speculativeBackupRef.current = '';
      // T1-F1: New send, no clean-close yet.
      isCleanCloseRef.current = false;
      // Polish wave 5: new send → forget any previous reconnect attempt.
      setReconnectAttempt(0);
      // P3-31: and adopt THIS stream's budget, which the banner reads.
      const reconnectBudget = metadata?.researchMode
        ? RESEARCH_RECONNECT_ATTEMPTS
        : STREAM_RECONNECT_ATTEMPTS;
      reconnectMaxRef.current = reconnectBudget;
      setReconnectMax(reconnectBudget);
      setIsSpeculative(false);
      setSpeculativeTarget(null);
      setStreamingContent('');
      setStreamingDeltaCount(0);
      setStreamingState('connecting');

      // T1-context: Ensure the rolling-memory mode/URL cache is populated
      // before we resolve the chat-completions endpoint. refreshRollingMemoryCache()
      // runs fire-and-forget at api.ts module load; without this await, the
      // first send after a fresh page load races the cache and falls back to
      // backend_url instead of the configured rolling-memory URL — which means
      // turn 1 doesn't get the moat. Subsequent sends hit the populated cache
      // and complete in <1ms, so the cost is paid once per send and is
      // immeasurable after the first invocation.
      await refreshRollingMemoryCache();

      // CHAT-C04: Clear any previous timeouts and set up new abort controller
      clearStreamTimeouts();

      // FINISH.md P3-27. STOP the previous stream before starting a new one.
      //
      // The comment that used to sit here read "BUG FIX: Abort the previous
      // AbortController before creating a new one", and described a fix that
      // did not work. `SSEClientOptions` accepts a `signal` and honours it, but
      // the options object below never carried one, so the controller was
      // connected to nothing; only `mux.cancelStream(id)` actually stops a
      // stream, and it was not called. Everything downstream followed from
      // that: orphaned deltas kept appending to the shared `contentRef` so two
      // answers interleaved in one bubble, the OLD stream's `content_stop`
      // cancelled the NEW one and fired onComplete with a stale id, and leaked
      // handles accumulated against the multiplexer's `maxConcurrent = 3` until
      // `createStream` threw -- three of which permanently degrade this hook to
      // non-streaming via MAX_SSE_FAILURES.
      //
      // Both halves are here now: the id is cancelled (which disconnects the
      // client and frees the handle) AND the signal is wired below, so the
      // comment describes what the code does.
      if (previousStreamId) {
        getMultiplexer().cancelStream(previousStreamId);
      }
      if (streamAbortControllerRef.current) {
        streamAbortControllerRef.current.abort();
      }
      const abortController = new AbortController();
      streamAbortControllerRef.current = abortController;

      // F-06: Absolute safety timeout — if the stream hasn't completed within
      // STREAM_SAFETY_TIMEOUT_MS (5 min), forcibly abort to prevent the UI from
      // getting permanently stuck. This covers edge cases where content_stop is
      // never received (backend crash mid-stream, silent connection drop, etc.).
      const effectiveSafetyMs = isResearchModeRef.current
        ? RESEARCH_SAFETY_TIMEOUT_MS
        : STREAM_SAFETY_TIMEOUT_MS;
      safetyTimeoutRef.current = setTimeout(() => {
        if (currentStreamIdRef.current === streamId) {
          console.warn(
            `[useStreamingChat] F-06 safety timeout fired after ${effectiveSafetyMs / 1000}s ` +
            `for stream ${streamId}. Forcing abort to recover UI.`
          );
          const mux = getMultiplexer();
          mux.cancelStream(streamId);
          abortController.abort();
          currentStreamIdRef.current = null;
          setStreamingState('error');
          clearStreamTimeouts();
          onErrorRef.current?.(
            new Error(isResearchModeRef.current
              ? 'Research timed out after 15 minutes. The response may be incomplete. Please try again.'
              : 'Stream timed out after 5 minutes. The response may be incomplete. Please try again.'),
            researchCtx,
          );
        }
      }, effectiveSafetyMs);

      // CHAT-C04: Connection timeout — abort if no initial data within 30s
      // F-07: Read streamingStateRef (not the captured streamingState) so the
      // check uses the live value when the timeout fires 30s later.
      //
      // FINISH.md [[P3-1883]]. The guard was `streamingStateRef.current ===
      // 'connecting'`, which stops being true the moment the SOCKET opens --
      // `mapClientState('open')` is `'streaming'` -- rather than when data
      // arrives. Combined with the unconditional clear that used to sit in
      // `onStateChange`, a stream that connected and then said nothing armed
      // neither this timer nor the inter-chunk one, and the only thing that ever
      // ended it was the five-minute safety net. Proven by elimination at the
      // time: raising the network heartbeat to 99999s still errored, and
      // disabling the F-06 safety timer left the stream hung with CALLS: [].
      //
      // So the condition is FIRST DATA, which is the fact the 30 seconds was
      // always about: "the server did not respond", not "the socket did not
      // open".
      firstDataStreamIdRef.current = null;
      connectionTimeoutRef.current = setTimeout(() => {
        if (currentStreamIdRef.current === streamId && firstDataStreamIdRef.current !== streamId) {
          const mux = getMultiplexer();
          mux.cancelStream(streamId);
          abortController.abort();
          setStreamingState('error');
          onErrorRef.current?.(
            new Error('Connection timed out. The server did not respond within 30 seconds.'),
            researchCtx,
          );
        }
      }, CONNECTION_TIMEOUT_MS);

      const mux = getMultiplexer();

      try {
        // SSE-AUTH FIX: Read the auth token directly from the global accessor
        // at call time — this bypasses any stale closure or module-scope issues
        // with the headers prop chain from useSendMessage.
        const sseHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          ...headersRef.current,
        };
        const freshToken = getToken();
        if (freshToken && !sseHeaders['Authorization']) {
          sseHeaders['Authorization'] = `Bearer ${freshToken}`;
        }

        // Streaming path — also routes through rolling-memory when set.
        const streamBase = getChatCompletionsBase();
        mux.createStream(
          streamId,
          {
            url: `${streamBase}/v1/chat/completions`,
            method: 'POST',
            headers: sseHeaders,
            // FINISH.md P3-27. THE missing line. Without it the controller
            // created above was never handed to the SSE client, so
            // `abortController.abort()` -- in the safety timeout, the
            // connection timeout, and the replace-previous-stream block --
            // stopped nothing at all. `SSEClient`'s constructor subscribes to
            // this and calls `disconnect()` on abort.
            signal: abortController.signal,
            body: JSON.stringify({
              messages: buildStyledMessages(messages, metadata?.stylePreset),
              model,
              stream: true,
              ...(metadata?.conversationId ? { conversation_id: metadata.conversationId } : {}),
              ...(metadata?.webSearch ? { web_search: true } : {}),
              ...(metadata?.researchMode ? { research_mode: true } : {}),
              ...(metadata?.researchMode && metadata?.researchDepth ? { research_depth: metadata.researchDepth } : {}),
              ...(metadata?.toolsEnabled ? { tools_enabled: true } : {}),
              // PARITY 8.10 -- see the non-streaming body above. Both paths send
              // it, or the cap silently lapses whenever a stream falls back.
              ...(maxTokens > 0 ? { max_tokens: maxTokens } : {}),
              ...(metadata?.thinkingDepth
                ? { thinking_depth: metadata.thinkingDepth, extended_thinking: true }
                : metadata?.extendedThinking ? { extended_thinking: true } : {}),
              ...(metadata?.fileIds ? { file_ids: metadata.fileIds } : {}),
            ...(metadata?.maxIterations ? { max_iterations: metadata.maxIterations } : {}),
              ...(metadata?.speculativeModel ? { speculative_model: metadata.speculativeModel } : {}),
              ...(metadata?.skillIds?.length ? { skill_ids: metadata.skillIds } : {}),
            }),
            // Research streams are one-shot and NOT resumable — see the
            // constants' doc comments. P3-31: this expression and the banner's
            // ceiling are the same two constants now, so they cannot disagree.
            maxReconnectAttempts: reconnectBudget,
            // Research can have long quiet phases (digests); give the heartbeat
            // watchdog more slack so a brief stall doesn't kill the live view.
            // (Server still pings every 15s; this is the client's tolerance.)
            ...(metadata?.researchMode
              ? { heartbeatTimeout: RESEARCH_TIMEOUT_MS }
              : metadata?.extendedThinking
                ? { heartbeatTimeout: EXTENDED_THINKING_TIMEOUT_MS }
                : {}),
          },
          {
            onEvent: ((adapterState: AdapterState) => (event: SSEEvent) => {
              // CHAT-C04: Clear connection timeout on first event
              // [[P3-1883]]: and RECORD that this stream has produced data, which
              // is what the connection timeout is now guarded on.
              firstDataStreamIdRef.current = streamId;
              if (connectionTimeoutRef.current !== null) {
                clearTimeout(connectionTimeoutRef.current);
                connectionTimeoutRef.current = null;
              }
              // CHAT-C04: Reset the inter-chunk response timeout
              resetResponseTimeout(streamId);

              // Adapt OpenAI-format SSE to named events
              // BUG-3 FIX: adaptOpenAIEvent now returns an array (e.g., both
              // message_start and content_delta when role+content arrive together).
              // adapterState is per-stream: it remembers whether a reasoning
              // block is currently open so thinking_start/stop fire on the
              // right edges.
              const adapted = adaptOpenAIEvent(event, adapterState);
              for (const evt of adapted) {
                handleSSEEvent(evt, messageId, model, researchCtx);
              }
            })(createAdapterState()),
            onStateChange: (state: SSEClientState) => {
              // FINISH.md P3-27. Is this callback speaking for the stream that
              // is actually in flight?
              //
              // It matters now in a way it did not before: cancelling the
              // PREVIOUS stream (above) drives it to 'closed', and the two
              // clearStreamTimeouts() calls at the bottom of this callback were
              // unguarded -- so the outgoing stream's death would have disarmed
              // the INCOMING stream's connection and safety timeouts, removing
              // the only recovery from a hang. `sseFailureCountRef` is guarded
              // for the same reason: three counted failures permanently degrade
              // this hook to non-streaming, and a stream WE cancelled on purpose
              // is not a failure of the transport.
              const isCurrent = currentStreamIdRef.current === streamId;
              const mapped = mapClientState(state);

              // [[P3-1883]]. THIS BLOCK USED TO DISARM THE CONNECTION TIMEOUT
              // HERE, on `state === 'open'`. That is the socket handshake, not
              // the first byte of the answer, so a server that accepted the
              // connection and then went quiet was left with no timer at all.
              // The timeout is cleared in `onEvent` instead, which is the event
              // its own message describes: "the server did not respond within 30
              // seconds". Deliberately NOT replaced with anything here.


              // NET-F05 SSE: a successful open means auth is valid, so clear
              // the 401-retry flag for the next message.
              if (state === 'open' && isCurrent) {
                sseAuthRetryRef.current = false;
                // Polish wave 5: successful (re)connect — hide the
                // "Reconnecting…" banner. On the very first open this is
                // a no-op set to 0.
                setReconnectAttempt(0);
              }

              // Only update if this is still the current stream
              if (isCurrent) {
                // Don't overwrite 'complete' with 'closed' mapping
                if (mapped === 'complete' && contentRef.current.length > 0) {
                  // Stream closed normally — already handled by CONTENT_STOP
                  return;
                }
                if (mapped !== 'complete') {
                  setStreamingState(mapped);
                }
              }

              setActiveStreams(mux.getActiveCount());

              // Track SSE failures — P3-27: only for the stream in flight.
              if (state === 'failed' && isCurrent) {
                sseFailureCountRef.current++;
                // CHAT-C04: Clean up timeouts on failure
                clearStreamTimeouts();
              }

              // CHAT-C04: Clean up timeouts when stream closes
              if (state === 'closed' && isCurrent) {
                clearStreamTimeouts();
              }
            },
            onError: (error: Error) => {
              // NET-F05 SSE variant: detect 401 Unauthorized and attempt a
              // token refresh before bubbling the error up to the caller.
              // Only retries once per sendMessage invocation to avoid loops
              // when the refresh itself returns an expired token.
              const isAuthError = /\b401\b|Unauthorized/i.test(error.message);
              if (
                isAuthError &&
                !sseAuthRetryRef.current &&
                currentStreamIdRef.current === streamId
              ) {
                sseAuthRetryRef.current = true;
                // CHAT-C04: Clean up timeouts before retrying
                clearStreamTimeouts();
                const mux = getMultiplexer();
                mux.cancelStream(streamId);

                void (async () => {
                  const fresh = await refreshAuthToken();
                  if (!fresh) {
                    if (currentStreamIdRef.current === streamId) {
                      onErrorRef.current?.(
                        new Error('Session expired. Please sign in again.'),
                      );
                    }
                    return;
                  }
                  // Resend the message with the refreshed token. The outer
                  // closure still holds `messages`, `model`, `metadata`.
                  try {
                    await sendMessage(messages, model, metadata);
                  } catch (retryErr) {
                    onErrorRef.current?.(
                      retryErr instanceof Error ? retryErr : new Error(String(retryErr)),
                    );
                  }
                })();
                return;
              }

              // CHAT-C04: Clean up timeouts on error — P3-27: for THIS stream
              // only. A stream we deliberately replaced raises an AbortError
              // here, and disarming the incoming stream's connection and safety
              // timers on the way past would remove its only recovery from a
              // hang. Everything below this line was already identity-guarded;
              // this line was the exception.
              if (currentStreamIdRef.current !== streamId) return;
              clearStreamTimeouts();

              // T1-F1: Suppress the AbortError that surfaces every time we
              // cancelStream() at CONTENT_STOP. The browser legitimately throws
              // "BodyStreamBuffer was aborted" when an in-flight fetch is
              // aborted, but in our case the abort is the intentional end of a
              // *successful* generation, not a failure. Without this gate the
              // console gets a scary stack trace on every clean response.
              if (isCleanCloseRef.current && error.name === 'AbortError') {
                return;
              }

              if (currentStreamIdRef.current === streamId) {
                // Polish wave 5: any error reaching this point is a real
                // hard failure (SSEClient only fires onError after the
                // reconnect budget is exhausted now). Hide the
                // "Reconnecting…" banner so the user doesn't see the
                // soft + hard error stacked at the same time.
                setReconnectAttempt(0);

                // Polish: wrap raw "Failed to fetch" / "TimeoutError" / 5xx
                // strings into human-readable text before surfacing. Telemetry
                // and console keep the raw error; only the user-visible bubble
                // gets the friendly version.
                const friendly = humanizeStreamError(error);
                const wrapped = friendly === error.message
                  ? error
                  : Object.assign(new Error(friendly), { name: error.name, cause: error });
                onErrorRef.current?.(wrapped, researchCtx);
              }
            },
            onReconnect: (attempt: number) => {
              if (currentStreamIdRef.current === streamId) {
                setStreamingState('reconnecting');
                // Polish wave 5: surface the in-flight attempt count for the
                // ReconnectingBanner UI. Without this the user sees no
                // signal that we're actively retrying — just a stall.
                setReconnectAttempt(attempt);
                // CHAT-C04: Reset response timeout on reconnect
                resetResponseTimeout(streamId);
              }
            },
          },
        );

        setActiveStreams(mux.getActiveCount());

        // Reset SSE failure count on successful stream creation
        // (actual success confirmed when first event arrives)
        return streamId;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setStreamingState('error');
        sseFailureCountRef.current++;
        // CHAT-C04: Clean up timeouts on creation failure
        clearStreamTimeouts();
        // FINISH.md P3-102. This path handed the raw throw straight to the UI,
        // while the onError path 60 lines above wrapped it through
        // humanizeStreamError first. That asymmetry is precisely why the URL
        // DOMException reached the user verbatim: constructor failures come out
        // HERE, not there. Both edges go through the same humaniser now, and
        // the original is preserved as `cause` so logs keep the raw string.
        const friendly = humanizeStreamError(error);
        const surfaced =
          friendly === error.message
            ? error
            : Object.assign(new Error(friendly), { name: error.name, cause: error });
        onErrorRef.current?.(surfaced, researchCtx);

        // If this was the failure that crosses the threshold, try non-streaming
        if (sseFailureCountRef.current >= MAX_SSE_FAILURES) {
          return sendNonStreaming(messages, model);
        }

        throw error;
      }
    },
    // F-14: Removed streamingState — now accessed via streamingStateRef to
    // avoid recreating sendMessage on every state transition.
    // SSE-AUTH FIX: Removed headers — now accessed via headersRef to avoid
    // stale closure where headers was captured before auth session populated.
    [apiUrl, sendNonStreaming],
  );

  /**
   * Handle individual SSE events from the stream.
   */
  function handleSSEEvent(
    event: SSEEvent,
    messageId: string,
    requestModel?: string,
    researchCtx?: { conversationId: string | null; messageId: string | null },
  ): void {
    // Reset SSE failure counter on any successful event
    sseFailureCountRef.current = 0;

    let parsed: unknown;
    try {
      parsed = event.data ? JSON.parse(event.data) : {};
    } catch {
      // Non-JSON data lines (e.g., "[DONE]") are ignored
      return;
    }

    switch (event.event) {
      case SSE_EVENT.MESSAGE_START: {
        const data = parsed as MessageStartEvent;
        modelRef.current = data.model ?? requestModel;
        startTimeRef.current = Date.now();
        setStreamingState('streaming');
        setStreamingModel(modelRef.current);
        break;
      }

      case SSE_EVENT.CONTENT_DELTA: {
        const data = parsed as ContentDeltaEvent;

        // Polish wave 4: stamp first-token arrival exactly once per stream
        // so MetadataFooter can render TTFT after CONTENT_STOP.
        if (firstTokenTimeRef.current === undefined) {
          firstTokenTimeRef.current = Date.now();
        }

        // FINISH.md P0-1681 — DOOR 2 of 3: the model's answer.
        //
        // Sanitising only what the USER types closes half a door. A bidi
        // override in a model's reply renders in the transcript exactly the
        // same way `invoice<U+202E>gnp.exe` does in a prompt, and it does not
        // need a malicious model to get there: a web-search result, a tool
        // result or a quoted file the model echoes back carries it too.
        //
        // Applied to the raw delta so BOTH consumers of it are covered by one
        // call -- `applyContentDelta`, which feeds `contentRef`/`finalContent`
        // and so the persisted message, and `onTokenRef`, which feeds
        // useSendMessage's token buffer and so the bubble on screen. Every
        // character this filter removes is a single UTF-16 code unit, so a
        // delta boundary cannot split one and per-delta stripping is exact.
        const deltaContent = sanitizeMessageText(data.content);
        // applyContentDelta carries the reconnect duplication guard: a change
        // in upstream generation id means the server restarted the answer, so
        // the partial is replaced rather than appended to.
        const next = applyContentDelta(
          {
            content: contentRef.current,
            deltas: deltaCountRef.current,
            generationId: generationIdRef.current,
          },
          { ...data, content: deltaContent },
        );
        contentRef.current = next.content;
        deltaCountRef.current = next.deltas;
        generationIdRef.current = next.generationId;
        // Batch React state updates to once per animation frame to prevent
        // cascading re-renders ("Maximum update depth exceeded")
        if (!rafPendingRef.current) {
          rafPendingRef.current = true;
          rafIdRef.current = requestAnimationFrame(() => {
            rafPendingRef.current = false;
            setStreamingContent(contentRef.current);
            setStreamingDeltaCount(deltaCountRef.current);
          });
        }
        onTokenRef.current?.(deltaContent);
        break;
      }

      case SSE_EVENT.CONTENT_STOP: {
        const data = parsed as ContentStopEvent;
        // FINISH.md P3-280. THE SUBSTITUTION IS GONE.
        //
        // This line read `data.usage?.completion_tokens ?? tokenCountRef.current`.
        // The right-hand side is a count of SSE frames, and it was rendered in
        // the message footer as "N tokens" whenever the upstream reported no
        // usage -- a number that is not a measurement wearing a measurement's
        // label. The server already refuses to fabricate here: streamUsage
        // returns nil rather than zeros so that absent can mean unknown. An
        // unknown count stays unknown and the footer renders nothing, which is
        // the honest answer.
        //
        // prompt_tokens has been on the wire the whole time and nothing read
        // it, so the footer's "total tokens" was only ever the completion half.
        // Both halves are captured now.
        const finalTokenCount = data.usage?.completion_tokens;
        const finalPromptTokens = data.usage?.prompt_tokens;
        usageRef.current = { prompt: finalPromptTokens, completion: finalTokenCount };
        setStreamingState('complete');
        setStreamingModel(null);

        // CHAT-C04: Clean up timeouts when stream completes
        clearStreamTimeouts();

        // Cancel the underlying SSE stream to prevent auto-reconnection.
        // Chat completions are one-shot streams, not long-lived event sources.
        const sid = currentStreamIdRef.current;
        if (sid) {
          // T1-F1: Mark this cancel as a clean end-of-stream so onError suppresses
          // the AbortError that will surface from the aborted fetch.
          isCleanCloseRef.current = true;
          getMultiplexer().cancelStream(sid);
          currentStreamIdRef.current = null;
        }

        // Restore speculative content if the real model produced nothing.
        // This prevents silent data loss when model_switch fires but the
        // real model completes with empty or no content_delta events.
        if (!contentRef.current && speculativeBackupRef.current) {
          contentRef.current = speculativeBackupRef.current;
          setStreamingContent(contentRef.current);
        }
        speculativeBackupRef.current = '';

        // Strip hallucinated source/reference sections that local models fabricate.
        // These contain fake URLs since the model has no internet access.
        // Only strip trailing sections to avoid false positives in legitimate content.
        let finalContent = contentRef.current;
        const tail = finalContent.slice(-500).toLowerCase();
        if (tail.includes('source') || tail.includes('reference') || tail.includes('further reading') || tail.includes('citation')) {
          finalContent = finalContent.replace(
            /\n---\n\s*\*{0,2}(?:sources?|references?|further reading|citations?|bibliography|links?)\b[\s\S]*$/im,
            ''
          ).replace(
            /\n\*{0,2}(?:sources?|references?|further reading|citations?|bibliography)\*{0,2}\s*:?\s*\n(?:[-*\d].*\n?)*$/im,
            ''
          ).replace(
            /\n#+\s*(?:sources?|references?|further reading|citations?|bibliography)\s*\n[\s\S]*$/im,
            ''
          ).trimEnd();
          contentRef.current = finalContent;
          setStreamingContent(finalContent);
        }

        // Polish wave 4: compute final latency telemetry. The deltas are
        // optional — if the user cancelled before the first token, ttft is
        // undefined; if there were no tokens, tok/s is undefined.
        const tStart = startTimeRef.current;
        const tFirst = firstTokenTimeRef.current;
        const tEnd = Date.now();
        const ttftMs =
          tStart !== undefined && tFirst !== undefined
            ? Math.max(0, tFirst - tStart)
            : undefined;
        const elapsedSec =
          tStart !== undefined ? Math.max(0.001, (tEnd - tStart) / 1000) : undefined;
        const tokensPerSec =
          elapsedSec !== undefined && typeof finalTokenCount === 'number' && finalTokenCount > 0
            ? finalTokenCount / elapsedSec
            : undefined;

        const completeMessage: ChatMessage = {
          id: messageId,
          role: 'assistant',
          content: finalContent,
          model: modelRef.current,
          timestamp: Date.now(),
          streaming: false,
          ...(typeof finalTokenCount === 'number' ? { tokenCount: finalTokenCount } : {}),
          ...(typeof finalPromptTokens === 'number' ? { promptTokenCount: finalPromptTokens } : {}),
          finishReason: data.finish_reason,
          ttftMs,
          tokensPerSec,
        };

        onCompleteRef.current?.(completeMessage);
        break;
      }

      case SSE_EVENT.ERROR: {
        const data = parsed as StreamErrorEvent;
        if (process.env.NODE_ENV === 'development') {
          console.error('Stream error:', data.code, data.message);
        }
        const serverMessage =
          typeof data.message === 'string' && data.message.trim() !== ''
            ? data.message.trim()
            : 'Request failed. Please try again.';
        const error = new Error(serverMessage);
        setStreamingState('error');
        // CHAT-C04: Clean up timeouts on stream error event
        clearStreamTimeouts();

        // FINISH.md P3-31. STOP the stream, do not just report it.
        //
        // A server-sent `error` event ends the SSE body. `SSEClient` sees the
        // body end, treats it as a disconnection, and RE-POSTS the whole
        // request up to `maxReconnectAttempts` more times -- so a backend that
        // errors on a message got that message three more times, each one
        // re-running whatever produced the error. Worse, `clearStreamTimeouts()`
        // on the line above had just disarmed the connection and safety timers,
        // so the retries ran with no watchdog left.
        //
        // CONTENT_STOP does exactly this two cases up, and for the same reason:
        // a chat completion is a one-shot stream, not a long-lived event source.
        // `isCleanCloseRef` is set so the AbortError the cancel produces is not
        // reported as a SECOND failure on top of the one we are already
        // surfacing -- the error the user sees must be the server's, not the
        // abort we caused reacting to it.
        const erroredStreamId = currentStreamIdRef.current;
        if (erroredStreamId) {
          isCleanCloseRef.current = true;
          getMultiplexer().cancelStream(erroredStreamId);
          currentStreamIdRef.current = null;
        }

        onErrorRef.current?.(error);
        break;
      }

      case 'routing_info': {
        const info = parsed as RoutingInfo;
        onRoutingInfoRef.current?.(info);
        break;
      }

      // The server reached for a bigger local model. This arrives BEFORE
      // generation starts, which is the whole point: it is the only thing
      // that can explain the wait while the wait is still happening.
      case 'model_upgraded': {
        onModelUpgradedRef.current?.(parsed as ModelUpgradeInfo);
        break;
      }

      // ----- Web search provenance (FINISH.md P0-1642) -----------------------
      //
      // The server emits this once per turn, and ONLY when the user asked for
      // a web search. It is the only thing that can tell this client whether
      // the answer about to stream in is sourced -- before this event existed,
      // a search that failed produced a confident uncited answer under a badge
      // that stayed lit, and the only record of the failure was a server log
      // line the user cannot see.
      case SSE_EVENT.WEB_SEARCH_STATUS: {
        const data = parsed as WebSearchStatusEvent;
        onWebSearchStatusRef.current?.(data, researchCtx);
        break;
      }

      case SSE_EVENT.MEMORY_USED: {
        const data = parsed as MemoryUsedEvent;
        onMemoryUsedRef.current?.(data, researchCtx);
        break;
      }

      // ----- Extended Thinking events ----------------------------------------
      case SSE_EVENT.THINKING_START: {
        thinkingContentRef.current = '';
        thinkingStartTimeRef.current = Date.now();
        break;
      }

      case SSE_EVENT.THINKING_DELTA: {
        const data = parsed as ThinkingDeltaEvent;
        thinkingContentRef.current += data.content;
        onThinkingTokenRef.current?.(data.content);
        break;
      }

      case SSE_EVENT.THINKING_STOP: {
        const data = parsed as ThinkingStopEvent;
        const durationMs = data.duration_ms ??
          (thinkingStartTimeRef.current
            ? Date.now() - thinkingStartTimeRef.current
            : undefined);
        // Prefer server-side sanitized content (strips system prompt refs).
        // Falls back to client-accumulated deltas for backward compatibility.
        const thinking = data.content ?? thinkingContentRef.current;
        const meta: ThinkingMetadata = {
          thinking,
          summary: data.summary,
          duration_ms: durationMs,
        };
        onThinkingCompleteRef.current?.(meta);
        break;
      }

      // ----- Research mode events ----------------------------------------------
      case 'research_start':
      case 'research_plan':
      case 'research_progress':
      case 'research_wave':
      case 'research_complete':
      case 'research_report':
      case 'research_error':
      // Enhanced research events (Feature 5)
      case SSE_EVENT.RESEARCH_STRATEGY:
      case SSE_EVENT.RESEARCH_CREDIBILITY:
      case SSE_EVENT.RESEARCH_FOLLOWUP:
        onResearchEventRef.current?.(event.event, parsed, researchCtx);
        break;

      // ----- Codegen (document generation) events --------------------------------
      //
      // FINISH.md P0-950. `codegen.isolation` was MISSING from this list while
      // useSendMessage.ts carried a full `case 'codegen.isolation'` arm and the
      // wiring gate certified the event as consumed — so the arm could not run,
      // the block kept saying "sandbox" after sandboxing had already failed,
      // and the user learned that their code ran on the host at
      // `codegen.complete`, after it had run. Forwarding is the half that was
      // missing; the arm, the store action and the renderer were all built.
      case 'codegen.start':
      case 'codegen.isolation':
      case 'codegen.file':
      case 'codegen.complete':
      case 'codegen.error':
        onCodegenEventRef.current?.(event.event, parsed);
        break;

      // ----- Agentic tool use events ---------------------------------------------
      case SSE_EVENT.TOOL_USE:
      case SSE_EVENT.TOOL_RESULT:
      case SSE_EVENT.TOOL_PENDING_APPROVAL:
      // FINISH.md P0-950, the second arm of the same defect: the server mints
      // this at the only site that can (agentic_handlers.go, local and cloud
      // loops), useSendMessage records the grant so AgenticProgress can offer a
      // Revoke, and nothing forwarded it. Not on SSE_EVENT: this name is a
      // string literal on both ends.
      case 'tool_always_allow_granted':
      case SSE_EVENT.AGENTIC_STEP:
      case SSE_EVENT.AGENTIC_COMPLETE:
        onToolEventRef.current?.(event.event, parsed);
        break;

      // ----- Artifact streaming events -----------------------------------------------
      case 'artifact_start':
      case 'artifact_delta':
      case 'artifact_stop':
        onArtifactEventRef.current?.(event.event, parsed);
        break;

      // ----- Image generation events (Feature 7) ------------------------------------
      case SSE_EVENT.IMAGEGEN_START:
      case SSE_EVENT.IMAGEGEN_PROGRESS:
      case SSE_EVENT.IMAGEGEN_COMPLETE:
      case SSE_EVENT.IMAGEGEN_ERROR:
        onImagegenEventRef.current?.(event.event, parsed);
        break;

      // ----- Speculative streaming events ----------------------------------------
      case 'speculative_start': {
        const data = parsed as { model: string };
        isSpeculativeRef.current = true;
        speculativeContentRef.current = '';
        setIsSpeculative(true);
        setStreamingModel(data.model);
        setStreamingState('streaming');
        break;
      }

      case 'speculative_delta': {
        const data = parsed as { content: string };
        // P0-1681: the speculative model's tokens are a model answer too, and
        // they land in the same `contentRef` the persisted message is built
        // from. Same filter, same reason as content_delta above.
        const specContent = sanitizeMessageText(data.content);
        // Accumulate speculative content (shown to user with visual distinction)
        speculativeContentRef.current += specContent;
        contentRef.current += specContent;
        deltaCountRef.current += 1;
        // RAF-batched update same as content_delta
        if (!rafPendingRef.current) {
          rafPendingRef.current = true;
          rafIdRef.current = requestAnimationFrame(() => {
            rafPendingRef.current = false;
            setStreamingContent(contentRef.current);
            setStreamingDeltaCount(deltaCountRef.current);
          });
        }
        onTokenRef.current?.(specContent);
        break;
      }

      case 'model_switch': {
        const data = parsed as {
          from: string;
          to: string;
          latency_ms: number;
          speculative_tokens: number;
        };
        // Preserve speculative content as a fallback in case the real model
        // completes with empty content (prevents silent data loss).
        speculativeBackupRef.current = speculativeContentRef.current;
        isSpeculativeRef.current = false;
        speculativeContentRef.current = '';
        deltaCountRef.current = 0;
        usageRef.current = {};
        modelRef.current = data.to;
        setIsSpeculative(false);
        setSpeculativeTarget(null);
        setStreamingModel(data.to);
        setStreamingDeltaCount(0);
        // Clear the content buffer so the quality model starts fresh.
        // The speculative tokens are preserved in speculativeBackupRef
        // and will be restored by CONTENT_STOP if the real model sends
        // no content (empty response fallback).
        contentRef.current = '';
        setStreamingContent('');
        if (process.env.NODE_ENV === 'development') {
          console.log(
            `[speculative] model_switch: ${data.from} → ${data.to} ` +
            `(${data.latency_ms}ms, ${data.speculative_tokens} spec tokens)`
          );
        }
        break;
      }

      default:
        reportUnhandledSSEEvent('useStreamingChat/router', String(event.event));
        break;
    }
  }

  /**
   * Cancel a specific stream by its ID, or the current stream if no ID given.
   */
  const cancelStream = useCallback(
    (streamId?: string) => {
      const mux = getMultiplexer();
      const id = streamId ?? currentStreamIdRef.current;
      if (id) {
        mux.cancelStream(id);
        if (id === currentStreamIdRef.current) {
          setStreamingState('cancelled');
          currentStreamIdRef.current = null;
          // CHAT-C04: Clean up timeouts on cancel
          clearStreamTimeouts();
          streamAbortControllerRef.current?.abort();
        }
      }
      setActiveStreams(mux.getActiveCount());
    },
    [],
  );

  /**
   * Cancel all active streams.
   */
  const cancelAll = useCallback(() => {
    const mux = getMultiplexer();
    mux.cancelAll();
    currentStreamIdRef.current = null;
    setStreamingState('cancelled');
    setActiveStreams(0);
    // CHAT-C04: Clean up all timeouts
    clearStreamTimeouts();
    streamAbortControllerRef.current?.abort();
  }, []);

  // Cleanup on unmount — clear ALL timers and abort in-flight streams
  // to prevent state updates after the component is unmounted.
  useEffect(() => {
    return () => {
      // CHAT-C04: Clean up timeouts on unmount
      clearStreamTimeouts();
      if (streamAbortControllerRef.current) {
        streamAbortControllerRef.current.abort();
        streamAbortControllerRef.current = null;
      }
      // BUG-5 FIX: Cancel the actual scheduled RAF to prevent post-unmount setState calls
      cancelAnimationFrame(rafIdRef.current);
      rafPendingRef.current = false;
      if (multiplexerRef.current) {
        multiplexerRef.current.cancelAll();
        multiplexerRef.current = null;
      }
    };
  }, []);

  return {
    streamingState,
    streamingContent,
    streamingDeltaCount,
    streamingModel,
    isSpeculative,
    speculativeTarget,
    sendMessage,
    cancelStream,
    cancelAll,
    activeStreams,
    /** Polish wave 5: current SSE reconnect attempt (0 when not reconnecting). */
    reconnectAttempt,
    reconnectMax,
  };
}
