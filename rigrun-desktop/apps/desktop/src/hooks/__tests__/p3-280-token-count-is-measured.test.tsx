// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-280 — the token counter must be a measurement or nothing.
 *
 * Measured in the packaged app: the per-message footer reported exactly
 * "1,824 tokens" for three different prompts. A constant wearing a
 * measurement's label, the same shape as the fabricated "4 GB VRAM".
 *
 * There were two ways a number that is not a token count reached that label,
 * and they compound:
 *
 *  1. useStreamingChat filled the count from `?? tokenCountRef.current`
 *     whenever the server sent no usage block. That ref counted content_delta
 *     EVENTS. The Go side goes out of its way NOT to fabricate here --
 *     streamUsage returns nil rather than zeros, with the comment "absent means
 *     unknown" -- and the client filled the hole it deliberately left.
 *  2. useSendMessage then did `chatMsg.tokenCount ?? 0`, which turns an unknown
 *     into a zero one line before it reaches a footer that renders anything
 *     above zero.
 *
 * And the half that WAS honest was never read: `prompt_tokens` has been in the
 * final chunk's usage block the whole time, the chat store has a tokens_input
 * column, the footer's number is defined as input + output -- and nothing on
 * this side ever set it. So even a correct number was only ever half of what
 * its label claimed.
 *
 * These assert the body that actually leaves the machine and the message that
 * actually stands in the store, because a fully-built feature whose halves were
 * never joined is this repository's dominant defect.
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
  // A real little message list, so updateMessagesForConv actually applies the
  // updater and getMessagesForConv reads the result back. A no-op mock would
  // have hidden the metadata path entirely, and the metadata path is the half
  // of this row that carries the routing reason.
  messageBook: { current: [] as Msg[] },
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    // P0-218: spread the real module so an export added to lib/api.ts cannot
    // silently vanish from this double. P3-372 is the cost of that: an export
    // nobody names is now the LIVE one, so both fetch-calling functions are
    // overridden below -- apiFetchRaw explicitly, even though nothing here
    // calls it today.
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getApiBaseLive: () => 'http://127.0.0.1:8787/api/v1',
    apiFetch,
    getToken: vi.fn().mockReturnValue('test-token'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    vi.fn((sel?: (s: Record<string, unknown>) => unknown) =>
      sel ? sel(storeState.current) : storeState.current,
    ),
    {
      getState: () => storeState.current,
      // The assistant PLACEHOLDER is inserted through setState, not through
      // updateMessagesForConv, so a vi.fn() here would leave the message the
      // rest of the turn writes to missing entirely.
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

type Complete = {
  content: string;
  model?: string;
  tokenCount?: number;
  promptTokenCount?: number;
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

describe('P3-280 — the token counter is a measurement or it is absent', () => {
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

  it('records BOTH halves the server measured, so "total tokens" is a total', async () => {
    await runTurn({
      content: '42.',
      model: 'gemma4:e4b',
      promptTokenCount: 1811,
      tokenCount: 13,
    });

    const stored = assistantInStore();
    expect(stored, 'no assistant message in the store').toBeDefined();
    expect(stored!.tokens_input).toBe(1811);
    expect(stored!.tokens_output).toBe(13);

    // The footer computes (tokens_input ?? 0) + (tokens_output ?? 0), so this
    // is the number a user reads.
    expect((stored!.tokens_input as number) + (stored!.tokens_output as number)).toBe(1824);

    // And it survives the reload, or the counter is right only until you
    // refresh.
    const body = persistBody();
    expect(body, 'the assistant turn was never persisted').not.toBeNull();
    expect(body!.tokens_input).toBe(1811);
    expect(body!.tokens_output).toBe(13);
  });

  it('renders NOTHING when the server reported no usage', async () => {
    // The upstream sent no usage block. That is unknown, not zero. The footer
    // guards on `> 0`, so absence renders no badge -- which is the honest
    // answer and the one this row asks for.
    await runTurn({ content: 'an answer with no usage block', model: 'gemma4:e4b' });

    const stored = assistantInStore();
    expect(stored, 'no assistant message in the store').toBeDefined();
    // The placeholder row carries these columns as null from the moment it is
    // created, so the claim is about the VALUE, not the key: nothing wrote a
    // number over the null.
    expect(typeof stored!.tokens_output).not.toBe('number');
    expect(typeof stored!.tokens_input).not.toBe('number');

    // And this is literally what the footer computes, so it is what the user
    // reads: null, which renders no badge at all.
    const shown =
      ((stored!.tokens_input as number | null) ?? 0) +
        ((stored!.tokens_output as number | null) ?? 0) || null;
    expect(shown).toBeNull();

    const body = persistBody();
    expect(body, 'the assistant turn was never persisted').not.toBeNull();
    expect(body!.tokens_output).toBeUndefined();
    expect(body!.tokens_input).toBeUndefined();
  });

  it('does not invent a cost for a turn whose token count is unknown', async () => {
    await runTurn({ content: 'no usage', model: 'gemma4:e4b' });
    expect(typeof assistantInStore()!.cost).not.toBe('number');
    expect(persistBody()!.cost).toBeUndefined();
  });

  it('does not carry the previous turn count into a turn with no usage', async () => {
    await runTurn({ content: 'first', model: 'gemma4:e4b', tokenCount: 393, promptTokenCount: 12 });
    expect(persistBody()!.tokens_output).toBe(393);

    apiFetch.mockClear();
    messageBook.current = [];
    await runTurn({ content: 'second', model: 'gemma4:e4b' });
    expect(persistBody()!.tokens_output).toBeUndefined();
    expect(typeof assistantInStore()!.tokens_output).not.toBe('number');
  });
});
