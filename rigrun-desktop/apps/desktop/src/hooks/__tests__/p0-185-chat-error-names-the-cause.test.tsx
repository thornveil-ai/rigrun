// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-185 — 38C's four-state error taxonomy never reached the screen.
//
// WHAT 39D MEASURED, AT ONE MOMENT, ON BOTH SIDES
// -----------------------------------------------
//   GET /health  ->  {state:"none", detail:"no model server answered; still
//                     checking every 30s"}
//   the chat UI  ->  "Request failed. Please try again."
//
// It never said "nothing is listening", never said "not installed", never said
// the words "model" or "Ollama" at all, and offered a Retry that could not ever
// succeed. `chatBackend` had ZERO readers in the renderer: the Go server set it,
// the IPC sanitiser projected it, the preload declared its type, and no product
// code anywhere read the field.
//
// WHAT THIS TEST ASSERTS, AND WHY IT IS SHAPED THIS WAY
// ----------------------------------------------------
// The sentence a person READS, not the value a store holds. The chain runs
//
//   /health  ->  preload bridge  ->  probeModelReadiness  ->  chatErrorEnvelope
//            ->  conversation store  ->  MessageBubble  ->  pixels
//
// and the bug lived in the middle of it while every end looked fine, so the
// test drives the real `useSendMessage` error path and then renders the REAL
// MessageBubble over the message it produced. The rendered text of that real
// bubble is the assertion. An assertion on `message.content.message`
// would have passed against the broken build too -- the store always held
// exactly what the renderer showed.
//
// This is also why it does not assert source text. P0-161's guard survived for
// months on a test that only checked that the source contained a condition.
//
// SAFETY
// ------
// A live backend of the developer's may listen on :8787. `@/lib/api` is mocked,
// the global `fetch` is replaced with a recorder that RECORDS and THROWS (never
// a fabricated success), and `escaped` is asserted empty at the end. Every
// readiness probe goes through the stubbed preload bridge, which is the whole
// point of model-readiness.ts never calling `fetch` itself.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, render, cleanup, waitFor, act } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks — declared before the subject is imported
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
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getToken: vi.fn().mockReturnValue('test-token'),
    setRollingMemoryHealth: vi.fn(),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

/**
 * The transcript, as a real array the mapper is really applied to.
 *
 * A `vi.fn()` here would let the test pass while the mapper produced anything
 * at all, which is the failure mode this whole row is about.
 */
let transcript: Array<Record<string, unknown>> = [];

const convState: Record<string, unknown> = {};
function resetConversationState() {
  for (const k of Object.keys(convState)) delete convState[k];
  Object.assign(convState, {
    conversations: [],
    activeConversationId: 'conv-1',
    activeConversation: null,
    messages: transcript,
    addMessage: vi.fn(),
    updateConversation: vi.fn(),
  });
}

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    vi.fn((selector?: (s: Record<string, unknown>) => unknown) =>
      selector ? selector(convState) : convState,
    ),
    { getState: vi.fn(() => convState), setState: vi.fn() },
  ),
  updateMessagesForConv: vi.fn(
    (_convId: string, fn: (m: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) => {
      transcript = fn(transcript);
      convState.messages = transcript;
    },
  ),
  getMessagesForConv: vi.fn(() => transcript),
}));

/** Captured so the test can fire the exact callback the stream fires. */
let capturedOnError:
  | ((e: Error, ctx?: { conversationId: string | null; messageId: string | null }) => void)
  | null = null;

/**
 * FINISH.md P0-214. Only the HOOK is mocked; `streamErrorRefusal` is imported
 * for real via importActual.
 *
 * That distinction is the test. `streamErrorRefusal` is a pure function that
 * pulls the RFC 7807 problem off an error or its `cause`, and it is the hop
 * P0-197 spent a wave rescuing after `humanizeStreamError` had been flattening
 * every 503 into "The chat service is overloaded". A stub here would make these
 * eight cases assert the stub's opinion of a refusal rather than the parser's,
 * so the suite would stay green through exactly the regression it exists to
 * catch -- which is how this module's growth broke the mock in the first place.
 */
vi.mock('@/features/chat/useStreamingChat', async () => {
  const actual =
    await vi.importActual<typeof import('@/features/chat/useStreamingChat')>(
      '@/features/chat/useStreamingChat',
    );
  return {
    ...actual,
    useStreamingChat: vi.fn((options: Record<string, unknown>) => {
      capturedOnError = options.onError as typeof capturedOnError;
      return {
        streamingState: 'idle' as const,
        sendMessage: vi.fn(),
        cancelStream: vi.fn(),
        cancelAll: vi.fn(),
      };
    }),
  };
});

function mockZustandStore(state: Record<string, unknown>) {
  return Object.assign(
    vi.fn((selector?: (s: Record<string, unknown>) => unknown) =>
      selector ? selector(state) : state,
    ),
    { getState: vi.fn(() => state), setState: vi.fn() },
  );
}

