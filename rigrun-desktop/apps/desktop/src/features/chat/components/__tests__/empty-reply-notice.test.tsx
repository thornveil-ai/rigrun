// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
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

function makeAssistantMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-r1-empty',
    conversation_id: 'conv-r1',
    parent_id: null,
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text: '' },
    model: 'qwen2.5:7b',
    tier: 'Local',
    tokens_input: null,
    tokens_output: null,
    cost: null,
    created_at: new Date().toISOString(),
    edited_at: null,
    status: 'delivered',
    metadata: {},
    ...overrides,
  };
}

describe('R1: completed assistant message with empty text renders an explicit notice', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows empty-reply-notice when a delivered assistant message has zero text', () => {
    render(
      <SendMessageProvider>
        <MessageBubble message={makeAssistantMessage()} conversationId="conv-r1" />
      </SendMessageProvider>,
    );

    const notice = screen.getByTestId('empty-reply-notice');
    expect(notice.textContent).toMatch(/empty response/i);
  });

  it('does not show empty-reply-notice when the assistant message has normal text or was stopped by user', () => {
    const { rerender } = render(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            id: 'msg-r1-normal',
            content: { type: 'text', text: '42' },
          })}
          conversationId="conv-r1"
        />
      </SendMessageProvider>,
    );
    expect(screen.queryByTestId('empty-reply-notice')).toBeNull();

    rerender(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            id: 'msg-r1-stopped',
            status: 'cancelled',
          })}
          conversationId="conv-r1"
        />
      </SendMessageProvider>,
    );
    expect(screen.queryByTestId('empty-reply-notice')).toBeNull();
    expect(screen.getByTestId('reply-stopped-notice')).toBeTruthy();
  });
});
