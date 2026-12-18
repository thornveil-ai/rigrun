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
import { STOPPED_BY_USER_FINISH_REASON } from '@/features/chat/incomplete-answer';

function makeReloadedStoppedMessage(text: string): Message {
  return {
    id: 'msg-r2-reloaded',
    conversation_id: 'conv-r2',
    parent_id: 'msg-u1',
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text },
    model: null,
    tier: null,
    tokens_input: null,
    tokens_output: null,
    cost: null,
    created_at: new Date().toISOString(),
    edited_at: null,
    // Server returns 'delivered' on reload; user Stop travels in metadata.finishReason.
    status: 'delivered',
    metadata: {
      finishReason: STOPPED_BY_USER_FINISH_REASON,
    },
  };
}

describe('R2: reopened stopped answers keep the pre-token notice and hide raw <artifact> markup', () => {
  afterEach(() => cleanup());

  it('renders "You stopped this answer before it wrote anything." on a reloaded empty stopped turn without duplicating banners', () => {
    render(
      <SendMessageProvider>
        <MessageBubble message={makeReloadedStoppedMessage('')} conversationId="conv-r2" />
      </SendMessageProvider>,
    );

    const stopped = screen.getByTestId('reply-stopped-notice');
    expect(stopped.textContent).toMatch(/stopped this answer before it wrote anything/i);
    expect(screen.queryByTestId('empty-reply-notice')).toBeNull();
    expect(screen.queryByTestId('reply-truncated-notice')).toBeNull();
  });

  it('strips an unclosed <artifact ...> tag on a stopped turn instead of rendering raw protocol attributes', () => {
    const rawTagOnly =
      '<artifact v="1" id="art_a4b79e6c7d1c9c3362a12b3f" nonce="0123456789abcdef0123456789abcdef" type="code" language="html" path="src/lighthouse_essay.html" title="Lighthouse History Essay">';

    const { container } = render(
      <SendMessageProvider>
        <MessageBubble message={makeReloadedStoppedMessage(rawTagOnly)} conversationId="conv-r2" />
      </SendMessageProvider>,
    );

    expect(container.textContent ?? '').not.toContain('<artifact');
    expect(container.textContent ?? '').not.toContain('nonce=');
    expect(screen.getByTestId('reply-stopped-notice').textContent).toMatch(
      /stopped this answer before it wrote anything/i,
    );
  });

  it('strips a cut-off <internal reasoning tag fragment on a reopened stopped turn and hides the From memory chip', () => {
    const msg: Message = {
      ...makeReloadedStoppedMessage('<internal'),
      metadata: {
        finishReason: STOPPED_BY_USER_FINISH_REASON,
        thinking: 'Outline the history of lighthouses.',
        thinking_summary: 'Planned approach for 600 word essay on the history of lighthouses',
        memory_used: {
          count: 2,
          conversation_ids: ['conv-untitled'],
          titles: { 'conv-untitled': 'New conversation' },
        },
      },
    };

    const { container } = render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv-r2" />
      </SendMessageProvider>,
    );

    expect(container.textContent ?? '').not.toContain('<internal');
    expect(screen.queryByTestId('memory-used-chip')).toBeNull();
    expect(screen.queryByTestId('reply-truncated-notice')).toBeNull();
    expect(screen.getByTestId('reply-stopped-notice').textContent).toMatch(
      /stopped this answer before it wrote anything/i,
    );
  });

  it('falls back to generic "From memory" rather than "From memory · New conversation" on completed turns when source title is an untouched placeholder', () => {
    const completedMsg: Message = {
      ...makeReloadedStoppedMessage('The Pharos of Alexandria was built in the third century BC.'),
      metadata: {
        memory_used: {
          count: 1,
          conversation_ids: ['conv-untitled'],
          titles: { 'conv-untitled': 'New conversation' },
        },
      },
    };

    render(
      <SendMessageProvider>
        <MessageBubble message={completedMsg} conversationId="conv-r2" />
      </SendMessageProvider>,
    );

    const chip = screen.getByTestId('memory-used-chip');
    expect(chip.textContent).not.toMatch(/new conversation/i);
  });
});
