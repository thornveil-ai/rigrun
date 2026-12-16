// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { SSEClient } from "./sse-client.js";
import type {
  SSEClientOptions,
  SSEClientState,
  SSEClientEvents,
} from "./sse-client.js";

/**
 * A handle representing a single managed SSE stream.
 */
export interface StreamHandle {
  /** Unique identifier for this stream. */
  id: string;
  /** The underlying SSE client instance. */
  client: SSEClient;
  /** Current connection state. */
  state: SSEClientState;
  /** Timestamp (ms since epoch) when this handle was created. */
  createdAt: number;
}

const DEFAULT_MAX_CONCURRENT = 3;

/**
 * Manages multiple concurrent SSE streams, enforcing a concurrency
 * limit and providing lifecycle helpers to create, cancel, and
 * inspect active streams.
 */
export class StreamMultiplexer {
  private readonly streams: Map<string, StreamHandle> = new Map();
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number = DEFAULT_MAX_CONCURRENT) {
    this.maxConcurrent = maxConcurrent;
  }

  /**
   * Create and connect a new SSE stream. If a stream with the given
   * `id` already exists it will be cancelled first.
   *
   * @throws {Error} If the maximum number of concurrent streams has been reached.
   */
  createStream(
    id: string,
    options: SSEClientOptions,
    events: SSEClientEvents
  ): StreamHandle {
    // If the id already exists, tear it down before re-creating
    if (this.streams.has(id)) {
      this.cancelStream(id);
    }

    if (this.getActiveCount() >= this.maxConcurrent) {
      throw new Error(
        `Maximum concurrent streams reached (${this.maxConcurrent})`
      );
    }

    const handle: StreamHandle = {
      id,
      client: undefined as unknown as SSEClient, // assigned below
      state: "connecting",
      createdAt: Date.now(),
    };

    // Wrap user callbacks so we can keep the handle state in sync
    const wrappedEvents: SSEClientEvents = {
      onEvent: events.onEvent,
      onError: events.onError,
      onReconnect: events.onReconnect,
      onStateChange: (state: SSEClientState) => {
        handle.state = state;

        // Auto-clean completed/failed streams from the map
        if (state === "closed" || state === "failed") {
          this.streams.delete(id);
        }

        events.onStateChange?.(state);
      },
    };

    const client = new SSEClient(options, wrappedEvents);
    handle.client = client;

    this.streams.set(id, handle);

    // Fire-and-forget connect — errors propagate via onError callback
    void client.connect();

    return handle;
  }

  /**
   * Cancel a specific stream by id. No-op if the stream does not exist.
   */
  cancelStream(id: string): void {
    const handle = this.streams.get(id);
    if (handle) {
      handle.client.disconnect();
      this.streams.delete(id);
    }
  }

  /**
   * Cancel all active streams.
   */
  cancelAll(): void {
    for (const [id, handle] of this.streams) {
      handle.client.disconnect();
      this.streams.delete(id);
    }
  }

  /**
   * Return the number of currently tracked (non-closed) streams.
   */
  getActiveCount(): number {
    return this.streams.size;
  }

  /**
   * Retrieve a specific stream handle by id, or `undefined` if not found.
   */
  getStream(id: string): StreamHandle | undefined {
    return this.streams.get(id);
  }
}
