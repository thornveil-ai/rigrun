// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1682 -- THE LAST TWO OF THE FEBRUARY REMEDIATIONS THAT NOTHING
 * ASSERTED.
 *
 * P0-1682 named eight things the February work shipped and nothing gated.
 * Re-measured 2026-09-22, SIX of them have since been closed by later rows and
 * the ledger was never told -- which is the wave-68 finding arriving on this
 * row:
 *
 *	AUTH-C01 / C02 / H03   packages/auth/src/__tests__/p0-1743-...test.ts
 *	AUTH-H01               the TYPECHECKER; `dispatch(event: AuthEvent)` types
 *	                       the union, so restoring the defect is TS2322 (P0-1744)
 *	AbortSignal.timeout    apps/desktop/src/lib/__tests__/p0-1741-...test.ts
 *	STOR-F86 4 KB cap      electron/main/__tests__/p0-1746-...test.ts
 *	assertTrustedSender    electron/main/__tests__/p0-1740-...test.ts
 *
 * TWO WERE STILL UNGATED, and they are the two this file closes:
 *
 *	STORES-F-V2-08  the per-conversation sequential send queue
 *	CHAT-H04        crypto.randomUUID() for optimistic message ids
 *
 * WHY CHAT-H04 IS GATED HERE AND NOT DISMISSED. WAVES.md's rule 7 (P3-1941)
 * says a gate on a DECORATIVE fix is a vacuous pass nobody will suspect,
 * because the code under it is correct -- CHAT-H04 replaced `Date.now()` at
 * three id-minting sites and at one of them a monotonic counter already made
 * the id collision-free, so "mint two, assert they differ" passes with the UUID
 * deleted. That is not this site. `addMessage` mints
 * `optimistic-${crypto.randomUUID()}` with NO counter beside it, so a revert to
 * `Date.now()` collides for every message sent inside one millisecond -- which
 * is exactly what the queue below makes happen. The test was written, then the
 * revert was applied, and it failed; that measurement is the reason this
 * assertion exists rather than being reported as decoration.
 *
 * WHAT THIS FILE DOES NOT COVER: the other two CHAT-H04 sites
 * (`attachmentStore.ts` and `useSendMessage.ts`). Rule 7 applies to them
 * individually and neither was measured here.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));

// P0-218: spread the real module and override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: (err: unknown) =>
      err instanceof Error ? (err as Error & { status?: number }).status : undefined,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return { ...actual, resetAllStores: vi.fn() };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: { getState: vi.fn().mockReturnValue({ close: vi.fn() }) },
}));

vi.mock('@/stores/researchStore', () => ({
  useResearchStore: {
    getState: vi.fn().mockReturnValue({
      reset: vi.fn(),
      snapshotForConversation: vi.fn(),
      hydrateForConversation: vi.fn(),
    }),
  },
}));

vi.mock('@rigrun/shared/sanitize', () => ({
  sanitizeTextInput: vi.fn((s: string) => s),
  sanitizeMessageText: vi.fn((s: string) => s),
}));

import type { Conversation, ConversationMeta, Message, MessageContent } from '@rigrun/chat-engine';
import { useConversationStore } from '../conversationStore';

const CONV = 'conv-p0-1682';

function textContent(text: string): MessageContent {
  return { type: 'text', text } as MessageContent;
}

function meta(): ConversationMeta {
  return {
    id: CONV, title: 'queue', model: 'test-model', preview: '', project_id: null,
    pinned: false, archived: false, message_count: 0, total_tokens: 0, total_cost: 0,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  };
}

function conversation(): Conversation {
  return {
    id: CONV, user_id: 'u', title: 'queue', model: 'test-model', system_prompt: '',
    classification: 'UNCLASSIFIED', folder_id: null, project_id: null, pinned: false,
    archived: false, deleted_at: null, tags: [], created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z', message_count: 0, total_tokens: 0, total_cost: 0,
    root_id: 'root', active_path: [],
  } as Conversation;
}

