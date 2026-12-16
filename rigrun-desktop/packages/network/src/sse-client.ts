// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SSEEvent } from "./types.js";
import { parseSSEStream } from "./sse.js";

/**
 * Configuration options for the reconnecting SSE client.
 */
export interface SSEClientOptions {
  /** URL to connect to for the SSE stream. */
  url: string;
  /** Additional headers to send with the request. */
  headers?: Record<string, string>;
  /** Request body (for POST streams). */
  body?: string;
  /** HTTP method. Defaults to "GET". */
  method?: "GET" | "POST";
  /** Initial reconnect delay in ms. Defaults to 1000. */
  reconnectDelay?: number;
  /** Max reconnect delay in ms. Defaults to 30000. */
  maxReconnectDelay?: number;
  /** Max reconnect attempts before giving up. Defaults to 5. */
  maxReconnectAttempts?: number;
  /** Jitter factor for reconnect delay (0-1). Defaults to 0.2. */
  jitterFactor?: number;
  /** Heartbeat timeout in ms — disconnect if no event received. Defaults to 45000. */
  heartbeatTimeout?: number;
  /** AbortSignal for external cancellation. */
  signal?: AbortSignal;
}

/**
 * An RFC 7807 problem body, exactly as the server sent it.
 *
 * FINISH.md P0-197. The Go server refuses a chat turn BEFORE the stream opens
 * -- `httputil.WriteProblem(w, routingRefusalProblem(routeErr))` -- with a body
 * that distinguishes seven different routing refusals and names, per refusal, the
 * screen that fixes it. This client threw all of it away: `!response.ok` became
 * `new Error("SSE connection failed: 503 Service Unavailable")` and the body
 * was never read, so by the time the renderer's humaniser saw the failure the
 * only fact left was the status code, and every one of the six collapsed into
 * "The chat service is overloaded. Try again in a moment."
 *
 * THE RULE, and it is general: a problem type no renderer reads is not an API,
 * it is a comment. The server may be as precise as it likes; precision that
 * dies at a transport boundary is indistinguishable from never having existed.
 * This interface is where the reading starts.
 */
export interface SSEProblem {
  /** The RFC 7807 `type` URN, e.g. urn:rigrun:error:routing:no_provider_available. */
  type: string;
  title?: string;
  detail?: string;
  /** The HTTP status, always the response's -- never the body's claim. */
  status: number;
  /**
   * RFC 7807 section 3.2 extension members -- the OPERANDS of the URN.
   *
   * FINISH.md P0-542, and it is this file's own lesson arriving a second time
   * one field further in. P0-341 gave `httputil.ProblemDetails` extension
   * members and the vision refusal has shipped `model` (the model that would
   * actually have answered) and `requested_model` (the routing hint the caller
   * named, present only when they named one) ever since -- precisely so a
   * renderer could build a model picker instead of parsing a sentence. This
   * transport read four members and dropped the rest, so on the STREAMING chat
   * path, which is where that refusal is actually produced
   * (server.go:3389 -> refuseImagesModelCannotSee, 237 lines above
   * sw.WriteHeaders()), the operands died here.
   *
   * `lib/api.ts` already does this for the non-streaming path and names the
   * same six core members; a member added to one set must be added to the
   * other, and __tests__/p0-542-the-refusal-operands-reach-the-renderer.test.ts
   * reads both files and fails when they disagree.
   *
   * Undefined when the document carried no extension members at all -- which
   * is different from an empty object, and is what an older server sends.
   */
  extensions?: Record<string, unknown>;
}

/**
 * The six members RFC 7807 defines. Everything else in the document is an
 * extension member, flattened at the top level per section 3.2 -- NOT nested
 * under an `extensions` key, which is the shape `httputil.MarshalJSON` writes
 * and the reason this list has to exist on the reading side too.
 *
 * Exported so the agreement between this file and `lib/api.ts`'s
 * `PROBLEM_CORE_MEMBERS` is something a test can assert rather than something
 * two files happen to spell the same way today.
 */
export const SSE_PROBLEM_CORE_MEMBERS: readonly string[] = [
  "type",
  "title",
  "status",
  "detail",
  "instance",
  "trace_id",
];

/**
 * A non-OK HTTP response to the stream request.
 *
 * The `message` is byte-for-byte what this client threw before, so every
 * existing status-code branch downstream keeps working unchanged. What is new
 * is `problem`: null when the server sent no parseable problem body, and the
 * server's own facts when it did.
 */
