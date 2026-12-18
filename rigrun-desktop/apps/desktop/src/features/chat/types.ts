// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MemoryUsedEvent, WebSearchStatusEvent } from '@rigrun/network';

export type StreamingState =
  | 'idle'
  | 'connecting'
  | 'streaming'
  | 'reconnecting'
  | 'complete'
  | 'error'
  | 'cancelled';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model?: string;
  timestamp: number;
  streaming?: boolean;
  /**
   * Completion tokens, as measured and reported by the SERVER.
   *
   * FINISH.md P3-280. Undefined means the upstream reported no usage, which is
   * not the same as zero and must not be rendered as a number. The streaming
   * hook used to fill this in from a count of SSE frames whenever the usage
   * block was absent, so the message footer showed a frame count labelled
   * "N tokens" -- a number that was never a measurement.
   */
  tokenCount?: number;
  /**
   * Prompt tokens, as measured and reported by the SERVER.
   *
   * P3-280: the Go side has always put prompt_tokens in the final chunk's
   * usage block and nothing on this side read it, so the footer's "total
   * tokens" was only ever the completion half.
   */
  promptTokenCount?: number;
  finishReason?: string;
  /**
   * Polish wave 4: latency telemetry captured during streaming.
   * - ttftMs: time from send to first content delta. Includes any rolling-
   *   memory retrieval lag, so it's the user-perceived "wait".
   * - tokensPerSec: completion_tokens / total wall time, computed at
   *   CONTENT_STOP. Useful for spotting backend slowness at a glance.
   * Both are optional; older messages and non-streaming paths leave them
   * undefined and the metadata footer omits the badges.
   */
  ttftMs?: number;
  tokensPerSec?: number;
}

export interface StreamingProgress {
  state: StreamingState;
  tokenCount: number;
  content: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
}

export interface RoutingInfo {
  tier: string;
  reason: string;
  override: boolean;
  requested_model: string;
  air_gapped_tools_withheld?: boolean;
  tools_off_for_execution?: boolean;
}

/**
 * A mid-turn model swap, as the server decided it.
 *
 * The readiness screen names the model it found; this is the product
 * choosing a bigger one for a harder question. Measured 2026-09-24 it costs
 * 24-62s against 0.7s, so it is the single longest thing RigRun does
 * without explanation.
 */
export interface ModelUpgradeInfo {
  from: string;
  to: string;
  complexity: string;
}

/** Thinking metadata accumulated during extended thinking streaming. */
export interface ThinkingMetadata {
  thinking: string;
  summary?: string;
  duration_ms?: number;
}

/**
 * Metadata passed alongside a message send. Captures toggle menu state
 * and model options so the backend can act on them (e.g. run web search,
 * adjust style, enable extended thinking).
 */
/**
 * How much research a research-mode send should do.
 *
 * P3-171. These three names are the SAME vocabulary the server's
 * research.NormaliseDepth accepts and depthDescription describes to the
 * planner; a fourth value here without one there is a request that silently
 * runs deep.
 */
export type ResearchDepth = 'quick' | 'standard' | 'deep';

/** Default depth when the user has not chosen one (R3: Standard, not preview Deep). */
export const DEFAULT_RESEARCH_DEPTH: ResearchDepth = 'standard';

