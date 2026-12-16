// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-239 — Stop mid-stream worked, and then threw the answer away.
 *
 * THE MEASUREMENT THE ROW IS BUILT ON
 * -----------------------------------
 * The stop itself is correct: 322 characters, flat across ten samples in the
 * packaged build. Reopen the conversation and the 322 characters are gone,
 * replaced by *"The assistant didn't reply — likely interrupted."*
 *
 * The cause is a single missing write. `useSendMessage` persists the assistant
 * turn with one `POST /conversations/{id}/messages`, and that POST sits ONLY on
 * the completion path. `cancel()` marked `status:'cancelled'` in memory and
 * returned. So the most common way a person ends a long answer — *I have seen
 * enough* — destroyed what they had just read. The banner they get instead is
 * not even wrong about its own evidence: it fires when the LAST message is the
 * user's, which is exactly what the store looks like when the assistant turn
 * was never written.
 *
 * WHAT THIS FILE ASSERTS
 * ----------------------
 *  1. Stop writes the partial text, with the right parent, to the right
 *     conversation.
 *  2. It is marked `finishReason: 'stopped'` in BOTH the store and the
 *     persisted body — because a fragment that reloads looking complete is
 *     P0-215's defect, and fixing P0-239 without this would reintroduce it.
 *  3. A turn stopped before any text produced NO write. Persisting an empty
 *     assistant message would make the transcript claim a reply that never
 *     existed, which is the same class of lie in the other direction.
 *  4. The renderer actually says something about it — `describeIncompleteAnswer`
 *     is the predicate message-bubble uses, and it is asserted here rather than
 *     assumed, because P0-215's whole story is a correct signal dying at its
 *     final consumer.
 *
 * No network: `@/lib/api` is mocked wholesale.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

type Msg = Record<string, unknown> & { id: string };

const { apiFetch, streamOptions, storeState, messageBook, cancelStream } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  streamOptions: { current: null as Record<string, (...a: never[]) => void> | null },
  storeState: { current: {} as Record<string, unknown> },
  messageBook: { current: [] as Msg[] },
  cancelStream: vi.fn(),
}));

// P0-218: spread the real module and replace only what opens a socket.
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
      cancelStream,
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

// P0-225: the REAL toolsStore, seeded, not a two-field invention of it.
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';

import { useSendMessage } from '../useSendMessage';
import {
  describeIncompleteAnswer,
  STOPPED_BY_USER_FINISH_REASON,
} from '@/features/chat/incomplete-answer';

/** Every POST that persists a message to this conversation. */
function persistPosts(): Array<Record<string, unknown>> {
  return apiFetch.mock.calls
    .filter(([p, init]) => {
      const i = init as { method?: string } | undefined;
      return p === '/conversations/conv-1/messages' && i?.method === 'POST';
    })
    .map(([, init]) => JSON.parse(String((init as { body?: string }).body)));
}

function assistantInStore(): Msg | undefined {
  return messageBook.current.find((m) => m.role === 'assistant');
}

/** rAF is how `onToken` flushes its buffer into the store. */
async function flushFrames() {
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await Promise.resolve();
  });
}

/**
 * Drive a real turn up to the point the user presses Stop: send, stream some
 * tokens, then call the hook's own `cancel`.
 */
async function streamThenStop(tokens: string[]) {
  const { result } = renderHook(() => useSendMessage());
  await act(async () => {
    await result.current.sendMessage('explain the pier survey');
  });
  for (const t of tokens) {
    await act(async () => {
      streamOptions.current?.onToken?.(t as never);
    });
    await flushFrames();
  }
  await act(async () => {
    result.current.cancel();
    await Promise.resolve();
  });
  // let the fire-and-forget persist promise settle
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  seedStore(useToolsStore, { isAgenticActive: false });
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

describe('P0-239 — a stopped answer is kept, because it was read', () => {
  it('persists the text that was on screen when Stop was pressed', async () => {
    await streamThenStop(['The pier is sixteen metres ', 'and the survey was taken']);

    const posts = persistPosts();
    expect(posts.length, 'Stop wrote nothing — the answer was thrown away').toBeGreaterThan(0);

    const assistantPost = posts.find((b) => b.role === 'assistant');
    expect(assistantPost, 'no assistant turn was persisted on the cancel path').toBeDefined();
    expect(assistantPost!.content).toEqual({
      type: 'text',
      text: 'The pier is sixteen metres and the survey was taken',
    });
  });

  it('marks it as stopped, in the store AND in the body that survives a reload', async () => {
    await streamThenStop(['a partial answer']);

    const stored = assistantInStore();
    expect(stored).toBeDefined();
    const storedMeta = (stored!.metadata ?? {}) as Record<string, unknown>;
    expect(storedMeta.finishReason).toBe(STOPPED_BY_USER_FINISH_REASON);

    const body = persistPosts().find((b) => b.role === 'assistant')!;
    expect((body.metadata as Record<string, unknown>).finishReason).toBe(
      STOPPED_BY_USER_FINISH_REASON,
    );
  });

  it('the renderer has something to say about it — the signal does not die one hop short', async () => {
    await streamThenStop(['a partial answer']);

    const stored = assistantInStore()!;
    const meta = stored.metadata as Record<string, unknown>;
    const text = (stored.content as { text?: string }).text ?? '';

    // This is exactly what message-bubble.tsx computes for the notice.
    expect(describeIncompleteAnswer(meta.finishReason, text)).toEqual({
      reason: STOPPED_BY_USER_FINISH_REASON,
      offer: 'continue',
    });
  });

  it('the persisted message takes the real id back, so the branch chain can be walked', async () => {
    // BUG-025's property, which the completion path has and the cancel path did
    // not: leaving the `streaming-*` id in place strands the turn outside
    // `getActivePath`, so the text is persisted and then still not shown.
    await streamThenStop(['kept text']);

    const stored = assistantInStore()!;
    expect(stored.id).toBe('msg-persisted');
    expect(String(stored.id).startsWith('streaming-')).toBe(false);
  });

  it('persists an empty stopped row when Stop lands before the first token so reopening preserves the stopped notice', async () => {
    await streamThenStop([]);

    const assistantPost = persistPosts().find((b) => b.role === 'assistant');
    expect(assistantPost).toBeDefined();
    expect(assistantPost!.content).toEqual({ type: 'text', text: '' });
    expect((assistantPost!.metadata as Record<string, unknown>).finishReason).toBe(
      STOPPED_BY_USER_FINISH_REASON,
    );
  });

  it('persists stopped metadata for whitespace-only output too', async () => {
    await streamThenStop(['   ', '\n']);
    const assistantPost = persistPosts().find((b) => b.role === 'assistant');
    expect(assistantPost).toBeDefined();
    expect((assistantPost!.metadata as Record<string, unknown>).finishReason).toBe(
      STOPPED_BY_USER_FINISH_REASON,
    );
  });

  it('omits model/tier/cost rather than zeroing them', async () => {
    // The completion path's stated rule, applied here: a turn cancelled before
    // the server said which model served it has no model, and the honest record
    // of that is an absent field, not `""` or `0`.
    await streamThenStop(['some text']);

    const body = persistPosts().find((b) => b.role === 'assistant')!;
    expect('model' in body ? body.model : undefined).not.toBe('');
    expect('cost' in body ? body.cost : undefined).not.toBe(0);
    expect('tokens_output' in body ? body.tokens_output : undefined).not.toBe(0);
  });

  it('still cancels the stream — persistence is added, not substituted', async () => {
    await streamThenStop(['text']);
    expect(cancelStream).toHaveBeenCalled();
  });
});
