// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { Message } from '@rigrun/chat-engine';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

vi.mock('@/hooks/useSendMessage', () => ({
  useSendMessage: () => ({
    sendMessage: async () => {},
    regenerateResponse: async () => {},
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
    lastWebSearchStatus: null,
    lastModelUpgrade: null,
  }),
}));

import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { MessageBubble } from '../message-bubble';
import { useConversationStore } from '@/stores/conversationStore';

function makeAssistantMessage(text: string, metadata: Record<string, unknown> | null): Message {
  return {
    id: 'msg_bb4_1',
    conversation_id: 'conv_bb4',
    parent_id: 'msg_u1',
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text },
    model: 'qwen2.5:7b',
    tier: 'Local',
    tokens_input: 30,
    tokens_output: 80,
    cost: null,
    created_at: '2026-12-02T12:00:00.000Z',
    edited_at: null,
    status: 'delivered',
    metadata,
  };
}

describe('BB4 — Tools-on turn with code block or code artifact and zero tool calls shows No code was run notice', () => {
  beforeEach(() => {
    useConversationStore.setState({ messages: [] });
  });

  afterEach(() => {
    cleanup();
    useConversationStore.setState({ messages: [] });
  });

  it('shows the No code was run notice when Tools are on, assistant returns a code artifact, and zero tool calls ran', () => {
    const msg = makeAssistantMessage(
      'To run this simulation, you can execute the above code.',
      {
        toolsEnabled: true,
        artifacts: [{ id: 'art_sim_1', type: 'code', title: 'simulation.py', language: 'python' }],
      },
    );

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_bb4" />
      </SendMessageProvider>,
    );

    const notice = screen.getByTestId('code-not-run-notice');
    expect(notice.textContent).toContain('No code was run The code in this answer is shown as the model wrote it. Nothing was executed, so any numbers or output it quotes were not computed.');
    // Tools are already enabled, so the "Run with Tools" button is omitted here.
    expect(screen.queryByTestId('run-with-tools-button')).toBeNull();
  });

  it('shows the No code was run notice when Tools are on, assistant returns a fenced code block, and zero tool calls ran', () => {
    const msg = makeAssistantMessage(
      '```python\nprint(sum(range(100)))\n```\nThe result is 4950.',
      { toolsEnabled: true },
    );

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_bb4" />
      </SendMessageProvider>,
    );

    expect(screen.getByTestId('code-not-run-notice')).toBeTruthy();
  });

  it('does NOT show the notice when a tool call actually ran', () => {
    const msg = makeAssistantMessage(
      '```python\nprint(2 + 2)\n```\nThe result is 4.',
      {
        toolsEnabled: true,
        toolCalls: [
          {
            id: 'tc_1',
            toolName: 'CodeInterpreter',
            input: { code: 'print(2 + 2)' },
            output: '{"exit_code":0,"stdout":"4\\n","stderr":"","files":[]}',
            status: 'complete',
            durationMs: 420,
          },
        ],
      },
    );

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_bb4" />
      </SendMessageProvider>,
    );

    expect(screen.queryByTestId('code-not-run-notice')).toBeNull();
  });

  it('does NOT show the notice for a plain text reply without code blocks or code artifacts', () => {
    const msg = makeAssistantMessage('Paris is the capital of France.', {
      toolsEnabled: true,
    });

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_bb4" />
      </SendMessageProvider>,
    );

    expect(screen.queryByTestId('code-not-run-notice')).toBeNull();
  });
});
