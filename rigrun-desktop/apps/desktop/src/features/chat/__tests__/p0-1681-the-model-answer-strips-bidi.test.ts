// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1681, DOORS 2 and 3 — the model's answer, and conversations
 * that were already stored.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM DOOR 1
 * -------------------------------------------
 * The row's warning is the reusable part: *"do not claim the class closed if
 * you closed one door — that is the mistake the February remediation record
 * made about this exact finding."* Paste is one door. Two more are open even
 * after it is shut:
 *
 *   DOOR 2  **a model's streamed answer.** A bidi override in a reply renders
 *           in the transcript exactly the way it does in a prompt, and it does
 *           not take a hostile model to put one there — a web-search snippet, a
 *           tool result or a quoted file the model echoes back carries it. It
 *           also lands in `contentRef`, which becomes the PERSISTED message, so
 *           it is in the next turn's prompt as well.
 *   DOOR 3  **conversations that are already on disk.** This product has a
 *           one-way chat migration behind it. Closing the two input doors does
 *           nothing for a transcript written before today, and filtering at the
 *           message bubble would hide the characters from the user while
 *           leaving them in the text the model is handed next turn.
 *
 * Door 2 is driven against the REAL `useStreamingChat` over a canned SSE body —
 * the payload is split across two content frames so a frame boundary cannot
 * smuggle a character through. Door 3 is driven against the real
 * `ingestMessage`, which is the read boundary every stored message crosses.
 *
 * Each block carries its own emoji case, because a filter that ate ZWJ would
 * pass every payload assertion here and still be wrong.
 *
 * SAFETY
 * ------
 * A live backend of the owner's may listen on :8787. `fetch` is replaced with a
 * recorder that serves a canned in-memory SSE body and records every URL; the
 * recorded list is asserted non-empty, so a run that bypassed the stub shows up
 * as a missing record rather than as a pass. No request leaves the process.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useStreamingChat } from '../useStreamingChat';
import { ingestMessage } from '@rigrun/chat-engine';
import type { Message } from '@rigrun/chat-engine';
import type { ChatMessage } from '../types';

/** U+202E RIGHT-TO-LEFT OVERRIDE. */
const RLO = '\u202E';
const PAYLOAD = `invoice${RLO}gnp.exe`;
const PAYLOAD_CLEAN = 'invoicegnp.exe';
const EMOJI = '\u{1F468}\u200D\u{1F4BB}';

let recorded: string[] = [];

/** Serve a canned SSE body whose content frames carry `text`, split in two. */
function installSSEFetch(text: string, splitAt = 4) {
  recorded = [];
  const frames = [
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { content: text.slice(0, splitAt) }, finish_reason: null }] },
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: { content: text.slice(splitAt) }, finish_reason: null }] },
    { id: 'r1', model: 'gemma4:e4b', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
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

const USER_TURN = [{ role: 'user' as const, content: 'hello', id: 'm1', timestamp: 0 }];

/** Run one stream; report the finished message and every onToken chunk. */
async function stream(text: string, splitAt?: number): Promise<{ final: string; tokens: string[] }> {
  installSSEFetch(text, splitAt);
  const tokens: string[] = [];
  let completed: ChatMessage | null = null;
  const { result } = renderHook(() =>
    useStreamingChat({
      apiUrl: '',
      onToken: (t: string) => tokens.push(t),
      onComplete: (m: ChatMessage) => {
        completed = m;
      },
    }),
  );
  await act(async () => {
    await result.current.sendMessage(USER_TURN, 'gemma4:e4b');
  });
  await waitFor(() => expect(completed).not.toBeNull());
  expect(recorded.length, 'no request reached the fetch recorder').toBeGreaterThan(0);
  return { final: (completed! as ChatMessage).content, tokens };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('P0-1681 door 2 — what the model sends back', () => {
  it('a bidi override in the answer never reaches the finished message', async () => {
    // `completed.content` is what useSendMessage persists, so this is the byte
    // that would be in the next turn's prompt as well as on the screen.
    const { final } = await stream(PAYLOAD);
    expect(final).not.toContain(RLO);
    expect(final).toBe(PAYLOAD_CLEAN);
  });

  it('nor the tokens the transcript is painted from while it streams', async () => {
    // `onToken` feeds useSendMessage's rAF buffer, which writes the bubble the
    // user is watching. Sanitising only the finalised message would show the
    // spoofed text for the whole duration of the stream and then silently
    // change it under them.
    const { tokens } = await stream(PAYLOAD);
    expect(tokens.join('')).toBe(PAYLOAD_CLEAN);
    for (const t of tokens) expect(t).not.toContain(RLO);
  });

  it('a payload split ACROSS two SSE frames is still caught', async () => {
    // Every character this filter removes is a single UTF-16 code unit, so a
    // frame boundary cannot split one — but the claim is worth holding down,
    // because it is the assumption that makes per-delta filtering exact rather
    // than approximately right.
    const { final } = await stream(PAYLOAD, 'invoice'.length);
    expect(final).toBe(PAYLOAD_CLEAN);
    const { final: other } = await stream(PAYLOAD, 'invoice'.length + 1);
    expect(other).toBe(PAYLOAD_CLEAN);
  });

  it('an emoji the model streams is still one emoji', async () => {
    const { final } = await stream(`done ${EMOJI}`);
    expect(final).toBe(`done ${EMOJI}`);
  });

  it('an ordinary answer is unchanged', async () => {
    const { final } = await stream('forty two');
    expect(final).toBe('forty two');
  });
});

function storedMessage(text: string): Message {
  return {
    id: 'm-old',
    conversation_id: 'conv-old',
    parent_id: null,
    active_child_id: null,
    role: 'user',
    content: { type: 'text', text },
    model: null,
    tier: null,
    tokens_input: null,
    tokens_output: null,
    cost: null,
    created_at: new Date(0).toISOString(),
    edited_at: null,
    status: 'complete',
    metadata: null,
  } as unknown as Message;
}

describe('P0-1681 door 3 — conversations that were dirty before the fix', () => {
  it('a stored message carrying an override is cleaned when it is read', () => {
    const out = ingestMessage(storedMessage(PAYLOAD));
    expect((out.content as { text: string }).text).toBe(PAYLOAD_CLEAN);
  });

  it('a clean message is still returned BY REFERENCE', () => {
    // `ingestMessage`'s own documented contract, and the reason the filter
    // returns its input unchanged rather than always reallocating: a fresh
    // object per message on every page of history re-renders the transcript.
    const msg = storedMessage('nothing to strip');
    expect(ingestMessage(msg)).toBe(msg);
  });

  it('a stored emoji is not rewritten, so the message keeps its identity', () => {
    const msg = storedMessage(`shipped ${EMOJI}`);
    expect(ingestMessage(msg)).toBe(msg);
  });

  it('a malformed envelope is still an error bubble, not silently cleaned', () => {
    // P3-26's behaviour must survive this change: the envelope check runs
    // FIRST and its repair path is untouched by the filter.
    const broken = { ...storedMessage('x'), id: '' } as Message;
    const out = ingestMessage(broken);
    expect((out.content as { type: string }).type).toBe('error');
    expect(out.status).toBe('failed');
  });

  it('a non-text content type is passed through untouched', () => {
    // The filter must not reach into tool_use / image / error payloads, whose
    // fields are not prose and whose identity other code compares.
    const img = { ...storedMessage('x'), content: { type: 'image', url: 'app://a.png' } } as unknown as Message;
    expect(ingestMessage(img)).toBe(img);
  });
});
