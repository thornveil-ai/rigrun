// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Request-payload parity between the streaming and non-streaming send paths.
 *
 * useStreamingChat builds the chat-completions body twice: once for the
 * streaming path and once for the non-streaming path. They drifted. The
 * non-streaming body was missing conversation_id and thinking_depth, so a
 * request that took that path silently lost artifact persistence (the artifact
 * pipeline keys entirely off conversation_id and stores nothing without one)
 * and answered at the default reasoning depth regardless of the user's setting.
 *
 * Nothing about the two bodies being separate object literals prevents them
 * drifting again, and a drift produces no error — just quietly missing
 * behaviour. This test reads the source and asserts both literals carry the
 * fields that decide server-side behaviour.
 *
 * Source-text assertions are ordinarily a poor substitute for behavioural ones.
 * Here the alternative is standing up the whole hook with a mocked fetch to
 * inspect one JSON body, and the failure mode being guarded is literally "a
 * line is missing from one of two adjacent literals" — which is exactly what
 * reading the source detects.
 */

const SOURCE = readFileSync(
  join(__dirname, '..', 'useStreamingChat.ts'),
  'utf8',
);

/**
 * Extract the two JSON.stringify({ ... }) request bodies by brace matching.
 *
 * Scanning for a closing "})," does not work: several lines inside the literal
 * end with ": {})," from an optional-spread, so a naive scan stops at the first
 * one and reports later fields as missing. Counting braces from the opening one
 * is the only way to find the real end.
 */
function bodyContaining(marker: string): string {
  const markerIdx = SOURCE.indexOf(marker);
  expect(markerIdx, `could not find a request body containing "${marker}"`).toBeGreaterThan(-1);

  const open = SOURCE.lastIndexOf('JSON.stringify({', markerIdx);
  expect(open, `no JSON.stringify({ before "${marker}"`).toBeGreaterThan(-1);

  let depth = 0;
  const start = SOURCE.indexOf('{', open);
  for (let i = start; i < SOURCE.length; i++) {
    const ch = SOURCE[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return SOURCE.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces scanning the body containing "${marker}"`);
}

function requestBodies(): [string, string] {
  // The trailing comma matters: a comment above the non-streaming path reads
  // "POST to the same endpoint without stream: true." and matches otherwise,
  // anchoring the search on prose instead of on code.
  return [bodyContaining('stream: false,'), bodyContaining('stream: true,')];
}

describe('chat-completions request payload parity', () => {
  const FIELDS_THAT_CHANGE_SERVER_BEHAVIOUR = [
    // Without this the server never attaches the turn to a conversation, so
    // artifacts are parsed, streamed, and then dropped.
    'conversation_id',
    // The user's reasoning-effort setting.
    'thinking_depth',
    // Agentic tool-loop budget.
    'max_iterations',
    // Attachments.
    'file_ids',
    'web_search',
    'research_mode',
    // P3-171: how much research to do. Losing it on one path means a request
    // that says "quick" silently runs the full three-wave deep budget.
    'research_depth',
    'tools_enabled',
    'skill_ids',
    // PARITY 8.10: the Response Length cap. The server has always accepted,
    // range-checked and applied it; losing it on one path means a stream that
    // falls back to the non-streaming sender silently ignores the user's cap.
    'max_tokens',
  ];

  it('sends the same behaviour-changing fields on both paths', () => {
    const [nonStreaming, streaming] = requestBodies();

    for (const field of FIELDS_THAT_CHANGE_SERVER_BEHAVIOUR) {
      expect(
        nonStreaming.includes(field),
        `the NON-STREAMING request body omits "${field}"; the streaming path sends it, ` +
          `so this path silently loses that behaviour`,
      ).toBe(true);

      expect(
        streaming.includes(field),
        `the STREAMING request body omits "${field}"`,
      ).toBe(true);
    }
  });

  it('both paths thread conversation_id, which artifact persistence depends on', () => {
    const [nonStreaming, streaming] = requestBodies();
    expect(nonStreaming).toContain('metadata?.conversationId');
    expect(streaming).toContain('metadata?.conversationId');
  });
});
