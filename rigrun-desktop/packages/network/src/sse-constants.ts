// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/** RigRun SSE Event Types (from Stage 2 API Contract) */
export const SSE_EVENT = {
  MESSAGE_START: 'message_start',
  CONTENT_DELTA: 'content_delta',
  CONTENT_STOP: 'content_stop',
  TOOL_USE: 'tool_use',
  TOOL_RESULT: 'tool_result',
  TOOL_PENDING_APPROVAL: 'tool_pending_approval',
  AGENTIC_STEP: 'agentic_step',
  AGENTIC_COMPLETE: 'agentic_complete',
  ERROR: 'error',
  // Extended thinking events — the backend sends these when the model
  // brainstorms before responding (extended thinking feature).
  THINKING_START: 'thinking_start',
  THINKING_DELTA: 'thinking_delta',
  THINKING_STOP: 'thinking_stop',
  // Enhanced research events — the backend sends these during deep research
  // to provide strategy, source credibility, and follow-up questions.
  RESEARCH_STRATEGY: 'research_strategy',
  // FINISH.md P3-199: RESEARCH_QUERY_REFINEMENT and
  // RESEARCH_SYNTHESIS_PROGRESS used to be declared here. No Go pipeline phase
  // ever mapped to either name, so no server has ever sent one, while this
  // file, useSendMessage, useStreamingChat and researchStore all carried a
  // full receiving surface for them. Both halves of the bridge, neither end
  // connected. scripts/wiring-gate.mjs RULE 2 is what makes that state
  // uncreatable from now on.
  RESEARCH_CREDIBILITY: 'research_credibility',
  RESEARCH_FOLLOWUP: 'research_followup',
  // Sandbox execution events.
  //
  // FINISH.md P3-66 — DELIBERATE ZERO-CONSUMER DECLARATION. Registered here
  // for the wiring gate rather than deleted, and the old comment above these
  // ("the backend sends these") was the load-bearing untruth.
  //
  // The backend emits these ONLY from /v1/sandbox/{id}/exec/stream. It has
  // never emitted them on the chat completions stream, which is where the
  // desktop listened for them -- so the whole receiving surface
  // (sandbox-output-block.tsx, sandboxStore, content-panel-output, the
  // onSandboxEvent branch) could not fire, and was removed rather than wired.
  // Wiring it would have meant building the sandbox exec UI, which is a
  // feature and not a fix; a facade that reports success is worse than an
  // absent feature.
  //
  // The names stay because the endpoint that emits them is real and still
  // served. Whoever builds that UI needs this vocabulary. Nothing in the
  // desktop consumes them today, and that is intended, not an oversight.
  SANDBOX_START: 'sandbox_start',
  SANDBOX_STDOUT: 'sandbox_stdout',
  SANDBOX_STDERR: 'sandbox_stderr',
  SANDBOX_OUTPUT: 'sandbox_output',
  SANDBOX_COMPLETE: 'sandbox_complete',
  SANDBOX_ERROR: 'sandbox_error',
  // Image generation events — the backend sends these when images are being
  // generated via a local ComfyUI or SD WebUI provider (Feature 7).
  IMAGEGEN_START: 'imagegen_start',
  IMAGEGEN_PROGRESS: 'imagegen_progress',
  IMAGEGEN_COMPLETE: 'imagegen_complete',
  IMAGEGEN_ERROR: 'imagegen_error',
  // Web search provenance for one turn — FINISH.md P0-1642.
  //
  // Emitted by the streaming chat handler ONLY when the user asked for a web
  // search, immediately after `routing_info` and before the first token. Every
  // branch of the server's web-search block used to end in a log line and
  // nothing else, so a search that failed produced a confident uncited answer
  // under a lit badge and the renderer had no way to know. The badge cannot
  // retract itself over a signal nobody sends.
  //
  // It carries success as well as failure on purpose: a client that only hears
  // about failures cannot tell "the search worked" from "this server is too old
  // to tell you", and those two have to look different.
  WEB_SEARCH_STATUS: 'web_search_status',
  MEMORY_USED: 'memory_used',

  // ---------------------------------------------------------------------
  // THE ORCHESTRATOR STREAMS -- FINISH.md [[P3-226]]
  // ---------------------------------------------------------------------
  //
  // These six were RAW STRING ARMS in features/orchestrator/api.ts, on two
  // switches, and therefore invisible to scripts/wiring-gate.mjs RULES 1 and 2:
  // the gate resolves `case SSE_EVENT.X:` against this table, so an arm spelled
  // `case 'snapshot':` is not an arm it can see. The gate said so itself --
  // "DID NOT CHECK 2 switch(es) that read the wire directly" -- which is the
  // honest form of a blind spot and is not a substitute for closing it.
  //
  // Registration, not a rename, is the fix: the strings on the wire are
  // unchanged, and the Go emitters are unchanged. What changes is that the
  // vocabulary is DECLARED ONCE, so a name that stops being sent, or one that
  // starts being sent with no arm, is now something a gate can find.
  //
  // Derived from the emitters, not from the client: `send("...")` in
  // go-server/internal/server/orchestrator_api.go and orchestrator_runs.go is
  // the complete list, and it is exactly these six.
  //
  //   /v1/orchestrator/runs/{id}/stream  -> snapshot, done
  //   /v1/orchestrator/.../run (stream)  -> progress, task_result, result,
  //                                          error, done
  ORCH_SNAPSHOT: 'snapshot',
  ORCH_PROGRESS: 'progress',
  ORCH_TASK_RESULT: 'task_result',
  ORCH_RESULT: 'result',
  ORCH_DONE: 'done',
  // `error` is already declared above as ERROR with the same wire value; the
  // orchestrator sends the same name. It is NOT redeclared here, because two
  // members with one value is the duplicate-declaration defect this row is
  // about, one table further in.
} as const;

