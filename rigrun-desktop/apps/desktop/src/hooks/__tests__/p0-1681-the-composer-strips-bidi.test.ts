// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1681, DOOR 1 of 3 — what the user composes.
 *
 * THE FINDING
 * -----------
 * `packages/shared/src/sanitize.ts` strips bidi overrides and is load-bearing
 * for titles, previews and templates. There were **zero sanitize imports under
 * `features/chat/` or `hooks/`**. Paste handling did not disappear with
 * `use-paste-handler.ts` — it moved into `tiptap-editor.tsx` as a ProseMirror
 * `editorProps.handlePaste` (which is why `grep onPaste` finds nothing) — and
 * the control did not move with it; the handler ends
 * `return false // Let Tiptap handle text/HTML paste natively`. So
 * `invoice<U+202E>gnp.exe` reached the store and the model's context verbatim,
 * and a right-to-left override renders it as `invoiceexe.png`.
 *
 * WHY THE ASSERTION IS ON `sendMessage` AND NOT ON THE PASTE HANDLER
 * ------------------------------------------------------------------
 * Paste is ONE way text reaches the composer. Typing, a restored draft
 * (`setContent`), ArrowUp recall, a suggestion chip and a retry are others, and
 * a guard on the clipboard would have left every one of them open while
 * looking closed. `sendMessage` is the single call all of them funnel through
 * before a message exists or a byte reaches the wire, so that is where the
 * filter is and that is what this file drives.
 *
 * TWO DOORS ARE ELSEWHERE, deliberately, and they have their own file:
 * `features/chat/__tests__/p0-1681-the-model-answer-strips-bidi.test.ts`
 * covers the model's streamed reply and conversations that were already
 * stored. This file cannot cover them because it doubles the streaming hook.
 *
 * SAFETY
 * ------
 * A live backend of the owner's may listen on :8787. `@/lib/api` is doubled and
 * the global `fetch` is replaced with a recorder that RECORDS and THROWS, never
 * a fabricated success; the recorded list is asserted empty at the end.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

/** U+202E RIGHT-TO-LEFT OVERRIDE. Renders `invoice\u2026gnp.exe` as `invoiceexe.png`. */
const RLO = '\u202E';
const PAYLOAD = `invoice${RLO}gnp.exe`;
const PAYLOAD_CLEAN = 'invoicegnp.exe';
/** Must survive: a ZWJ sequence is one emoji, not two. */
const EMOJI = '\u{1F468}\u200D\u{1F4BB}';

const apiFetchMock = vi.fn(async (..._args: unknown[]) => ({}) as unknown);

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn(() => ''),
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getToken: vi.fn().mockReturnValue('test-token'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

/** Every message the store was asked to PERSIST, in order. */
const persisted: Array<Record<string, unknown>> = [];

const convState: Record<string, unknown> = {};

function resetConversationState() {
  for (const k of Object.keys(convState)) delete convState[k];
  Object.assign(convState, {
    conversations: [],
    activeConversationId: 'conv-1',
    // root_id null on purpose: a brand-new conversation, which is the state
    // conversationVisiblePath falls back to the flat array for.
    activeConversation: { id: 'conv-1', model: 'auto', root_id: null },
    messages: [] as unknown[],
    // Returns a real envelope and ALSO lands it in the store, because
    // `sendMessage` reads `userMsg.id` immediately and then builds the
    // model's history out of the store. A bare vi.fn() makes the hook throw
    // before anything can be asserted, and a store that never gains the
    // message makes the prompt empty — both of which look like a pass for the
    // model-context assertion below if it is written carelessly. It is not:
    // the helper fails loudly when no user turn reached the model.
    addMessage: vi.fn(async (req: Record<string, unknown>) => {
      persisted.push(req);
      const msg = {
        ...req,
        id: `msg-${persisted.length}`,
        conversation_id: 'conv-1',
        parent_id: req.parent_id ?? null,
        active_child_id: null,
        status: 'complete',
        created_at: new Date(0).toISOString(),
      };
      (convState.messages as unknown[]).push(msg);
      return msg;
    }),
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
      // APPLIES the updater. A no-op here would drop the assistant
      // placeholder and the parent's active_child_id, which is the store
      // behaviour the prompt builder reads.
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

/** What `useSendMessage` handed the streaming hook: [messages, model, meta]. */
const streamCalls: unknown[][] = [];

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn(() => ({
    streamingState: 'idle' as const,
    sendMessage: vi.fn(async (...args: unknown[]) => {
      streamCalls.push(args);
    }),
    cancelStream: vi.fn(),
    cancelAll: vi.fn(),
  })),
  streamErrorRefusal: vi.fn(() => null),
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
vi.mock('@/stores/codegenStore', () => ({
  useCodegenStore: mockZustandStore({}),
  parseCodegenIsolation: vi.fn(() => null),
}));
vi.mock('@/stores/artifactStore', () => ({ useArtifactStore: mockZustandStore({}) }));
vi.mock('@/stores/imagegenStore', () => ({ useImagegenStore: mockZustandStore({}) }));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: mockZustandStore({ activeProjectId: null, getProjectContext: vi.fn() }),
}));
vi.mock('@/stores/skillsStore', () => ({ useSkillsStore: mockZustandStore({ skills: [] }) }));

import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';
import { useSendMessage } from '../useSendMessage';
import type { ChatMessage } from '@/features/chat/types';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  resetConversationState();
  persisted.length = 0;
  streamCalls.length = 0;
  seedStore(useToolsStore, { isAgenticActive: false });
  apiFetchMock.mockResolvedValue({});
  escaped = [];
  localStorage.clear();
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
  localStorage.clear();
});