/** Attachment display info stored in message metadata for rendering. */
export interface AttachmentInfo {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

export interface SendMetadata {
  /** Enable web search augmentation (backend runs DuckDuckGo search). */
  webSearch?: boolean;
  /** Enable deep-analysis / research mode. */
  researchMode?: boolean;
  /**
   * How much research to do: 'quick', 'standard' or 'deep'.
   *
   * P3-171: there was no depth control anywhere in the product. Every research
   * request -- a single-fact lookup included -- was planned at 'deep' and run
   * against a three-wave, fifty-query budget, which is the difference between
   * a twenty-second answer and a multi-minute one the user did not ask for.
   * Omitted means deep, so an older client keeps exactly what it had.
   */
  researchDepth?: ResearchDepth;
  /**
   * Route this send through the agentic build stack (cloud architect, then the
   * local coder / verifier / breaker) instead of a chat completion.
   */
  buildMode?: boolean;
  /**
   * An existing project the build should change instead of starting fresh,
   * as an absolute path.
   *
   * Typed per build, never remembered. It points the run at the user's own
   * files, so leaving it set from last time would let a plan quietly assign
   * tasks across a repository they did not mean to open.
   */
  repoRoot?: string;
  /**
   * Send to the conversation even though a build is on screen.
   *
   * Set when the user has dismissed the build scope with esc — without it the
   * composer would silently keep routing to the reviewer and the user would
   * have no way to say something to the chat.
   */
  unscoped?: boolean;
  /** Research search scope: web (default), local (filesystem + vector store), hybrid (both). */
  /** Enable agentic tool use (backend runs multi-step tool loop). */
  toolsEnabled?: boolean;
  /** Style preset ID (e.g. 'concise', 'formal', 'creative'). */
  stylePreset?: string;
  /** Enable extended thinking (brainstorm before responding). */
  extendedThinking?: boolean;
  /** Thinking depth: quick (brief), standard (default), deep (thorough). */
  // Includes 'adaptive', which the backend resolves per message from the
  // query itself (server.go: classifyEffort). The model selector never emits
  // it — it only produces the three concrete depths from a model-ID suffix —
  // but the Settings default can be adaptive and that value goes on the wire.
  thinkingDepth?: 'adaptive' | 'quick' | 'standard' | 'deep';
  /**
   * Agentic tool-loop budget for this turn. Omitted means the server default.
   * Bounded server-side; a value above the ceiling is rejected.
   */
  maxIterations?: number;
  /** File IDs attached to this message (for research mode file reading). */
  fileIds?: string[];
  /** Attachment display info (name, size, type) for rendering in message bubbles. */
  attachments?: AttachmentInfo[];
  /** Speculative model for instant first tokens (e.g. 'gemma4:e2b'). */
  speculativeModel?: string;
  /** Wave 17: Enabled skill IDs — backend prepends all skill instructions to system prompt. */
  skillIds?: string[];
  /** Enable code mode — backend enters planning/execution state machine. */
  codeMode?: boolean;
  /** Active conversation id — sent as conversation_id so the backend can persist
   *  results (e.g. research reports) server-side, durable across SSE drops. */
  conversationId?: string | null;
  /** Assistant (streaming) message id this send is producing. Threaded back
   *  through onResearchEvent so concurrent research streams update the right
   *  message; not sent to the backend. */
  messageId?: string | null;
}

export interface UseStreamingChatOptions {
  apiUrl: string;
  headers?: Record<string, string>;
  onToken?: (content: string) => void;
  onComplete?: (message: ChatMessage) => void;
  /** ctx carries the originating stream's conversation/message id so a dropped
   *  research stream reconciles the correct chat even with concurrent runs. */
  onError?: (
    error: Error,
    ctx?: { conversationId: string | null; messageId: string | null },
  ) => void;
  onRoutingInfo?: (info: RoutingInfo) => void;
  /**
   * The server swapped the model mid-turn because the question asked for
   * more than the default. Emitted at the decision, before generation.
   */
  onModelUpgraded?: (info: ModelUpgradeInfo) => void;
  /** Called with thinking tokens during extended thinking phase. */
  onThinkingToken?: (content: string) => void;
  /** Called when extended thinking completes with full thinking metadata. */
  onThinkingComplete?: (meta: ThinkingMetadata) => void;
  /** Called when a research SSE event arrives (research_start, research_plan, etc.).
   *  ctx carries the originating stream's conversation/message id so concurrent
   *  research runs in different chats route to the correct conversation. */
  onResearchEvent?: (
    eventName: string,
    data: unknown,
    ctx?: { conversationId: string | null; messageId: string | null },
  ) => void;
  /** Called when a codegen SSE event arrives (codegen.start, codegen.file, etc.). */
  onCodegenEvent?: (eventName: string, data: unknown) => void;
  /** Called when an agentic tool use SSE event arrives (tool_use, tool_result, agentic_step, agentic_complete). */
  onToolEvent?: (eventName: string, data: unknown) => void;
  /** Called when an artifact SSE event arrives (artifact_start, artifact_delta, artifact_stop). */
  onArtifactEvent?: (eventName: string, data: unknown) => void;
  /** Called when an imagegen SSE event arrives (imagegen_start, imagegen_progress, etc.). */
  onImagegenEvent?: (eventName: string, data: unknown) => void;
  /**
   * Called once per turn when the user asked for a web search, with what
   * actually happened to it (FINISH.md P0-1642).
   *
   * ctx carries the originating stream's identity for the same reason
   * onResearchEvent does: the provenance of an answer must land on the message
   * that answer belongs to, even when another conversation is on screen.
   */
  onWebSearchStatus?: (
    status: WebSearchStatusEvent,
    ctx?: { conversationId: string | null; messageId: string | null },
  ) => void;
  onMemoryUsed?: (
    used: MemoryUsedEvent,
    ctx?: { conversationId: string | null; messageId: string | null },
  ) => void;
  maxConcurrent?: number;
}
