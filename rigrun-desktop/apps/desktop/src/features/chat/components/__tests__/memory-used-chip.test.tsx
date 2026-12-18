// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { Message } from '@rigrun/chat-engine';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('@/hooks/useSendMessage', () => ({
  useSendMessage: () => ({
    sendMessage: vi.fn(async () => {}),
    regenerateResponse: vi.fn(async () => {}),
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
    lastWebSearchStatus: null,
    lastModelUpgrade: null,
  }),
}));

import { MessageBubble } from '../message-bubble';
import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { useConversationStore } from '@/stores/conversationStore';

describe('B28: From memory chip on assistant messages', () => {
  beforeEach(() => {
    useConversationStore.setState({
      conversations: [
        {
          id: 'conv-chat-a',
          title: 'Notes on Mount Fuji',
          model: 'local',
          classification: 'UNCLASSIFIED',
          project_id: null,
          pinned: false,
          archived: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          message_count: 2,
          total_tokens: 0,
          total_cost: 0,
          preview: 'notes.txt',
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders a From memory chip naming the source chat when memory_used metadata is present', () => {
    const msg: Message = {
      id: 'msg-assistant-1',
      conversation_id: 'conv-chat-b',
      parent_id: null,
      active_child_id: null,
      role: 'assistant',
      content: { type: 'text', text: 'Mount Fuji is 3,776 metres tall.' },
      model: 'local',
      tier: 'Local',
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: new Date().toISOString(),
      edited_at: null,
      status: 'delivered',
      metadata: {
        memory_used: {
          count: 1,
          conversation_ids: ['conv-chat-a'],
        },
      },
    };

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv-chat-b" />
      </SendMessageProvider>,
    );

    const chip = screen.getByTestId('memory-used-chip');
    expect(chip.textContent).toContain('From memory');
    expect(chip.textContent).toContain('Notes on Mount Fuji');
  });
});
