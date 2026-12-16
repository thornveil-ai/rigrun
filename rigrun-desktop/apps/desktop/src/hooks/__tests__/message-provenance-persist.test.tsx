// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-104, the client half — the app must SEND the provenance the
 * server can now record.
 *
 * The backend has always emitted where a turn went: a routing_info event
 * carrying tier, reason and override opens every stream, and this hook has
 * always parsed it. What it did with it was set a state variable read by one
 * toast, gated on `override`, which P0-90 proved is empty on the default auto
 * path. And when the turn was persisted, the POST body was role + content +
 * parent_id + metadata and NOTHING ELSE -- so model, tier, tokens and cost,
 * every one of which chat.Message declares and the footer renders, were
 * dropped. Reload and you could not tell which model wrote any answer in your
 * own history.
 *
 * The server half is fixed and proved separately (Go:
 * TestAssistantMessageKeepsItsProvenanceAcrossReload). This is the joining
 * half, asserted against the body that actually leaves the machine, because
 * a fully-built feature whose halves were never joined is this repository's
 * dominant defect and a test on either half alone would not have caught it.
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

type RoutingInfoShape = {
  tier: string;
  reason: string;
  override: boolean;
  requested_model: string;
  air_gapped_tools_withheld?: boolean;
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

/**
 * Drives a whole turn: send, then replay the two SSE callbacks the server
 * fires (routing_info, then the completion) exactly as useStreamingChat would.
 */
async function runTurn(
  routing: RoutingInfoShape | null,
  complete: { content: string; model?: string; tokenCount?: number },
) {
  const { result } = renderHook(() => useSendMessage());
  await act(async () => {
    await result.current.sendMessage('what is the answer');
  });
  await act(async () => {
    if (routing) streamOptions.current?.onRoutingInfo?.(routing as never);
    streamOptions.current?.onComplete?.(complete as never);
    await Promise.resolve();
  });
}

describe('P0-104 — the assistant turn is persisted with its provenance', () => {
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

  it('sends the model and the tier the server reported', async () => {
    await runTurn(
      { tier: 'Local', reason: '', override: false, requested_model: 'auto' },
      { content: '42.', model: 'gemma4:e4b', tokenCount: 393 },
    );

    const body = persistBody();
    expect(body, 'the assistant turn was never persisted').not.toBeNull();
    expect(body!.model).toBe('gemma4:e4b');
    expect(body!.tier).toBe('Local');
    expect(body!.tokens_output).toBe(393);
  });

  it('records the routing decision in the message metadata, override and all', async () => {
    await runTurn(
      { tier: 'Local', reason: 'classification_override', override: true, requested_model: 'auto' },
      { content: 'stayed home.', model: 'gemma4:e4b', tokenCount: 10 },
    );

    const assistant = assistantInStore();
    expect(assistant, 'no assistant message in the store').toBeDefined();
    expect((assistant!.metadata as Record<string, unknown>).routing).toMatchObject({
      tier: 'Local',
      reason: 'classification_override',
      override: true,
    });

    // And it goes out with the persist, or it dies with the tab.
    const meta = persistBody()!.metadata as Record<string, unknown>;
    expect(meta.routing).toMatchObject({ reason: 'classification_override', override: true });
  });

  it('persists air_gapped_tools_withheld on routing metadata when Air-gapped withheld network tools', async () => {
    await runTurn(
      {
        tier: 'Local',
        reason: 'switched from gemma3:4b to qwen2.5:7b for tool support',
        override: true,
        requested_model: 'auto',
        air_gapped_tools_withheld: true,
      },
      { content: 'Since we are currently offline...', model: 'qwen2.5:7b', tokenCount: 42 },
    );

    const assistant = assistantInStore();
    expect((assistant!.metadata as Record<string, unknown>).routing).toMatchObject({
      tier: 'Local',
      air_gapped_tools_withheld: true,
    });

    const meta = persistBody()!.metadata as Record<string, unknown>;
    expect(meta.routing).toMatchObject({
      air_gapped_tools_withheld: true,
    });
  });

  it('shows the tier on the live message the moment the server names it', async () => {
    await runTurn(
      { tier: 'Cloud', reason: '', override: false, requested_model: 'auto' },
      { content: 'from the cloud', model: 'gpt-4o', tokenCount: 12 },
    );
    expect(assistantInStore()!.tier).toBe('Cloud');
  });

  it('OMITS what it does not know rather than sending a zero', async () => {
    // A turn cancelled before the first token: no model, no routing_info, no
    // tokens. Sending model:"" would persist a message claiming to have been
    // written by a model named nothing -- and the server rejects exactly that,
    // so a fabricated value would also lose the whole turn.
    await runTurn(null, { content: '' });

    const body = persistBody();
    expect(body, 'the assistant turn was never persisted').not.toBeNull();
    expect(body).not.toHaveProperty('tier');
    expect(body).not.toHaveProperty('tokens_output');
  });

  it('does not lend a turn the previous turn route', async () => {
    await runTurn(
      { tier: 'Cloud', reason: '', override: false, requested_model: 'auto' },
      { content: 'first', model: 'gpt-4o', tokenCount: 5 },
    );
    expect(persistBody()!.tier).toBe('Cloud');

    apiFetch.mockClear();
    messageBook.current = [];
    // Second turn, no routing_info at all.
    await runTurn(null, { content: 'second', model: 'gemma4:e4b', tokenCount: 5 });
    expect(persistBody()).not.toHaveProperty('tier');
  });
});
