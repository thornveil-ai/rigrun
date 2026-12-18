// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-58, the half that only appears once branching is real.
//
// `editMessageAsBranch` used to delete the abandoned branch out of the local
// store. That truncation was load-bearing in a place nobody wrote down: BOTH
// prompt builders in useSendMessage assemble the LLM history from the FLAT
// `state.messages` array --
//
//     const messages = useConversationStore.getState().messages;
//     const chatMessages = messages.filter(m => m.content.type === 'text')...
//
// -- not from the active path. While the client deleted every sibling the
// moment one was created, the flat array and the visible path were the same
// list and the difference could not show. Stop deleting them and the model is
// handed BOTH versions of an edited question, plus the answer to the version
// the user threw away: the same fabricated transcript 33E found on the export
// side, in the prompt.
//
// The rule this pins down: THE MODEL IS SENT THE TRANSCRIPT THE USER IS LOOKING
// AT. `MessageList` already resolves that path; `conversationVisiblePath` is
// that resolution extracted so the two cannot drift apart.
//
// Driven through the REAL `regenerateResponse` (no re-implementation of the
// history build), with `useStreamingChat` as the seam -- it is the function
// that would open the socket.
//
// SAFETY: `@/lib/api` is mocked so `apiFetch` never opens a socket, and on top
// of that the global `fetch` is replaced with a recorder that RECORDS the URL
// and THROWS. There is no stubbed success anywhere, and the last case asserts
// the recorder saw nothing.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const apiFetchMock = vi.fn(async (..._args: unknown[]) => ({}) as unknown);

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    // P0-218: spread the real module so an export added to lib/api.ts cannot
    // silently vanish from this double. P3-372 is the cost of that: an export
    // nobody names is now the LIVE one, so both fetch-calling functions are
    // overridden below -- apiFetchRaw explicitly, even though nothing here
    // calls it today.
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:9999'),
    // P0-205: the SYNCHRONOUS seed useSendMessage now uses for its initial
    // `apiUrl` state. It used to be `typeof window !== 'undefined' ?
    // 'http://localhost:8787' : '/api'`, which handed every browser the
    // absolute default P0-61 removed. '' is what the real getBackendUrl()
    // returns outside Electron with no override: same origin, relative paths.
    getBackendUrl: vi.fn(() => ''),
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getToken: vi.fn().mockReturnValue('test-token'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const ROOT = 'msg_root';
const USER_ABANDONED = 'msg_user_v1';
const ASST_ABANDONED = 'msg_asst_v1';
const USER_VISIBLE = 'msg_user_v2';
const ASST_VISIBLE = 'msg_asst_v2';

function msg(
  id: string,
  role: string,
  text: string,
  parent: string | null,
  activeChild: string | null,
) {
  return {
    id,
    conversation_id: 'conv-1',
    parent_id: parent,
    active_child_id: activeChild,
    role,
    content: { type: 'text', text },
    created_at: '2026-08-01T10:00:00Z',
    status: 'delivered',
    metadata: null,
  };
}

const convState: Record<string, unknown> = {};

/**
 * A conversation where the user edited their question once.
 *
 * root -> { v1 (abandoned, answered), v2 (visible) }; root.active_child_id
 * points at v2. This is exactly the tree go-server's AddMessage leaves behind
 * after an edit, and exactly what the client store now retains.
 */
function resetConversationState() {
  for (const k of Object.keys(convState)) delete convState[k];
  Object.assign(convState, {
    conversations: [],
    activeConversationId: 'conv-1',
    activeConversation: { id: 'conv-1', root_id: ROOT, model: 'auto' },
    messages: [
      msg(ROOT, 'system', '', null, USER_VISIBLE),
      msg(USER_ABANDONED, 'user', 'What is the pier depth?', ROOT, ASST_ABANDONED),
      msg(ASST_ABANDONED, 'assistant', 'Sixteen feet.', USER_ABANDONED, null),
      msg(USER_VISIBLE, 'user', 'What is the pier depth at low tide?', ROOT, ASST_VISIBLE),
      msg(ASST_VISIBLE, 'assistant', 'Eleven feet at low tide.', USER_VISIBLE, null),
    ],
    addMessage: vi.fn(),
    updateConversation: vi.fn(),
  });
}
resetConversationState();

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    vi.fn((selector?: (s: Record<string, unknown>) => unknown) =>
      selector ? selector(convState) : convState,
    ),
    {
      getState: vi.fn(() => convState),
      setState: vi.fn((updater: unknown) => {
        const patch =
          typeof updater === 'function'
            ? (updater as (s: Record<string, unknown>) => Record<string, unknown>)(convState)
            : (updater as Record<string, unknown>);
        Object.assign(convState, patch);
      }),
    },
  ),
  updateMessagesForConv: vi.fn(),
  getMessagesForConv: vi.fn().mockReturnValue([]),
}));

/** Captures what `regenerateResponse` hands to the streaming layer. */
const startStream = vi.fn(async (..._args: unknown[]) => {});

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn(() => ({
    streamingState: 'idle' as const,
    sendMessage: startStream,
    cancelStream: vi.fn(),
    cancelAll: vi.fn(),
  })),
}));

function mockZustandStore(state: Record<string, unknown>) {
  return Object.assign(vi.fn(() => state), { getState: vi.fn(() => state) });
}

vi.mock('@/stores/researchStore', () => ({
  useResearchStore: mockZustandStore({
    phase: 'idle',
    setError: vi.fn(),
    hydrateFromMessageMetadata: vi.fn(),
  }),
}));
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: mockZustandStore({ open: vi.fn() }),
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

import { useSendMessage } from '../useSendMessage';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  resetConversationState();
  apiFetchMock.mockResolvedValue({});
  escaped = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('P3-58 -- the prompt follows the branch the user is looking at', () => {
  it('omits the abandoned branch from the regenerate history', async () => {
    const { result } = renderHook(() => useSendMessage());

    await act(async () => {
      await result.current.regenerateResponse(USER_VISIBLE);
    });

    expect(startStream).toHaveBeenCalled();
    const history = startStream.mock.calls[0][0] as Array<{ id: string; content: unknown }>;
    const ids = history.map((m) => m.id);

    // The visible turn must be there -- otherwise the model is asked to
    // regenerate an answer to a question it was never shown.
    expect(ids).toContain(USER_VISIBLE);

    // And the branch the user edited AWAY from must not be. Both of these fail
    // the moment the history is built from the flat messages array, which is
    // what it was built from for as long as the client deleted siblings on
    // sight.
    expect(ids).not.toContain(USER_ABANDONED);
    expect(ids).not.toContain(ASST_ABANDONED);
  });

  it('regenerate without the root message loaded does not send the replaced answer', async () => {
    convState.messages = [
      msg(USER_VISIBLE, 'user', 'Capital of Japan? One word.', ROOT, ASST_VISIBLE),
      msg(ASST_VISIBLE, 'assistant', 'Tokyo.', USER_VISIBLE, null),
    ];

    const { result } = renderHook(() => useSendMessage());
    await act(async () => {
      await result.current.regenerateResponse(USER_VISIBLE);
    });

    expect(startStream).toHaveBeenCalled();
    const history = startStream.mock.calls[0][0] as Array<{ id: string; content: unknown }>;
    const ids = history.map((m) => m.id);
    expect(ids).toContain(USER_VISIBLE);
    expect(ids).not.toContain(ASST_VISIBLE);
  });

  it('never lets a request reach a real backend', () => {
    expect(escaped).toEqual([]);
  });
});
