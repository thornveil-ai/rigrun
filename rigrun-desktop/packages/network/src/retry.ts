// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RetryConfig } from "./types.js";

/**
 * THE retry configuration. FINISH.md P3-206 / P3-203.
 *
 * NET-F04: only 5xx server errors are retried. 4xx errors (including 408
 * Request Timeout and 429 Too Many Requests) are NEVER retried because they
 * indicate client-side issues or rate limiting that should be surfaced to the
 * caller immediately.
 *
 * NOT every 5xx. `retryableStatuses` is an ENUMERATION, not a range, and that
 * distinction is the subject of P3-203: `apps/desktop/src/lib/api.ts` carried
 * its own `status >= 500 && status <= 599` and so retried 501 Not Implemented
 * three times, costing ~7s of backoff before the truth surfaced. A 501 is a
 * statement about what the server CAN do; sending the same request again cannot
 * change the answer. Same for 505 HTTP Version Not Supported and 510 Not
 * Extended. The four listed below are the ones where a retry plausibly gets a
 * different result.
 *
 * P3-206: that made two implementations of one policy, and they disagreed. The
 * retry policy decides how long a failing egress is re-attempted, which is
 * security-adjacent, so two copies means a hardening change lands in one and
 * silently misses the other. api.ts imports this now; `index.ts` re-exports it
 * and `client.ts` consumes it. One behaviour, one implementation.
 */
export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  jitter: 0.2,
  retryableStatuses: [500, 502, 503, 504],
};

/**
 * Calculate the delay before the next retry attempt using exponential
 * backoff with jitter.
 *
 * @param attempt - The current attempt number (0-indexed).
 * @param config - The retry configuration.
 * @returns The delay in milliseconds before the next retry.
 */
export function calculateDelay(attempt: number, config: RetryConfig): number {
  // Exponential backoff: baseDelay * 2^attempt
  const exponentialDelay = config.baseDelayMs * Math.pow(2, attempt);

  // Cap at maxDelayMs
  const cappedDelay = Math.min(exponentialDelay, config.maxDelayMs);

  // Apply jitter: delay * (1 - jitter + random * 2 * jitter)
  const jitterFactor = 1 - config.jitter + Math.random() * 2 * config.jitter;

  return Math.round(cappedDelay * jitterFactor);
}

/**
 * Merge a partial retry config with the defaults.
 *
 * @param overrides - Partial retry config to merge.
 * @returns A complete RetryConfig.
 */
export function mergeRetryConfig(
  overrides?: Partial<RetryConfig>
): RetryConfig {
  if (!overrides) return { ...DEFAULT_RETRY_CONFIG };
  return { ...DEFAULT_RETRY_CONFIG, ...overrides };
}

/**
 * Check if a given HTTP status code is retryable.
 *
 * @param status - The HTTP status code.
 * @param config - The retry configuration.
 * @returns True if the status is in the retryable list.
 */
export function isRetryableStatus(
  status: number,
  config: RetryConfig
): boolean {
  return config.retryableStatuses.includes(status);
}
