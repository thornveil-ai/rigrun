// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-170 (a reload never reattaches to a running research job) and
// P4-20 (this file's tests could not fail).
//
// WHAT P4-20 SAID ABOUT THIS FILE
// -------------------------------
// "4 tests over a 2,263-line file, all of the form
// `expect(typeof result.current.sendMessage).toBe('function')`". It named two
// independent tells that nothing was exercised, and one of them is why the file
// went red: **the store mock exposed `currentConversationId` where the real
// field is `activeConversationId`**, and it ignored the selector entirely --
// `useConversationStore((s) => s.messages)` handed back the whole state object.
// Nothing noticed while no code path read the store, and the moment P3-170's
// effect called `.find` on it the mock's divergence from the real store became
// a TypeError.
//
// So the mock is now SELECTOR-AWARE and spells the real field names, and the
// shape assertions below are joined by cases that fail when P3-170's effect is
// removed. The four originals are kept rather than replaced: they are the only
// thing asserting the hook's returned surface, and P4-20's complaint was that
// they were ALONE, not that they were wrong.
//
// SAFETY
// ------
// A live backend of the developer's may listen on :8787. `@/lib/api` is mocked,
// so `apiFetch` never opens a socket -- and on top of that the global `fetch` is
// replaced with a recorder that RECORDS the URL and THROWS. It never returns a
// fabricated success, so no assertion here can rest on an invented answer, and
// the last case asserts the recorder saw nothing at all.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks — must be declared before importing the hook
// ---------------------------------------------------------------------------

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
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    // P0-205: the SYNCHRONOUS seed useSendMessage now uses for its initial
    // `apiUrl` state. It used to be `typeof window !== 'undefined' ?
    // 'http://localhost:8787' : '/api'`, which handed every browser the
    // absolute default P0-61 removed. '' is what the real getBackendUrl()
    // returns outside Electron with no override: same origin, relative paths.
    getBackendUrl: vi.fn(() => ''),
    // P4-20 named this too: it used to be mocked as `{ ok: true, json: ... }`, a
    // Response shape for a function that returns already-parsed JSON. It now
    // resolves the parsed body, which is what `apiFetch<T>` actually gives back.
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getToken: vi.fn().mockReturnValue('test-token'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

/**
 * The conversation store, as a selector-aware stand-in.
 *
 * `useConversationStore(fn)` applies `fn` to the state the way zustand does,
 * and `.getState()` returns the same object. `convState` is mutable so a case
 * can put a half-finished research message on the transcript before mounting.
 */
const convState: Record<string, unknown> = {};

function resetConversationState() {
  for (const k of Object.keys(convState)) delete convState[k];
  Object.assign(convState, {
    conversations: [],
    // The REAL field name. P4-20's second tell was that this mock said
    // `currentConversationId`, which exists nowhere in conversationStore.ts.
    activeConversationId: 'conv-1',
    activeConversation: null,
    messages: [] as unknown[],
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
    { getState: vi.fn(() => convState) },
  ),
  updateMessagesForConv: vi.fn(),
  getMessagesForConv: vi.fn().mockReturnValue([]),
}));

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn(() => ({
    streamingState: 'idle' as const,
    sendMessage: vi.fn(),
    cancelStream: vi.fn(),
    cancelAll: vi.fn(),
  })),
}));

/** Helper: create a mock Zustand store that works as both a hook and via .getState() */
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
vi.mock('@/stores/codegenStore', () => ({
  useCodegenStore: mockZustandStore({}),
}));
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
vi.mock('@/stores/artifactStore', () => ({
  useArtifactStore: mockZustandStore({}),
}));
vi.mock('@/stores/imagegenStore', () => ({
  useImagegenStore: mockZustandStore({}),
}));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: mockZustandStore({ activeProjectId: null, getProjectContext: vi.fn() }),
}));
vi.mock('@/stores/skillsStore', () => ({
  useSkillsStore: mockZustandStore({ skills: [] }),
}));
vi.mock('@rigrun/chat-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@rigrun/chat-engine')>();
  return { ...actual, getActivePath: vi.fn().mockReturnValue([]) };
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

