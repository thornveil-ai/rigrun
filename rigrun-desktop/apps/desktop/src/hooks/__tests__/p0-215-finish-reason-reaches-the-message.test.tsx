// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-215 (the persistence half) and P0-217 (the cost half).
 *
 * P0-215. `useStreamingChat` writes `finishReason` onto the ChatMessage it
 * hands to `onComplete` at :716 and :1311. `onComplete` destructures the model,
 * both token counts, the latency telemetry and the routing reason off that same
 * object — and stepped straight over the one field that says whether the text
 * is finished. So the signal existed, was correct, and died one hop from the
 * screen. It has to reach the message that STANDS IN THE STORE and the body
 * that is POSTED, because a conversation reopened tomorrow must still know
 * which of its answers are fragments.
 *
 * P0-217. The same handler computed the turn's cost as
 * `calculateCost(model, 0, tokensOutput)` — a literal zero in the parameter
 * named inputTokens, one line under `tokensInput`, which P3-280 had just
 * finished wiring up. Every priced model bills both directions.
 *
 * No network: `@/lib/api` is mocked wholesale, so `apiFetch` never reaches a
 * socket and nothing here can touch a live backend.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

type Msg = Record<string, unknown> & { id: string };

const { apiFetch, streamOptions, storeState, messageBook } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  streamOptions: { current: null as Record<string, (...a: never[]) => void> | null },
  storeState: { current: {} as Record<string, unknown> },
  messageBook: { current: [] as Msg[] },
}));

// P0-218: spread the real module and replace only what opens a socket.
// Hand-listing the exports silently loses any export added later, which
// surfaces as an unhandled rejection under a green summary.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getApiBaseLive: () => 'http://127.0.0.1:8787/api/v1',
    getToken: vi.fn().mockReturnValue('test-token'),
  };
});

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    vi.fn((sel?: (s: Record<string, unknown>) => unknown) =>
      sel ? sel(storeState.current) : storeState.current,
    ),
    {
      getState: () => storeState.current,
      setState: vi.fn((updater: (s: Record<string, unknown>) => Record<string, unknown>) => {
        const next = typeof updater === 'function' ? updater(storeState.current) : updater;
        if (next && Array.isArray((next as { messages?: Msg[] }).messages)) {
          messageBook.current = (next as { messages: Msg[] }).messages;
          storeState.current.messages = messageBook.current;
        }
      }),
    },
  ),
  updateMessagesForConv: vi.fn((_conv: string, updater: (m: Msg[]) => Msg[]) => {
    messageBook.current = updater(messageBook.current);
  }),
  getMessagesForConv: vi.fn(() => messageBook.current),
}));

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn((opts: Record<string, (...a: never[]) => void>) => {
    streamOptions.current = opts;
    return {
      streamingState: 'idle' as const,
      streamingContent: '',
      streamingModel: null,
      isSpeculative: false,
      reconnectAttempt: 0,
      reconnectMax: 3,
      sendMessage: vi.fn(),
      cancelStream: vi.fn(),
      cancelAll: vi.fn(),
    };
  }),
}));

function mockZustandStore(state: Record<string, unknown>) {
  return Object.assign(vi.fn(() => state), { getState: vi.fn(() => state), setState: vi.fn() });
}
vi.mock('@/stores/researchStore', () => ({
  useResearchStore: mockZustandStore({ phase: 'idle', setError: vi.fn(), reset: vi.fn() }),
}));
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: mockZustandStore({ open: vi.fn(), close: vi.fn() }),
}));
vi.mock('@/stores/codegenStore', () => ({ useCodegenStore: mockZustandStore({}) }));
// P0-225: the REAL toolsStore, not a two-field invention of it.
//
// The double this replaces was `{ isAgenticActive, completeAgentic }`, and
// useSendMessage.ts calls `store.addToolCall()`, `store.completeToolCall()` and
// `store.requestApproval()` on the same object (useSendMessage.ts onToolEvent).
// All three were `undefined`, inside a fire-and-forget SSE handler where the
// TypeError lands in a promise nobody awaits — P0-218's shape, on the path
// P3-370 was found on. Seeding the real store cannot drift from it, and a seed
// naming a field the store does not have is a typecheck error.
// See stores/__tests__/support/seed-store.ts.
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';