vi.mock('@/stores/researchStore', () => ({
  useResearchStore: mockZustandStore({
    phase: 'idle',
    conversationId: null,
    setError: vi.fn(),
    hydrateFromMessageMetadata: vi.fn(),
  }),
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

// MessageBubble reaches for the shared send context; the bubble under test is
// an error envelope, so none of these are exercised.
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage: vi.fn(),
    regenerateResponse: vi.fn(),
    isSpeculative: false,
    cancel: vi.fn(),
  }),
}));

import { useSendMessage } from '../useSendMessage';
import { MessageBubble } from '@/features/chat/components/message-bubble';
import { resetReadinessCacheForTests } from '@/features/chat/model-readiness';

// ---------------------------------------------------------------------------
// The machine under test, described through the preload bridge
// ---------------------------------------------------------------------------

interface Machine {
  /** What GET /health reports, as the IPC sanitiser projects it. */
  health: Record<string, unknown>;
  ollamaInstalled: boolean;
  ollamaRunning: boolean;
  models: Array<{ name: string; size: number }>;
}

function installBridge(m: Machine) {
  (window as unknown as Record<string, unknown>).rigrun = {
    backend: { getHealth: vi.fn(async () => m.health) },
    setup: {
      checkOllama: vi.fn(async () => ({ installed: m.ollamaInstalled, path: null })),
      ollamaStatus: vi.fn(async () => ({ running: m.ollamaRunning })),
      listModels: vi.fn(async () => ({ models: m.models })),
    },
    preferences: { get: vi.fn(async () => null), set: vi.fn(), delete: vi.fn() },
  };
}

/** The machine 39D measured: backend up, nothing anywhere serving a model. */
const NOTHING_LISTENING: Machine = {
  health: {
    status: 'ok',
    version: '0.2.0',
    chatBackend: {
      state: 'none',
      baseUrl: 'http://127.0.0.1:11434',
      elapsedMs: 41_000,
      detail: 'no model server answered; still checking every 30s',
    },
  },
  ollamaInstalled: false,
  ollamaRunning: false,
  models: [],
};

let escaped: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  transcript = [];
  resetConversationState();
  resetReadinessCacheForTests();
  capturedOnError = null;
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
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

/**
 * Run the real failure path and return the message the transcript ends up with.
 *
 * `'Request failed. Please try again.'` is the literal string useStreamingChat
 * manufactures for a non-ok response and for a server `error` event — the
 * sentence 39D read on screen.
 */
async function failASend(m: Machine) {
  installBridge(m);
  transcript = [
    {
      id: 'msg_a',
      conversation_id: 'conv-1',
      parent_id: 'msg_u',
      active_child_id: null,
      role: 'assistant',
      // Nothing streamed before the failure, which is the fresh-install case.
      content: { type: 'text', text: '' },
      created_at: '2026-09-11T10:00:00Z',
      status: 'pending',
      metadata: null,
    },
  ];
  convState.messages = transcript;

  renderHook(() => useSendMessage());
  expect(capturedOnError, 'useStreamingChat was never given an onError').not.toBeNull();

  await act(async () => {
    capturedOnError!(new Error('Request failed. Please try again.'), {
      conversationId: 'conv-1',
      messageId: 'msg_a',
    });
  });

  // The live confirmation probe is fire-and-forget; wait for it to land.
  await waitFor(() => {
    expect((transcript[0].content as Record<string, unknown>).type).toBe('error');
  });
  return transcript[0];
}

/** The sentence as a person sees it, from the real bubble. */
function renderedSentence(message: Record<string, unknown>): string {
  const { container } = render(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    <MessageBubble message={message as any} conversationId="conv-1" />,
  );
  return (container.textContent ?? '').replace(/\s+/g, ' ');
}