import { useSendMessage } from '../useSendMessage';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

/** Reconcile polls; anything else apiFetch was asked for is not this subject. */
function reconcileCalls(): unknown[][] {
  return apiFetchMock.mock.calls.filter((c) => String(c[0]).startsWith('/conversations/'));
}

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
      // THROW, never a stubbed success: a test that passes because a fake
      // backend agreed with it is the instrument failure P4-20 is about.
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useSendMessage', () => {
  it('returns sendMessage and cancel functions', () => {
    const { result } = renderHook(() => useSendMessage());
    expect(typeof result.current.sendMessage).toBe('function');
    expect(typeof result.current.cancel).toBe('function');
  });

  it('returns isStreaming as boolean', () => {
    const { result } = renderHook(() => useSendMessage());
    expect(typeof result.current.isStreaming).toBe('boolean');
  });

  it('isStreaming is false initially', () => {
    const { result } = renderHook(() => useSendMessage());
    expect(result.current.isStreaming).toBe(false);
  });

  it('cancel is callable without error when not streaming', () => {
    const { result } = renderHook(() => useSendMessage());
    expect(() => act(() => { result.current.cancel(); })).not.toThrow();
  });
});

/**
 * An assistant message carrying research metadata in `phase`.
 *
 * Any phase other than 'complete' or 'error' means the run had not finished
 * when it was last written down — that is the whole signal P3-170 reads.
 */
function researchMessage(id: string, phase: string) {
  return {
    id,
    role: 'assistant' as const,
    content: '',
    timestamp: 0,
    metadata: { research: { phase } },
  };
}

describe('a reload reattaches to a research run still in progress (P3-170)', () => {
  it('starts the reconcile poller on mount for an unfinished report', async () => {
    // THE case. `startResearchReconcile` had exactly ONE caller, inside the
    // SSE-drop path, so it only ever attached to a stream that dropped in the
    // SAME session. After a reload the app remounted with nothing in flight,
    // the run finished server-side, and the user watched a half-written card
    // that would never move.
    convState.messages = [researchMessage('msg-r', 'searching')];

    renderHook(() => useSendMessage());

    // The poller fires its first tick immediately rather than waiting out the
    // 6s interval, so the reattach is asserted without fake timers.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/conversations/conv-1'));
  });

  it('does not poll when every research report has already landed', async () => {
    for (const phase of ['complete', 'error']) {
      apiFetchMock.mockClear();
      resetConversationState();
      convState.messages = [researchMessage('msg-r', phase)];

      renderHook(() => useSendMessage());

      await act(async () => { await Promise.resolve(); });
      expect(reconcileCalls(), `phase=${phase} must not be reattached to`).toEqual([]);
    }
  });

  it('does not poll for a transcript with no research at all', async () => {
    convState.messages = [
      { id: 'm1', role: 'user' as const, content: 'hi', timestamp: 0, metadata: null },
      { id: 'm2', role: 'assistant' as const, content: 'hello', timestamp: 0, metadata: null },
    ];

    renderHook(() => useSendMessage());

    await act(async () => { await Promise.resolve(); });
    expect(reconcileCalls()).toEqual([]);
  });

  it('polls once for one conversation, not once per render', async () => {
    // `startResearchReconcile` dedupes per conversation, and the effect is
    // keyed on the message array — which is a fresh reference on many renders.
    // Without the dedupe a re-render would stack pollers against the same run.
    convState.messages = [researchMessage('msg-r', 'synthesizing')];

    const { rerender } = renderHook(() => useSendMessage());
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/conversations/conv-1'));
    convState.messages = [researchMessage('msg-r', 'synthesizing')];
    rerender();
    await act(async () => { await Promise.resolve(); });

    expect(reconcileCalls()).toHaveLength(1);
  });

  it('let no request out of the process', async () => {
    convState.messages = [researchMessage('msg-r', 'searching')];
    renderHook(() => useSendMessage());
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/conversations/conv-1'));

    // The recorder throws rather than answering, so this being empty is the
    // proof that the reattach above went through the mocked client and nothing
    // reached :8787 — or anywhere else.
    expect(escaped).toEqual([]);
  });
});