/** Send one string through the real hook and report what the doubles saw. */
async function send(text: string): Promise<{ stored: string; toModel: string }> {
  const { result } = renderHook(() => useSendMessage());
  await act(async () => {
    await result.current.sendMessage(text);
  });
  expect(persisted.length, 'the store was never asked to persist a user message').toBe(1);
  const content = persisted[0].content as { type: string; text: string };
  expect(streamCalls.length, 'the streaming hook was never started').toBe(1);
  const sentMessages = streamCalls[0][0] as ChatMessage[];
  const userTurn = sentMessages.filter((m) => m.role === 'user').at(-1);
  expect(userTurn, 'no user turn reached the model — the prompt was empty').toBeDefined();
  return { stored: content.text, toModel: userTurn!.content };
}

describe('P0-1681 door 1 — what the user composes', () => {
  it('a right-to-left override never becomes a stored message', async () => {
    // THE case from the row. At HEAD this stored `invoice\u202Egnp.exe`, which
    // the sidebar, the transcript and every export render as `invoiceexe.png`.
    const { stored } = await send(PAYLOAD);
    expect(stored).not.toContain(RLO);
    expect(stored).toBe(PAYLOAD_CLEAN);
  });

  it('and it never reaches the model’s context either', async () => {
    // The half a render-time filter would not cover. The prompt is built from
    // the store, so a filter at the message bubble leaves this door open while
    // making the screen look clean.
    const { toModel } = await send(PAYLOAD);
    expect(toModel).not.toContain(RLO);
    expect(toModel).toBe(PAYLOAD_CLEAN);
  });

  it('every bidi ISOLATE spelling of the same trick is closed too', async () => {
    // U+2067 RLI / U+2069 PDI produce the same rendering by a different
    // mechanism. A fix that named only the override passes the two cases above
    // and fails here.
    const { stored, toModel } = await send('invoice\u2067gnp.exe\u2069');
    expect(stored).toBe(PAYLOAD_CLEAN);
    expect(toModel).toBe(PAYLOAD_CLEAN);
  });

  it('an emoji ZWJ sequence is still ONE emoji when it arrives', async () => {
    // The control, and the reason this path was not handed `sanitizeTextInput`:
    // that function strips U+200B-U+200F, which contains ZWJ, and would split
    // this into two emoji in every message the user sends.
    const { stored, toModel } = await send(`look: ${EMOJI}`);
    expect(stored).toBe(`look: ${EMOJI}`);
    expect(toModel).toBe(`look: ${EMOJI}`);
    expect(Array.from(stored.slice(6))).toHaveLength(3);
  });

  it('Persian spelled with a zero-width NON-joiner is not rewritten', async () => {
    const persian = '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645';
    const { stored } = await send(persian);
    expect(stored).toBe(persian);
  });

  it('ordinary text is passed through unchanged', async () => {
    const { stored, toModel } = await send('what is six times seven');
    expect(stored).toBe('what is six times seven');
    expect(toModel).toBe('what is six times seven');
  });

  it('no request left the process', async () => {
    await send(PAYLOAD);
    expect(escaped).toEqual([]);
  });
});