describe('the sentence a stranger reads when chat stops working (P0-185)', () => {
  it('names the cause on screen instead of "Request failed. Please try again."', async () => {
    const message = await failASend(NOTHING_LISTENING);
    const text = renderedSentence(message);

    // The sentence that shipped. It must be gone from the screen entirely.
    expect(text).not.toContain('Request failed. Please try again.');

    // Only a refused dial licenses this, and `chat_backend: none` is one: the
    // server asked the configured address and swept four local ports.
    expect(text).toMatch(/No model server answered at any address RigRun checked/i);
    // Only a missing BINARY licenses this, and checkOllama measured it.
    expect(text).toMatch(/Ollama is not installed/i);
    // Something to do about it. FINISH.md P0-194 changed WHAT: this used to
    // assert `/ollama\.com/i`, because the sentence sent the reader to a
    // website and told them to run `ollama pull` in a terminal. The owner's
    // principle is that RigRun does its own setup, so the remedy is now an
    // offer RigRun performs, and the website must be absent rather than
    // present — the assertion is inverted deliberately, not relaxed.
    expect(text).toMatch(/RigRun can install Ollama/i);
    expect(text).not.toMatch(/ollama\.com/i);
    // P0-192 retired the sentence that used to sit here. 40B wrote "Retry will
    // keep failing until one answers" as an honest MITIGATION for a Retry
    // button it could not withhold; the button is withheld now
    // (message-bubble.tsx gates on `retryCanHelp && onRetry`), so the sentence
    // would be describing a control that is not on screen. What survives is the
    // fact underneath it.
    expect(text).toMatch(/re-checks every 30 seconds/i);
    expect(text).not.toMatch(/Retry will keep failing/i);
  });

  it("carries the server's own sentence through to the screen", async () => {
    const message = await failASend(NOTHING_LISTENING);
    // 38C wrote this string for a human and the IPC sanitiser dropped it four
    // layers before the screen. This is the assertion that notices.
    expect(renderedSentence(message)).toContain(
      'no model server answered; still checking every 30s',
    );
  });

  it('says "no models" only when Ollama ANSWERED and listed none', async () => {
    const text = renderedSentence(
      await failASend({
        ...NOTHING_LISTENING,
        ollamaInstalled: true,
        ollamaRunning: true,
        models: [],
      }),
    );
    expect(text).toMatch(/Ollama is running but has no models installed/i);
    // P0-194: this asserted `/ollama pull/i` — a command for a terminal. The
    // remedy is RigRun's to perform, and the command must now be absent.
    expect(text).toMatch(/RigRun can download one for you/i);
    expect(text).not.toMatch(/ollama pull/i);
    // The claim it must NOT make: the binary is right there.
    expect(text).not.toMatch(/Ollama is not installed/i);
  });

  it('never says "no models" merely because the list came back empty', async () => {
    // Ollama down. `listModels()` swallows its own failure and returns [], so a
    // reader that trusted the count would announce "you have no models" to
    // somebody with a disk full of them. This is P0-184's conflation, in the
    // other surface.
    const text = renderedSentence(
      await failASend({
        ...NOTHING_LISTENING,
        ollamaInstalled: true,
        ollamaRunning: false,
        models: [],
      }),
    );
    expect(text).toMatch(/Ollama is installed but is not running/i);
    expect(text).not.toMatch(/has no models/i);
    expect(text).not.toMatch(/Ollama is not installed/i);
  });

  it('keeps the transport error when a model server IS connected', async () => {
    // The taxonomy must not swallow the real reason. With `adopted`, the model
    // path is fine and the transport error is the ONLY information there is.
    const text = renderedSentence(
      await failASend({
        ...NOTHING_LISTENING,
        health: {
          status: 'ok',
          chatBackend: {
            state: 'adopted',
            baseUrl: 'http://127.0.0.1:11434',
            model: 'gemma3:4b',
            elapsedMs: 1200,
          },
        },
        ollamaInstalled: true,
        ollamaRunning: true,
        models: [{ name: 'gemma3:4b', size: 1 }],
      }),
    );
    // FINISH.md P0-1646 split this sentence. It now names the EVIDENCE that
    // licenses ruling a missing model out -- "is connected and lists 1 model,
    // so this is not a missing-model problem" -- because the unqualified form
    // was being said to users whose server served nothing. The claim this test
    // is about is unchanged; it is asserted in the two halves it now arrives in
    // rather than as one substring, so a future rewording of the middle does
    // not read as a lost assertion.
    expect(text).toMatch(/is connected and lists 1 model/i);
    expect(text).toMatch(/not a missing-model problem/i);
    expect(text).toContain('http://127.0.0.1:11434');
    expect(text).toContain('gemma3:4b');
    expect(text).toContain('Request failed. Please try again.');
  });

  it('says it cannot tell, rather than picking a cause, when nothing was measured', async () => {
    // A backend too old to report `chat_backend`. Guessing here is the defect.
    const text = renderedSentence(
      await failASend({ ...NOTHING_LISTENING, health: { status: 'ok', version: '0.1.0' } }),
    );
    expect(text).toMatch(/could not determine whether a model server is running/i);
    expect(text).not.toMatch(/Ollama/i);
  });

  it('reports RigRun’s own server being down as that, not as a missing model', async () => {
    const text = renderedSentence(
      await failASend({ ...NOTHING_LISTENING, health: { status: 'unreachable' } }),
    );
    expect(text).toMatch(/RigRun's own server is not answering/i);
    expect(text).toMatch(/the message was never sent/i);
    expect(text).not.toMatch(/Ollama/i);
  });

  it('opened no socket of its own', async () => {
    await failASend(NOTHING_LISTENING);
    expect(escaped, `a request escaped: ${escaped.join(', ')}`).toEqual([]);
  });
});
