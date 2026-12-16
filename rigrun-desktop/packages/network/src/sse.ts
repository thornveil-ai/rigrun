// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SSEEvent } from "./types.js";

/**
 * Parse a ReadableStream of SSE (Server-Sent Events) data, yielding
 * SSEEvent objects as they are received.
 *
 * Follows the SSE specification:
 * - Lines starting with ":" are comments (ignored)
 * - "event:" sets the event type
 * - "data:" appends to event data (multiple data lines are joined with \n)
 * - "id:" sets the last event ID
 * - "retry:" sets the reconnection time
 * - Empty lines dispatch the current event
 *
 * @param stream - A ReadableStream<Uint8Array> (e.g., from response.body).
 * @yields SSEEvent objects as they are parsed from the stream.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  onActivity?: () => void
): AsyncGenerator<SSEEvent, void, undefined> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  // Current event being built
  let eventType = "message";
  let dataLines: string[] = [];
  let eventId: string | undefined;
  let retryMs: number | undefined;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        // Flush any remaining event
        if (dataLines.length > 0) {
          yield buildEvent(eventType, dataLines, eventId, retryMs);
        }
        break;
      }

      // Liveness signal. Bytes arrived, so the connection is alive — even if
      // they parse to nothing a consumer cares about.
      //
      // This exists because the ONLY thing the server sends during a long
      // quiet phase is `: heartbeat\n\n`, an SSE comment, and comments are
      // skipped below without yielding. The client's heartbeat watchdog resets
      // per yielded EVENT, so the server's entire keepalive mechanism was
      // structurally invisible to it: 15s pings could not stop a 45s timeout.
      //
      // Any gap without a content event — a reasoning model thinking, a cold
      // model loading, a long prompt-processing pass — therefore killed the
      // stream, surfaced raw "SSE heartbeat timeout" text to the user, and
      // triggered a reconnect that re-POSTs and re-runs the whole generation.
      onActivity?.();

      buffer += decoder.decode(value, { stream: true });

      // Process complete lines
      const lines = buffer.split("\n");
      // Keep the last potentially incomplete line in the buffer
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, ""); // Handle \r\n

        if (line === "") {
          // Empty line = dispatch event
          if (dataLines.length > 0) {
            yield buildEvent(eventType, dataLines, eventId, retryMs);
          }
          // Reset for next event
          eventType = "message";
          dataLines = [];
          eventId = undefined;
          retryMs = undefined;
          continue;
        }

        if (line.startsWith(":")) {
          // Comment line, ignore
          continue;
        }

        const colonIndex = line.indexOf(":");
        let field: string;
        let value: string;

        if (colonIndex === -1) {
          // Field with no value
          field = line;
          value = "";
        } else {
          field = line.slice(0, colonIndex);
          // Skip optional space after colon
          value = line[colonIndex + 1] === " "
            ? line.slice(colonIndex + 2)
            : line.slice(colonIndex + 1);
        }

        switch (field) {
          case "event":
            eventType = value;
            break;
          case "data":
            dataLines.push(value);
            break;
          case "id":
            // ID must not contain null
            if (!value.includes("\0")) {
              eventId = value;
            }
            break;
          case "retry": {
            const parsed = parseInt(value, 10);
            if (!Number.isNaN(parsed) && parsed >= 0) {
              retryMs = parsed;
            }
            break;
          }
          default:
            // Unknown fields are ignored per spec
            break;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Build an SSEEvent from accumulated fields.
 */
function buildEvent(
  eventType: string,
  dataLines: string[],
  eventId: string | undefined,
  retryMs: number | undefined
): SSEEvent {
  return {
    event: eventType,
    data: dataLines.join("\n"),
    ...(eventId !== undefined && { id: eventId }),
    ...(retryMs !== undefined && { retry: retryMs }),
  };
}
