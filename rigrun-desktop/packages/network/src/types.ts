// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * [[P3-1893]] -- `RigrunClientConfig`, `RequestOptions`, `StreamOptions`
 * and `ApiResponse` were deleted with `RigrunClient` itself. They
 * described the arguments of a class nothing ever instantiated, and a
 * config type for a deleted client is the same half-feature one layer
 * down. `RetryConfig` and `SSEEvent` stay: both are reached.
 */

/**
 * Retry configuration for failed requests.
 */
export interface RetryConfig {
  /** Maximum number of retry attempts. */
  maxRetries: number;
  /** Base delay in milliseconds before the first retry. */
  baseDelayMs: number;
  /** Maximum delay in milliseconds between retries. */
  maxDelayMs: number;
  /** Jitter factor (0-1) to randomize retry delays. */
  jitter: number;
  /** HTTP status codes that are eligible for retry. */
  retryableStatuses: number[];
}

/**
 * A Server-Sent Event parsed from an SSE stream.
 */
export interface SSEEvent {
  /** The event type (from "event:" field). Defaults to "message". */
  event: string;
  /** The event data (from "data:" field(s)). */
  data: string;
  /** The event ID (from "id:" field), if present. */
  id?: string;
  /** Reconnection time in ms (from "retry:" field), if present. */
  retry?: number;
}
