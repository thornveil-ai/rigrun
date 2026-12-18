// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// [[P3-1893]] -- `RigrunClient` was deleted here by owner decision,
// 2026-09-21. It was a complete HTTP client with auth, retry, dedupe,
// SSE and offline detection that NOTHING ever instantiated: the only
// occurrence of `new RigrunClient` in the tree was a doc comment. Every
// product consumer imports `SSEClient`, `StreamMultiplexer` or a type;
// `apps/desktop/src/lib/api.ts` is the real client. Its three audit
// findings (NET-F06, NET-F07, and the hardened `RequestDeduplicator`)
// were findings about code nothing reached. The retry, dedupe, offline
// and interceptor modules it composed are still exported below and are
// separately reached -- `DEFAULT_RETRY_CONFIG` and `isRetryableStatus`
// by `lib/api.ts`, `RequestDeduplicator` by its own tests.

export {
  InterceptorManager,
  createAuthInterceptor,
  createErrorInterceptor,
} from "./interceptors.js";
export type { RequestInterceptor, ResponseInterceptor } from "./interceptors.js";

export {
  DEFAULT_RETRY_CONFIG,
  calculateDelay,
  mergeRetryConfig,
  isRetryableStatus,
} from "./retry.js";

export { RequestDeduplicator } from "./dedup.js";

export { OnlineDetector } from "./offline.js";
export type { StatusChangeCallback } from "./offline.js";

export { parseSSEStream } from "./sse.js";

export * from "./sse-constants.js";

export {
  SSEClient,
  SSEHttpError,
  isRetriableSSEFailure,
  SSE_PROBLEM_CORE_MEMBERS,
} from "./sse-client.js";
export type {
  SSEClientOptions,
  SSEClientState,
  SSEClientEvents,
  SSEProblem,
} from "./sse-client.js";

export { StreamMultiplexer } from "./stream-multiplexer.js";
export type { StreamHandle } from "./stream-multiplexer.js";

export type { SSEEvent, RetryConfig } from "./types.js";