export type SSEEventType = typeof SSE_EVENT[keyof typeof SSE_EVENT];

/** Typed event data interfaces */
export interface MessageStartEvent {
  id: string;
  model: string;
  role: string;
}

export interface ContentDeltaEvent {
  content: string;
  index: number;
  /**
   * Upstream response id for this generation. A change mid-stream means the
   * server restarted the answer (a reconnect re-POSTs the original request),
   * so an accumulator must replace rather than append.
   */
  generation_id?: string;
}

export interface ContentStopEvent {
  finish_reason: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ToolUseEvent {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_call_id: string;
}

export interface StreamErrorEvent {
  code: string;
  message: string;
  retryable: boolean;
}

/** Tool pending approval: the backend is waiting for user approval before executing. */
export interface ToolPendingApprovalEvent {
  tool_call_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
}

/** Agentic tool result: tool execution completed. */
export interface ToolResultEvent {
  tool_call_id: string;
  output: string;
  is_error: boolean;
  duration_ms: number;
}

/** Agentic step: iteration progress within the agentic loop. */
export interface AgenticStepEvent {
  step: number;
  max_steps: number;
  tool_name: string;
  status: string;
}

/** Agentic complete: the agentic loop has finished. */
export interface AgenticCompleteEvent {
  total_steps: number;
  total_duration_ms: number;
}

/** Extended thinking: model begins brainstorming before responding. */
export interface ThinkingStartEvent {
  /** Unique block ID for this thinking segment. */
  block_id?: string;
}

/** Extended thinking: incremental thinking content. */
export interface ThinkingDeltaEvent {
  content: string;
}

/** Extended thinking: brainstorming phase complete. */
export interface ThinkingStopEvent {
  /** AI-generated summary of what the model thought about. */
  summary?: string;
  /** Duration of the thinking phase in milliseconds. */
  duration_ms?: number;
  /** Sanitized thinking content (accumulated server-side, system refs stripped). */
  content?: string;
}

// ---------------------------------------------------------------------------
// Enhanced Research event interfaces
// ---------------------------------------------------------------------------

/** Research strategy determined by the planner agent. */
export interface ResearchStrategyEvent {
  topic: string;
  depth_level: 'quick' | 'standard' | 'deep' | 'comprehensive';
  questions: Array<{
    question: string;
    priority: number;
    category: string;
  }>;
  hypotheses: string[];
  search_strategy: Array<{
    phase: number;
    queries: string[];
    purpose: string;
    max_results: number;
  }>;
  estimated_time: string;
}

/** Credibility assessment for a discovered source. */
export interface ResearchCredibilityEvent {
  url: string;
  domain: string;
  domain_tier: number;
  recency_score: number;
  cross_ref_count: number;
  overall_score: number;
  tier: 'high' | 'medium' | 'low' | 'unknown';
}

/** Follow-up questions suggested after research completion. */
export interface ResearchFollowupEvent {
  questions: Array<{
    question: string;
    rationale: string;
    depth: string;
  }>;
}

// ---------------------------------------------------------------------------
// Sandbox execution event interfaces (Feature 6: Code Interpreter)
// ---------------------------------------------------------------------------

/** Sandbox execution has started in a Docker container. */
export interface SandboxStartEvent {
  sandbox_id: string;
  language: string;
}

/** Stdout data from a running sandbox. */
export interface SandboxStdoutEvent {
  sandbox_id: string;
  data: string;
}

/** Stderr data from a running sandbox. */
export interface SandboxStderrEvent {
  sandbox_id: string;
  data: string;
}

/** An output file was produced by the sandbox. */
export interface SandboxOutputEvent {
  sandbox_id: string;
  file: {
    name: string;
    path: string;
    size_bytes: number;
    mime_type: string;
  };
}

/** Sandbox execution has completed. */
export interface SandboxCompleteEvent {
  sandbox_id: string;
  exit_code: number;
  duration: number;
}

/** Sandbox execution encountered an error. */
export interface SandboxErrorEvent {
  sandbox_id: string;
  error: string;
}

// ---------------------------------------------------------------------------
// Image Generation event interfaces (Feature 7: Local Image Generation)
// ---------------------------------------------------------------------------

/** Image generation has started on a local provider. */
export interface ImagegenStartEvent {
  generation_id: string;
  provider: string;
  model: string;
  prompt: string;
}

/** Progress update during image generation (per-step). */
export interface ImagegenProgressEvent {
  generation_id: string;
  step: number;
  total_steps: number;
  progress: number;
  preview_url?: string;
}

/** Image generation completed successfully. */
export interface ImagegenCompleteEvent {
  generation_id: string;
  images: { file_id: string; width: number; height: number }[];
  seed: number;
  duration: number;
}

/** Image generation encountered an error. */
export interface ImagegenErrorEvent {
  generation_id: string;
  error: string;
}

// ---------------------------------------------------------------------------
// Web search provenance (FINISH.md P0-1642)
// ---------------------------------------------------------------------------

/**
 * What happened to web search on one turn.
 *
 * `searched` and `results_injected` are separate fields, not one boolean,
 * because "a search ran and found nothing" is a different fact from "no search
 * ran" and from "results reached the model". Collapsing them is what let an
 * unsourced answer read as a sourced one.
 *
 * `status` is the token the UI switches on; the sentences live in `t()`.
 * `detail` is the transport error verbatim — machine output, not our prose,
 * which is why it is the only untranslated field.
 */
export interface WebSearchStatusEvent {
  /**
   * ok       results reached the prompt the model answered from
   * empty    a query left the machine and the chain returned nothing
   * skipped  the server declined to search before opening a socket
   * blocked  policy refused it (classification ceiling, offline mode)
   * error    it was attempted and it failed
   */
  status: 'ok' | 'empty' | 'skipped' | 'blocked' | 'error';
  /** Which branch ended the search: no_user_query, trivial, conversational, policy, search_failed, no_results, results_injected. */
  reason: string;
  /** The transport error, when there was one. */
  detail?: string;
  /** A query actually left the machine. */
  searched: boolean;
  /** Search results were injected into the prompt. */
  results_injected: boolean;
}

/** Persistent memory / RAG provenance for one turn (B28). */
export interface MemoryUsedEvent {
  count: number;
  conversation_ids: string[];
  titles?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// reportUnhandledSSEEvent
//
// FINISH.md P3-159. Every SSE dispatch switch in this app used to end without a
// `default` arm, or with `default: break` -- useStreamingChat's router said so
// out loud: "Unknown event types are silently ignored". That single omission is
// the reason "built but never joined" is invisible on the event path: a server
// can ship a new event, the client can carry a handler for an event no server
// sends, and neither half makes a sound. Every zero-caller defect this project
// has found on the FUNCTION path at least had a symbol someone could grep for.
// An event name that nobody switches on leaves no trace at all.
//
// So the arm exists, and it is loud. Not `throw`: an unrecognised event is a
// wiring bug, not a corrupt stream, and killing a live conversation over one is
// a worse outcome than the bug. Not silent either -- silence is the defect.
//
// The counter is the part that matters in production, where nobody is reading
// a console: `unhandledSSEEvents` accumulates every name that arrived with no
// consumer, so a support bundle can answer "did the server send you something
// this build does not understand?" without a debugger.
// ---------------------------------------------------------------------------

/** Every event name that arrived with no case arm, and how often. */
export const unhandledSSEEvents = new Map<string, number>();

/**
 * Record an SSE event that reached a dispatch switch with no matching case.
 *
 * @param where  the switch that could not handle it, e.g. 'useSendMessage/research'
 * @param event  the event name as it arrived on the wire
 */
export function reportUnhandledSSEEvent(where: string, event: string): void {
  unhandledSSEEvents.set(event, (unhandledSSEEvents.get(event) ?? 0) + 1);
  // Once per name per session. A stream can deliver thousands of deltas, and a
  // warning per delta is a warning nobody reads.
  if (unhandledSSEEvents.get(event) === 1) {
    console.warn(
      `[sse] ${where}: no handler for event "${event}". Either the server emits it ` +
        'and this client has no case arm, or the name changed on one side only. ' +
        'scripts/wiring-gate.mjs RULE 1 exists to make this uncreatable.',
    );
  }
}