export class SSEHttpError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly problem: SSEProblem | null;

  constructor(status: number, statusText: string, problem: SSEProblem | null) {
    // STATUS 0 IS NOT A STATUS. fetch reports 0 with an empty statusText when
    // the request never completed -- refused, dropped, aborted or blocked --
    // so the old message reached the user as "SSE connection failed: 0 .":
    // a number nobody can act on, then nothing, then the punctuation that was
    // meant to follow the status text. Measured on a deliberately truncated
    // stream. The condition has a name, and the name is the useful part.
    super(
      status === 0
        ? 'The connection to the chat service closed before the answer finished.'
        : `SSE connection failed: ${status} ${statusText}`.trimEnd(),
    );
    this.name = "SSEHttpError";
    this.status = status;
    this.statusText = statusText;
    this.problem = problem;
  }
}

/**
 * Read an RFC 7807 body off a failed response, or return null.
 *
 * Never throws and never rejects: a body that cannot be read or parsed must
 * still produce the status error, because a transport failure reported as a
 * parse failure is worse than one reported coarsely. Only a JSON content type
 * is read at all, so an HTML error page from a proxy is not pulled into memory.
 */
async function readProblem(response: Response): Promise<SSEProblem | null> {
  try {
    const ct = response.headers.get("content-type") ?? "";
    if (!/json/i.test(ct)) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    const o = body as Record<string, unknown>;
    if (typeof o.type !== "string" || o.type === "") return null;
    // P0-542. Everything that is not one of the six core members. Carried
    // verbatim and interpreted nowhere in this file: the transport's job is to
    // carry the server's facts, and deciding what they MEAN is
    // model-readiness.ts's, which is the module that owns the refusal
    // vocabulary.
    const extensions: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(o)) {
      if (!SSE_PROBLEM_CORE_MEMBERS.includes(key)) extensions[key] = value;
    }
    return {
      type: o.type,
      title: typeof o.title === "string" ? o.title : undefined,
      detail: typeof o.detail === "string" ? o.detail : undefined,
      // The response's status, not the body's. A body is free to lie; the
      // status line is what actually happened.
      status: response.status,
      // Undefined rather than `{}` when there were none: absent and empty are
      // different answers, and only the first one means "this server said
      // nothing extra".
      extensions: Object.keys(extensions).length > 0 ? extensions : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * The problem-type prefix the Go server uses for ROUTING refusals.
 *
 * `routingRefusalProblem` (go-server/internal/server/server.go) mints exactly
 * seven of these -- no_provider_available, cloud_not_configured,
 * no_eligible_tier, circuit_open, budget_exceeded, session_budget_exceeded and
 * the `failed` catch-all -- and every one of them is a decision the router made
 * about CONFIGURATION or BUDGET, before a single token of inference was
 * attempted. Two carry 402 and five carry 503.
 *
 * That 503 is why the status code alone cannot decide this. A bare 503 from a
 * proxy, or the generic `urn:rigrun:error:server:unavailable`, is a capacity
 * fact that a second later may not be true. A `routing:` 503 is a verdict: the
 * same request, re-POSTed, re-enters the same router, reads the same
 * configuration and the same budget ledger, and produces the same refusal. The
 * type URN is the only thing in the response that tells the two apart, which is
 * precisely why P0-197 troubled itself to rescue it.
 */
const ROUTING_REFUSAL_PREFIX = "urn:rigrun:error:routing:";

/**
 * The 4xx statuses that are an INVITATION to try again rather than a verdict.
 *
 * 408 and 425 describe the transport (the request did not arrive in time; it
 * arrived too early to be replay-safe) and 429 is the server explicitly saying
 * "not now" rather than "no". Everything else in the 4xx class is a statement
 * about THIS request -- its address, its credentials, its body, its budget --
 * and re-sending an identical request cannot change any of them.
 */
const RETRIABLE_4XX = new Set([408, 425, 429]);

/**
 * Should this failure be retried?
 *
 * FINISH.md P0-209. `handleDisconnect` used to answer "yes, until the budget
 * runs out" for every failure that reached it, because the only question it
 * asked was how many attempts were left. A non-OK HTTP status and a dropped
 * socket took the identical path. So the routing refusal that P0-197 taught the
 * server to state precisely -- two facts and two in-app actions -- was preceded
 * by FOUR identical POSTs and three backoff sleeps (~1s + ~2s + ~4s) before the
 * user saw anything at all. The server had already decided, four times, and the
 * user waited seven seconds to be told the first answer.
 *
 * A refusal is a verdict. A drop is a transport failure. Retry the second,
 * never the first. The rules, in order:
 *
 *   1. Not an `SSEHttpError` at all -- a dropped connection, a heartbeat
 *      timeout, "stream ended unexpectedly", a DNS failure. The server never
 *      got to answer, so there is nothing to re-read. RETRY.
 *   2. An `SSEHttpError` carrying a `urn:rigrun:error:routing:` problem. The
 *      router decided. REFUSE.
 *   3. Any other 4xx, barring 408/425/429. A statement about this request.
 *      REFUSE.
 *   4. Anything else non-OK -- 5xx without a routing type, and the 3xx/1xx that
 *      should never reach here. Capacity, gateways, proxies: facts that can
 *      stop being true. RETRY.
 *
 * `.status` and `.problem` are read straight off `SSEHttpError`; nothing here
 * re-reads a body or re-parses a message string, because the body has already
 * been consumed by the time this runs and a message string is not an API.
 *
 * Exported so the policy can be falsified per status class without driving a
 * whole connection, and so a consumer can ask the same question this client
 * asks rather than inventing a second, divergent answer.
 */
export function isRetriableSSEFailure(error: unknown): boolean {
  if (!(error instanceof SSEHttpError)) return true;
  if (error.problem?.type?.startsWith(ROUTING_REFUSAL_PREFIX)) return false;
  if (error.status >= 400 && error.status <= 499) {
    return RETRIABLE_4XX.has(error.status);
  }
  return true;
}

/** Possible states of the SSE client. */
export type SSEClientState =
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed"
  | "failed";

/**
 * Event callbacks for the SSE client.
 */
export interface SSEClientEvents {
  /** Called for every SSE event received. */
  onEvent: (event: SSEEvent) => void;
  /** Called when the client state changes. */
  onStateChange?: (state: SSEClientState) => void;
  /** Called when an error occurs. */
  onError?: (error: Error) => void;
  /** Called before each reconnect attempt. */
  onReconnect?: (attempt: number) => void;
}

const DEFAULT_RECONNECT_DELAY = 1000;
const DEFAULT_MAX_RECONNECT_DELAY = 30000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_JITTER_FACTOR = 0.2;
const DEFAULT_HEARTBEAT_TIMEOUT = 45000;

/**
 * Resolve an SSE URL that may be RELATIVE.
 *
 * FINISH.md P3-102 -- a regression from our own P0-61 fix. The constructor
 * called `new URL(options.url)` with one argument and no guard.
 * `getChatCompletionsBase()` now correctly returns `''` in browser mode
 * (P0-61's same-origin rule, which exists because an absolute default silently
 * connected a dev UI to the developer's production backend), so
 * `useStreamingChat` builds `/v1/chat/completions` -- and one-argument
 * `new URL` throws on a path. The user saw the raw DOMException string
 * "Failed to construct URL: Invalid URL" beside an unactionable Retry, on
 * EVERY message, plain chat and research alike, within three seconds. Electron
 * was unaffected because it keeps an absolute default -- so the fix shipped for
 * the dev-writes-to-production bug broke streaming for the one mode it fixed.
 *
 * A relative URL resolves against the document, which is what same-origin
 * means. `fetch` would have done this by itself; it is the protocol CHECK below
 * that needed an absolute URL to reason about, and it now gets one describing
 * where the page actually is -- so an https page's same-origin stream passes,
 * and an http://evil.example page's does not.
 *
 * With no document to resolve against -- SSR, a worker, a node test -- a
 * relative URL genuinely cannot be resolved, and that now fails with a sentence
 * naming the URL rather than a DOMException naming nothing.
 */
function resolveSseUrl(url: string): URL {
  const loc = (globalThis as { location?: { href?: string } }).location;
  const base = typeof loc?.href === 'string' ? loc.href : undefined;
  try {
    return new URL(url, base);
  } catch {
    throw new Error(
      base
        ? `SSE URL could not be resolved: "${url}" relative to ${base}`
        : `SSE URL "${url}" is relative and there is no page origin to resolve ` +
          `it against, so there is no server for it to mean. Configure an ` +
          `absolute backend address in Settings > Backend.`,
    );
  }
}

/**
 * Reconnecting SSE client that wraps native fetch and pipes through
 * the existing `parseSSEStream` async generator.
 *
 * Supports exponential backoff with jitter for reconnection, heartbeat
 * timeout detection, and Last-Event-ID tracking.
 */
export class SSEClient {
  private readonly options: Required<
    Pick<
      SSEClientOptions,
      | "url"
      | "method"
      | "reconnectDelay"
      | "maxReconnectDelay"
      | "maxReconnectAttempts"
      | "jitterFactor"
      | "heartbeatTimeout"
    >
  > &
    SSEClientOptions;
  private readonly events: SSEClientEvents;

  private state: SSEClientState = "closed";
  private abortController: AbortController | null = null;
  private lastEventId: string | undefined;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  /**
   * [[P3-1893]] -- the reason the watchdog aborted, held until the catch in
   * `doConnect` can hand it to `handleDisconnect`.
   *
   * The watchdog cannot call `onError` itself: that is the decision
   * `handleDisconnect` owns, and firing before it made every quiet interval
   * look like a hard failure even when a reconnect was already on the
   * budget. It also cannot simply abort and say nothing, because the abort
   * surfaces as `AbortError` -- the mechanism, not the fault. So the
   * sentence travels with the abort and is substituted for it.
   */
  private pendingFailure: Error | null = null;

  constructor(options: SSEClientOptions, events: SSEClientEvents) {
    // F-32: Validate URL protocol -- require HTTPS unless localhost or Tailscale
    const parsedUrl = resolveSseUrl(options.url);
    if (parsedUrl.protocol !== 'https:') {
      const hostname = parsedUrl.hostname;
      const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
      // Tailscale CGNAT range: 100.64.0.0/10 (100.64.x.x - 100.127.x.x)
      const isTailscale = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hostname);
      const isPrivateNetwork = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname);
      if (!isLocalhost && !isTailscale && !isPrivateNetwork) {
        throw new Error(
          `Insecure SSE URL rejected: ${parsedUrl.origin}. HTTPS is required for non-localhost connections.`
        );
      }
    }

    this.options = {
      method: "GET",
      reconnectDelay: DEFAULT_RECONNECT_DELAY,
      maxReconnectDelay: DEFAULT_MAX_RECONNECT_DELAY,
      maxReconnectAttempts: DEFAULT_MAX_RECONNECT_ATTEMPTS,
      jitterFactor: DEFAULT_JITTER_FACTOR,
      heartbeatTimeout: DEFAULT_HEARTBEAT_TIMEOUT,
      ...options,
    };
    this.events = events;

    // If an external signal is provided, listen for abort
    if (this.options.signal) {
      this.options.signal.addEventListener("abort", () => {
        this.disconnect();
      });
    }
  }

  /**
   * Initiate the SSE connection. Resolves once the first connection
   * attempt completes (either successfully or with an error that
   * triggers reconnection logic).
   */
  async connect(): Promise<void> {
    if (this.state === "open" || this.state === "connecting") {
      return;
    }
    this.reconnectAttempts = 0;
    await this.doConnect();
  }

  /**
   * Cleanly disconnect the client. No further reconnection will be
   * attempted after this call.
   */
  disconnect(): void {
    this.clearHeartbeatTimer();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.setState("closed");
  }

  /** Return the current client state. */
  getState(): SSEClientState {
    return this.state;
  }

  /** Return the last received event ID, if any. */
  getLastEventId(): string | undefined {
    return this.lastEventId;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private setState(next: SSEClientState): void {
    if (this.state !== next) {
      this.state = next;
      this.events.onStateChange?.(next);
    }
  }

  private async doConnect(): Promise<void> {
    this.setState("connecting");
    this.abortController = new AbortController();

    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      ...this.options.headers,
    };

    if (this.lastEventId !== undefined) {
      headers["Last-Event-ID"] = this.lastEventId;
    }

    const fetchInit: RequestInit = {
      method: this.options.method,
      headers,
      signal: this.abortController.signal,
    };

    if (this.options.body && this.options.method === "POST") {
      fetchInit.body = this.options.body;
    }

    try {
      const response = await fetch(this.options.url, fetchInit);

      if (!response.ok) {
        // P0-197: read the problem body BEFORE throwing. This is the only
        // place in the renderer that ever holds the Response, so it is the
        // only place the server's reason can be rescued.
        throw new SSEHttpError(
          response.status,
          response.statusText,
          await readProblem(response),
        );
      }

      if (!response.body) {
        throw new Error("SSE response has no body stream");
      }

      // Connection succeeded — reset reconnect counter
      this.reconnectAttempts = 0;
      this.setState("open");
      this.resetHeartbeatTimer();

      // Reset the watchdog on ANY bytes, not just parsed events — the server's
      // keepalive is an SSE comment, which yields nothing.
      for await (const event of parseSSEStream(response.body, () =>
        this.resetHeartbeatTimer(),
      )) {
        // If we were disconnected while iterating, bail out
        if (this.state === "closed" || this.state === "failed") {
          break;
        }

        this.resetHeartbeatTimer();

        if (event.id !== undefined) {
          this.lastEventId = event.id;
        }

        // Honour server-sent retry interval
        // F-68: Clamp server-sent retry delay to safe bounds
        if (event.retry !== undefined) {
          this.options.reconnectDelay = Math.max(500, Math.min(event.retry, 60000));
        }

        this.events.onEvent(event);
      }

      // Stream ended normally — treat as disconnection unless we closed
      if (this.state === "open") {
        await this.handleDisconnect(
          new Error("SSE stream ended unexpectedly")
        );
      }
    } catch (err: unknown) {
      if (this.state === "closed") {
        // disconnect() was called — do nothing
        return;
      }

      // [[P3-1893]]: an abort the WATCHDOG started carries its own reason;
      // `AbortError` names the mechanism and the consumer needs the fault.
      const pending = this.pendingFailure;
      this.pendingFailure = null;
      const error =
        pending ?? (err instanceof Error ? err : new Error(String(err)));

      // Abort errors from our own controller are expected during disconnect
      // Note: state may have changed to "closed" concurrently via disconnect()
      if (error.name === "AbortError" && this.getState() === "closed") {
        return;
      }

      // Polish wave 5: do NOT propagate the error to the consumer here.
      // handleDisconnect decides whether we're going to retry; if so the
      // UI should see 'reconnecting' state, not an error. The error gets
      // surfaced only once retries are exhausted (see handleDisconnect
      // below). This stops every transient drop from showing the user a
      // hard "Backend unreachable" message that goes away on its own.
      await this.handleDisconnect(error);
    }
  }

  private async handleDisconnect(error: Error): Promise<void> {
    this.clearHeartbeatTimer();

    if (this.state === "closed") {
      return;
    }

    // FINISH.md P0-209 -- and this check goes BEFORE the budget check, which
    // is the whole of the fix. A refusal has no business consuming a reconnect
    // budget: the budget exists to outlast a flaky link, and a verdict is not
    // a flaky link. Straight to `failed` and straight to `onError`, with no
    // `onReconnect` fired -- so the renderer never raises a "Reconnecting..."
    // banner for a decision that will not change, and `humanizeStreamError`
    // reaches the server's own sentence on the FIRST response instead of the
    // fourth.
    if (!isRetriableSSEFailure(error)) {
      this.setState("failed");
      this.events.onError?.(error);
      return;
    }

    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      this.setState("failed");
      // Polish wave 5: we tried our reconnect budget and gave up — NOW
      // surface the original error to the consumer.
      this.events.onError?.(error);
      return;
    }

    this.reconnectAttempts++;
    this.setState("reconnecting");
    this.events.onReconnect?.(this.reconnectAttempts);

    const delay = this.computeReconnectDelay(this.reconnectAttempts);
    await this.sleep(delay);

    // Check again — could have been disconnected during the await
    // Note: state may have changed to "closed" concurrently via disconnect()
    if (this.getState() === "closed") {
      return;
    }

    await this.doConnect();
  }

  /**
   * Compute delay with exponential backoff and jitter.
   */
  private computeReconnectDelay(attempt: number): number {
    const base = this.options.reconnectDelay * Math.pow(2, attempt - 1);
    const capped = Math.min(base, this.options.maxReconnectDelay);
    const jitter = capped * this.options.jitterFactor * (Math.random() * 2 - 1);
    return Math.max(0, capped + jitter);
  }

  private resetHeartbeatTimer(): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setTimeout(() => {
      if (this.state === "open") {
        // [[P3-1893]]: record the reason, then abort. `handleDisconnect`
        // decides whether the consumer hears about it -- the same rule the
        // catch in `doConnect` states in its own comment.
        this.pendingFailure = new Error("SSE heartbeat timeout");
        // Force reconnect by aborting the current connection
        if (this.abortController) {
          this.abortController.abort();
          this.abortController = null;
        }
      }
    }, this.options.heartbeatTimeout);
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