function serverMessage(id: string, text: string): Message {
  return {
    id, conversation_id: CONV, parent_id: null, active_child_id: null, role: 'user',
    content: textContent(text), model: null, tier: null, tokens_input: null,
    tokens_output: null, cost: null, created_at: '2026-01-01T00:00:00Z',
    edited_at: null, status: 'sent', metadata: null,
  } as Message;
}

beforeEach(() => {
  mockApiFetch.mockReset();
  useConversationStore.setState({
    activeConversationId: CONV,
    activeConversation: conversation(),
    messages: [],
    conversations: [meta()],
  });
});

describe('P0-1682 / STORES-F-V2-08: the send queue is sequential per conversation', () => {
  it('does not start a second send until the first has resolved', async () => {
    // Each call parks until its own release function is invoked, so the test
    // controls the interleaving instead of racing it. `inFlight` is the
    // assertion: the control exists to keep it from ever reaching 2.
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: Array<() => void> = [];
    const order: string[] = [];

    mockApiFetch.mockImplementation((_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as { content?: { text?: string } };
      const text = body.content?.text ?? '?';
      order.push(text);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        releases.push(() => {
          inFlight -= 1;
          resolve(serverMessage(`msg-${text}`, text));
        });
      });
    });

    const store = useConversationStore.getState();
    const first = store.addMessage({ role: 'user', content: textContent('one') });
    const second = store.addMessage({ role: 'user', content: textContent('two') });
    const third = store.addMessage({ role: 'user', content: textContent('three') });

    // Let every microtask that is going to run, run. Without the queue all
    // three requests are in flight by this point.
    await new Promise((r) => setTimeout(r, 0));
    expect(
      order,
      'more than one send reached the network before any had resolved: STORES-F-V2-08 ' +
        'exists so messages cannot interleave, and without it the backend receives ' +
        'them in whatever order three concurrent fetches happen to complete',
    ).toEqual(['one']);

    releases[0]();
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['one', 'two']);

    releases[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['one', 'two', 'three']);

    releases[2]();
    await Promise.all([first, second, third]);

    expect(
      maxInFlight,
      'two sends were in flight at once, so the queue is not serialising',
    ).toBe(1);
    expect(order).toEqual(['one', 'two', 'three']);
  });
});

describe('P0-1682 / CHAT-H04: optimistic ids are collision-resistant', () => {
  it('mints a distinct optimistic id for every queued message in the same tick', async () => {
    // The ids are observed through the STORE, which is where a collision does
    // its damage: two messages with one id means the second overwrite loses
    // the first, and appendWithWindow keys on id.
    const seen: string[] = [];
    const releases: Array<() => void> = [];

    mockApiFetch.mockImplementation((_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as { content?: { text?: string } };
      const text = body.content?.text ?? '?';
      return new Promise((resolve) => {
        releases.push(() => resolve(serverMessage(`msg-${text}`, text)));
      });
    });

    const store = useConversationStore.getState();
    const N = 50;
    const pending: Array<Promise<Message>> = [];
    for (let i = 0; i < N; i += 1) {
      pending.push(store.addMessage({ role: 'user', content: textContent(`m${i}`) }));
    }

    // Every optimistic message is in state now; only the first has been sent.
    for (const m of useConversationStore.getState().messages) {
      if (m.id.startsWith('optimistic-')) seen.push(m.id);
    }

    expect(
      seen.length,
      'the optimistic messages did not reach the store, so this test measured nothing',
    ).toBeGreaterThan(1);
    expect(
      new Set(seen).size,
      `${seen.length} optimistic ids were minted in one tick and only ${new Set(seen).size} ` +
        'are distinct. CHAT-H04 replaced Date.now() with crypto.randomUUID() at this site ' +
        'precisely because ids minted inside one millisecond collided, and a collision ' +
        'here silently loses a message the user typed.',
    ).toBe(seen.length);

    // Drain, so the queue does not outlive the test and reject into the void.
    while (releases.length) {
      const next = releases.shift();
      next?.();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.allSettled(pending);
  });
});
