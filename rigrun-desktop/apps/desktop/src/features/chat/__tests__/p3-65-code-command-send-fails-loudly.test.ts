// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-65 — the SEND half of the `/code` defect.
 *
 * `handleChatAddMessage` intercepts a `/code` message and returns 200 with a
 * `CodeModeStatusResponse` **before `svc.AddMessage` ever runs**, so the text
 * the user typed is not persisted anywhere. The client treated that 200 as a
 * created message and replaced the optimistic entry with it.
 *
 * Two things were wrong and only one of them was the crash:
 *
 *   1. the object had no `id`, which bricked the transcript — covered by
 *      `p3-26-ingestion-guards-the-id.test.ts`;
 *   2. **the send was reported as a success.** Even with (1) fixed, rendering
 *      the repaired error bubble here would delete the user's optimistic
 *      message and put an assistant-side error in its place, losing the typed
 *      text a second time and hiding that the server saved nothing.
 *
 * So the store REJECTS. This file drives the real `addMessage` action against a
 * stubbed network and asserts the three things that follow from that:
 * the promise rejects, the user's message is still on screen marked `failed`,
 * and the reason names what the server did.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const apiFetchMock = vi.fn();

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-65: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useConversationStore } from '@/stores/conversationStore';

/** The body `handleCodeCommandInChat` writes: 200, and not a message. */
const CODE_MODE_STATUS_BODY = { state: 'idle', active: false, summary: 'Code mode is off' };

beforeEach(() => {
  apiFetchMock.mockReset();
  useConversationStore.setState({
    activeConversationId: 'conv-1',
    messages: [],
    error: null,
  });
});
afterEach(() => {
  useConversationStore.setState({ activeConversationId: null, messages: [], error: null });
});

describe('P3-65 — a 200 that is not a message is a failed send', () => {
  it('rejects, keeps the typed text on screen, and says what the server did', async () => {
    apiFetchMock.mockResolvedValue(CODE_MODE_STATUS_BODY);

    const send = useConversationStore.getState().addMessage({
      role: 'user',
      content: { type: 'text', text: '/code' },
    } as never);

    await expect(send).rejects.toThrow(/answered with a message with no id/);
    await expect(send.catch((e: Error) => e.message)).resolves.toMatch(/was not saved/i);

    const state = useConversationStore.getState();

    // The optimistic message is still there — the text is not lost — and it is
    // marked failed rather than quietly replaced by an error bubble.
    const mine = state.messages.filter((m) => m.role === 'user');
    expect(mine).toHaveLength(1);
    expect(mine[0].content).toEqual({ type: 'text', text: '/code' });
    expect(mine[0].status).toBe('failed');
    expect(mine[0].id.startsWith('optimistic-')).toBe(true);

    // Nothing with an unusable id reached the store.
    expect(state.messages.every((m) => typeof m.id === 'string' && m.id !== '')).toBe(true);

    // And the reason is recorded where the UI reads it.
    expect(state.error).toMatch(/answered with a message with no id/);
  });

  it('a normal send still succeeds and still replaces the optimistic message', async () => {
    // The regression guard: the new check must not reject healthy traffic.
    apiFetchMock.mockResolvedValue({
      id: 'msg_real',
      conversation_id: 'conv-1',
      parent_id: null,
      active_child_id: null,
      role: 'user',
      content: { type: 'text', text: 'hello' },
      created_at: '2026-09-01T00:00:00Z',
      status: 'delivered',
    });

    const msg = await useConversationStore.getState().addMessage({
      role: 'user',
      content: { type: 'text', text: 'hello' },
    } as never);

    expect(msg.id).toBe('msg_real');
    const state = useConversationStore.getState();
    expect(state.messages.map((m) => m.id)).toEqual(['msg_real']);
    expect(state.error).toBeNull();
  });
});