beforeEach(() => {
  seedStore(useToolsStore, { isAgenticActive: false });
});
vi.mock('@/stores/artifactStore', () => ({ useArtifactStore: mockZustandStore({}) }));
vi.mock('@/stores/imagegenStore', () => ({ useImagegenStore: mockZustandStore({}) }));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: mockZustandStore({ activeProjectId: null, getProjectContext: vi.fn() }),
}));
vi.mock('@/stores/skillsStore', () => ({ useSkillsStore: mockZustandStore({ skills: [] }) }));
vi.mock('@rigrun/chat-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@rigrun/chat-engine')>();
  return { ...actual, getActivePath: vi.fn().mockReturnValue([]) };
});

import { useSendMessage } from '../useSendMessage';
import { describeIncompleteAnswer } from '@/features/chat/incomplete-answer';

type Complete = {
  content: string;
  model?: string;
  tokenCount?: number;
  promptTokenCount?: number;
  finishReason?: string;
};

/** The body of the POST that persists the assistant turn. */
function persistBody(): Record<string, unknown> | null {
  for (let i = apiFetch.mock.calls.length - 1; i >= 0; i--) {
    const [path, init] = apiFetch.mock.calls[i] as [string, { method?: string; body?: string }];
    if (path === '/conversations/conv-1/messages' && init?.method === 'POST') {
      return JSON.parse(String(init.body));
    }
  }
  return null;
}

/** The assistant message as it stands in the store after the turn. */
function assistantInStore(): Msg | undefined {
  return messageBook.current.find((m) => m.role === 'assistant');
}

async function runTurn(complete: Complete) {
  const { result } = renderHook(() => useSendMessage());
  await act(async () => {
    await result.current.sendMessage('what is the answer');
  });
  await act(async () => {
    streamOptions.current?.onComplete?.(complete as never);
    await Promise.resolve();
  });
}

describe('P0-215 — the finish reason reaches the message and survives the reload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messageBook.current = [];
    apiFetch.mockResolvedValue({ id: 'msg-persisted' });
    storeState.current = {
      activeConversationId: 'conv-1',
      activeConversation: {
        id: 'conv-1',
        model: 'auto',
        root_id: 'root-1',
        classification: 'unclassified',
      },
      conversations: [{ id: 'conv-1', title: 'Chat', model: 'auto' }],
      messages: [],
      addMessage: vi.fn().mockResolvedValue({ id: 'msg-user-1' }),
      updateConversation: vi.fn(),
    };
  });

  it('carries "length" onto the stored message AND into the persisted body', async () => {
    await runTurn({
      content: 'The pier is sixteen metres and then',
      model: 'gemma4:e4b',
      promptTokenCount: 650,
      tokenCount: 1824,
      finishReason: 'length',
    });

    const stored = assistantInStore();
    expect(stored, 'no assistant message in the store').toBeDefined();
    const meta = stored!.metadata as Record<string, unknown>;
    expect(meta?.finishReason).toBe('length');

    // And it is what the renderer reads: a stored message that the bubble's
    // own predicate calls unfinished, with a continue on offer.
    const storedText = (stored!.content as { text?: string })?.text ?? '';
    expect(describeIncompleteAnswer(meta?.finishReason, storedText)).toEqual({
      reason: 'length',
      offer: 'continue',
    });

    // Survives the reload, or the warning is right only until you refresh.
    const body = persistBody();
    expect(body, 'the assistant turn was never persisted').not.toBeNull();
    expect((body!.metadata as Record<string, unknown>)?.finishReason).toBe('length');
  });

  it('carries "content_filter" too — every incomplete reason, not just the common one', async () => {
    await runTurn({ content: 'a fragment', model: 'gemma4:e4b', finishReason: 'content_filter' });
    const meta = assistantInStore()!.metadata as Record<string, unknown>;
    expect(meta?.finishReason).toBe('content_filter');
  });

  it('stores NOTHING for a finished answer', async () => {
    // "stop" is the default state and needs no record. Storing it would put a
    // field on every message whose only value is the one that means nothing.
    await runTurn({ content: 'a whole answer', model: 'gemma4:e4b', finishReason: 'stop' });
    const meta = (assistantInStore()!.metadata ?? {}) as Record<string, unknown>;
    expect(meta.finishReason).toBeUndefined();
    expect(((persistBody()!.metadata ?? {}) as Record<string, unknown>).finishReason).toBeUndefined();
  });

  it('does not carry the previous turn reason into a turn that finished', async () => {
    await runTurn({ content: 'first', model: 'gemma4:e4b', finishReason: 'truncated' });
    expect((assistantInStore()!.metadata as Record<string, unknown>).finishReason).toBe('truncated');

    apiFetch.mockClear();
    messageBook.current = [];
    await runTurn({ content: 'second', model: 'gemma4:e4b', finishReason: 'stop' });
    const meta = (assistantInStore()!.metadata ?? {}) as Record<string, unknown>;
    expect(meta.finishReason).toBeUndefined();
  });
});

