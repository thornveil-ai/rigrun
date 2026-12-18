// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Conversation, Message } from '@rigrun/chat-engine';

const { apiFetch, streamSendMessage } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  streamSendMessage: vi.fn(),
}));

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

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn(() => ({
    streamingState: 'idle' as const,
    streamingContent: '',
    streamingModel: null,
    isSpeculative: false,
    reconnectAttempt: 0,
    reconnectMax: 3,
    sendMessage: streamSendMessage,
    cancelStream: vi.fn(),
    cancelAll: vi.fn(),
  })),
}));

import { useConversationStore } from '@/stores/conversationStore';
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';
import { useSendMessage } from '../useSendMessage';

const BASE_CONV: Conversation = {
  id: 'conv-1',
  user_id: 'u1',
  title: 'Chat',
  model: 'auto',
  system_prompt: '',
  classification: 'UNCLASSIFIED',
  folder_id: null,
  project_id: null,
  pinned: false,
  archived: false,
  deleted_at: null,
  tags: [],
  created_at: '2026-08-01T10:00:00.000Z',
  updated_at: '2026-08-01T10:00:00.000Z',
  message_count: 0,
  total_tokens: 0,
  total_cost: 0,
  root_id: 'root-1',
  active_path: ['root-1'],
};

const ROOT_MSG: Message = {
  id: 'root-1',
  conversation_id: 'conv-1',
  parent_id: null,
  active_child_id: null,
  role: 'system',
  content: { type: 'text', text: '' },
  model: null,
  tier: null,
  tokens_input: null,
  tokens_output: null,
  cost: null,
  created_at: '2026-08-01T10:00:00.000Z',
  edited_at: null,
  status: 'delivered',
  metadata: null,
};

describe('B5 — speculativeModel is not hardcoded in the renderer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedStore(useToolsStore, { isAgenticActive: false });
    apiFetch.mockImplementation(async (path: string, opts?: { body?: string }) => {
      if (path.endsWith('/messages') && opts?.body) {
        const parsed = JSON.parse(opts.body) as { role?: Message['role']; content?: Message['content']; parent_id?: string | null };
        return {
          id: 'msg-persisted',
          conversation_id: 'conv-1',
          parent_id: parsed.parent_id ?? 'root-1',
          active_child_id: null,
          role: parsed.role ?? 'user',
          content: parsed.content ?? { type: 'text', text: 'capital of Japan' },
          model: null,
          tier: null,
          tokens_input: null,
          tokens_output: null,
          cost: null,
          created_at: '2026-08-01T10:00:01.000Z',
          edited_at: null,
          status: 'delivered',
          metadata: null,
        } satisfies Message;
      }
      return { id: 'msg-persisted' };
    });

    seedStore(useConversationStore, {
      activeConversationId: 'conv-1',
      activeConversation: BASE_CONV,
      conversations: [
        {
          id: 'conv-1',
          title: 'Chat',
          model: 'auto',
          preview: '',
          classification: 'UNCLASSIFIED',
          project_id: null,
          pinned: false,
          archived: false,
          created_at: '2026-08-01T10:00:00.000Z',
          updated_at: '2026-08-01T10:00:00.000Z',
          message_count: 0,
          total_tokens: 0,
          total_cost: 0,
        },
      ],
      messages: [ROOT_MSG],
    });
  });

  it('leaves speculativeModel undefined on send and regenerate unless caller passes one', async () => {
    const { result } = renderHook(() => useSendMessage());

    await act(async () => {
      await result.current.sendMessage('capital of Japan');
    });
    expect(streamSendMessage).toHaveBeenCalledTimes(1);
    expect(streamSendMessage.mock.calls[0]?.[2]?.speculativeModel).toBeUndefined();

    // Reset streaming state to test regenerateResponse
    streamSendMessage.mockClear();
    const userMsg: Message = {
      ...ROOT_MSG,
      id: 'msg-user-1',
      parent_id: 'root-1',
      role: 'user',
      content: { type: 'text', text: 'capital of Japan' },
    };
    seedStore(useConversationStore, {
      activeConversationId: 'conv-1',
      activeConversation: { ...BASE_CONV, active_path: ['root-1', 'msg-user-1'] },
      messages: [{ ...ROOT_MSG, active_child_id: 'msg-user-1' }, userMsg],
    });

    const { result: regenResult } = renderHook(() => useSendMessage());
    await act(async () => {
      await regenResult.current.regenerateResponse('msg-user-1');
    });
    expect(streamSendMessage).toHaveBeenCalledTimes(1);
    expect(streamSendMessage.mock.calls[0]?.[2]?.speculativeModel).toBeUndefined();
  });
});
