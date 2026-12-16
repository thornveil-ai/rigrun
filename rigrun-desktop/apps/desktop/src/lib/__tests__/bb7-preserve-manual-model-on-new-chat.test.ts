// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

import { startNewConversation } from '@/lib/new-conversation';
import { useConversationStore } from '@/stores/conversationStore';

describe('BB7 — manually picked model stays selected on subsequent new chats', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    useConversationStore.getState().reset();
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/conversations' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { title?: string; model?: string };
        return {
          id: `conv_${Math.random().toString(36).slice(2, 8)}`,
          title: body.title ?? 'New conversation',
          model: body.model ?? 'auto',
          pinned: false,
          archived: false,
          message_count: 0,
          total_tokens: 0,
          total_cost: 0,
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
        };
      }
      return {};
    });
  });

  afterEach(() => {
    useConversationStore.getState().reset();
  });

  it('keeps a manually picked model across startNewConversation calls until Auto is chosen again', async () => {
    useConversationStore.getState().setPendingModel('local/gemma4:12b');

    const first = await startNewConversation();
    expect(first?.model).toBe('local/gemma4:12b');

    const second = await startNewConversation();
    expect(second?.model).toBe('local/gemma4:12b');

    // Switching back to Auto restores Auto for new chats
    useConversationStore.getState().setPendingModel('auto');
    const third = await startNewConversation();
    expect(third?.model).toBe('auto');
  });
});