describe('P0-217 — the cost display bills both directions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messageBook.current = [];
    apiFetch.mockResolvedValue({ id: 'msg-persisted' });
    storeState.current = {
      activeConversationId: 'conv-1',
      activeConversation: {
        id: 'conv-1',
        model: 'auto',
        root_id: 'root-1',
        classification: 'unclassified',
      },
      conversations: [{ id: 'conv-1', title: 'Chat', model: 'auto' }],
      messages: [],
      addMessage: vi.fn().mockResolvedValue({ id: 'msg-user-1' }),
      updateConversation: vi.fn(),
    };
  });

  // P3-1892 / P3-3220 MOVED THE BILLER, SO THESE CASES MOVED WITH IT.
  //
  // P0-217's defect was `calculateCost(model, 0, tokensOutput)` — a literal
  // zero in the parameter named `inputTokens`, which made every displayed
  // cost short by the whole prompt half. The arithmetic now happens in
  // `go-server/internal/chat`, because the client's eight-model table priced
  // every `provider/model` id the product actually sends at ZERO and the
  // footer rendered a paid cloud turn as free (owner decision, 2026-09-21).
  //
  // The SAME defect is still reachable from here and is what these cases
  // guard: if the client persists a prompt count of 0, or omits it, the
  // server bills the completion half alone and the user sees exactly the
  // number P0-217 was filed about. So the property under test is that both
  // measured halves REACH the biller, and that the figure the biller returns
  // is the one the message carries.

  it('sends the measured prompt to the biller, not a literal zero', async () => {
    // 3,200 prompt + 1,936 completion — the shape of a P0-210-rescued turn,
    // where `promptTokensSeen` is the SUM of both prefills because the
    // provider charged for both.
    apiFetch.mockResolvedValue({ id: 'msg-persisted', cost: 3.864 });
    await runTurn({
      content: '42.',
      model: 'claude-3-5-sonnet',
      promptTokenCount: 3200,
      tokenCount: 1936,
      finishReason: 'stop',
    });

    const body = persistBody()!;
    expect(
      body.tokens_input,
      'the prompt half never reaches the server, so it cannot be billed',
    ).toBe(3200);
    expect(body.tokens_output).toBe(1936);
    // And the client states no cost of its own: there is one table and it is
    // not on this side.
    expect(body.cost).toBeUndefined();

    // The server's figure is what the message ends up carrying.
    expect(assistantInStore()!.cost).toBeCloseTo(3.864, 10);
  });

  it('shows no cost at all when the biller reports none', async () => {
    // A model the server cannot price answers with the field ABSENT rather
    // than with 0, because "we do not know" and "this was free" are
    // different facts. The message must render the first as nothing.
    apiFetch.mockResolvedValue({ id: 'msg-persisted' });
    await runTurn({ content: '42.', model: 'claude-3-5-sonnet', tokenCount: 1936 });
    expect(typeof assistantInStore()!.cost).not.toBe('number');
    expect(persistBody()!.cost).toBeUndefined();
  });
});
