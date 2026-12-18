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
    id: 'msg-b40-1',
    conversation_id: 'conv-b40',
    parent_id: null,
    active_child_id: null,
    role: 'assistant',
    content: {
      type: 'text',
      text: "The Python code to fetch the URL is:\n```python\nimport requests\nprint(requests.get('https://example.com').status_code)\n```\nSince we are currently offline, I can't run this code directly.",
    },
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

describe('B40: fixed Air-gapped notice row above assistant answer when network tools were withheld', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders the fixed offline-by-choice notice row above the answer regardless of what prose or code the model wrote', () => {
    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            metadata: {
              routing: {
                tier: 'Local',
                reason: 'switched from gemma3:4b to qwen2.5:7b for tool support',
                override: true,
                requested_model: 'auto',
                air_gapped_tools_withheld: true,
              },
            },
          })}
          conversationId="conv-b40"
        />
      </SendMessageProvider>,
    );

    const notice = screen.getByTestId('air-gapped-tools-withheld-notice');
    expect(notice).toHaveTextContent(
      'This computer is offline by choice (Air-gapped mode). Network tools were not offered.',
    );

    const bubbleContent = container.querySelector('.rigrun-bubble-content');
    expect(bubbleContent).not.toBeNull();
    // Notice row must precede the model's answer in document order.
    const pos = notice.compareDocumentPosition(bubbleContent!);
    expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('does not render the Air-gapped notice row on ordinary turns where network tools were not withheld', () => {
    render(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            metadata: {
              routing: {
                tier: 'Local',
                reason: '',
                override: false,
                requested_model: 'auto',
              },
            },
          })}
          conversationId="conv-b40"
        />
      </SendMessageProvider>,
    );

    expect(screen.queryByTestId('air-gapped-tools-withheld-notice')).toBeNull();
  });
});
