// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-280 — the streaming hook does not invent a token count.
//
// Measured in the packaged app: the message footer reported exactly
// "1,824 tokens" for three different prompts. A constant wearing a
// measurement's label.
//
// The hook's CONTENT_STOP handler read:
//
//     data.usage?.completion_tokens ?? tokenCountRef.current
//
// and `tokenCountRef` counted content_delta EVENTS. So whenever the upstream
// reported no usage, a count of SSE frames was handed to the footer under the
// word "tokens". The Go side refuses to fabricate at exactly this seam --
// `streamUsage` returns nil rather than a zeroed block, with the comment
// "absent means unknown" -- and this line filled the hole it deliberately left.
//
// The other half: `prompt_tokens` has been in that usage block since it was
// written and nothing on this side ever read it, so the footer's number, which
// is defined as tokens_input + tokens_output, was only ever the completion
// half even when it was a real measurement.
//
// SAFETY
// ------
// A live backend of the developer's may listen on :8787. `fetch` is replaced
// with a recorder that serves a canned in-memory SSE body and records every
// URL it was asked for; the recorded list is asserted, so a request that
// bypassed the stub would show up as a missing record rather than as a pass.
// No request leaves the process.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useStreamingChat } from '../useStreamingChat';
import type { ChatMessage } from '../types';

let recorded: string[] = [];

/** Serve a canned SSE body: three content frames, then one final chunk. */
function installSSEFetch(finalChunk: Record<string, unknown>) {
  recorded = [];
  const frames = [
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { content: 'four' }, finish_reason: null }] },
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { content: 'ty ' }, finish_reason: null }] },
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { content: 'two' }, finish_reason: null }] },
    finalChunk,
  ];
  const body =
    frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      recorded.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      return new Response(new TextEncoder().encode(body), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }),
  );
}

const MESSAGES = [{ role: 'user' as const, content: 'what is six times seven', id: 'm1', timestamp: 0 }];

const FINAL = (usage?: Record<string, number>) => ({
  id: 'r1',
  model: 'gemma4:e4b',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  ...(usage ? { usage } : {}),
});

async function runStream(finalChunk: Record<string, unknown>): Promise<ChatMessage> {
  installSSEFetch(finalChunk);
  let completed: ChatMessage | null = null;
  const { result } = renderHook(() =>
    useStreamingChat({
      apiUrl: '',
      onComplete: (m: ChatMessage) => {
        completed = m;
      },
    }),
  );
  await act(async () => {
    await result.current.sendMessage(MESSAGES, 'gemma4:e4b');
  });
  await waitFor(() => expect(completed).not.toBeNull());
  expect(recorded.length, 'no request reached the fetch recorder').toBeGreaterThan(0);
  return completed!;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('P3-280 — an absent usage block stays absent', () => {
  it('reports NO token count when the upstream reported no usage', async () => {
    // Four content frames arrived. Under the old line this completed with
    // tokenCount 3 or 4 -- a frame count rendered as "3 tokens".
    const msg = await runStream(FINAL());

    expect(msg.tokenCount, 'a token count was invented from the frame count').toBeUndefined();
    expect(msg.promptTokenCount).toBeUndefined();
    // Throughput is derived from the count, so it must be absent too rather
    // than computed from a number nobody measured.
    expect(msg.tokensPerSec).toBeUndefined();
  });

  it('reports BOTH halves the server measured', async () => {
    const msg = await runStream(FINAL({ prompt_tokens: 1811, completion_tokens: 13, total_tokens: 1824 }));

    expect(msg.tokenCount).toBe(13);
    // prompt_tokens was on the wire from the beginning and nothing read it.
    expect(msg.promptTokenCount).toBe(1811);
  });

  it('does not round an unknown count down to zero', async () => {
    // Zero and unknown are different claims. A footer guarded on `> 0` renders
    // nothing for either, but the persisted record is the difference between
    // "this turn produced no tokens" and "nobody measured this turn", and the
    // second is the true one.
    const msg = await runStream(FINAL());
    expect(msg.tokenCount).not.toBe(0);
    expect('tokenCount' in msg).toBe(false);
  });
});
