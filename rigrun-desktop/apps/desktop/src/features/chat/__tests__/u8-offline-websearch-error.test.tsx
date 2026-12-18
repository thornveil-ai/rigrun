// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import type { Message } from '@rigrun/chat-engine';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw should not be called in unit test');
    }),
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
import { chatErrorEnvelope } from '../model-readiness';
import { MessageBubble } from '../components/message-bubble';

describe('U8: offline web search surfaces one plain no-connection error with Retry', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('keeps the plain no-connection message with Retry instead of wrapping it in model-server readiness prose', () => {
    const offlineMsg =
      'Could not search the web — no internet connection. Check your connection and try again.';
    const envelope = chatErrorEnvelope(
      {
        backendAnswered: true,
        chatBackend: {
          state: 'ready',
          baseUrl: 'http://127.0.0.1:11434',
          model: 'qwen2.5:7b',
        },
        ollamaInstalled: true,
        ollamaRunning: true,
        installedModelCount: 3,
      },
      offlineMsg,
      null,
    );

    expect(envelope.retryable).toBe(true);
    expect(envelope.message).toBe(offlineMsg);
    expect(envelope.message).not.toMatch(/missing-model problem|lists 3 models/i);
  });

  it('renders the plain no-connection message with a Retry button and no duplicate memory-answer banner', () => {
    const offlineMsg =
      'Could not search the web — no internet connection. Check your connection and try again.';
    const msg: Message = {
      id: 'msg_u8_1',
      conversation_id: 'conv_u8_1',
      parent_id: 'msg_u1',
      active_child_id: null,
      role: 'assistant',
      content: {
        type: 'error',
        error_type: 'stream_error',
        message: offlineMsg,
        retryable: true,
      },
      model: 'qwen2.5:7b',
      tier: 'Local',
      tokens_input: 0,
      tokens_output: 0,
      cost: null,
      created_at: '2026-11-28T17:06:01.000Z',
      edited_at: null,
      status: 'failed',
      metadata: {
        toolCalls: [
          {
            id: 'tc_u8_ws_1',
            toolName: 'WebSearch',
            input: { query: 'current population of Iceland' },
            status: 'error',
            outcome: 'failed',
            isError: true,
            output: 'No internet connection — could not reach web search.',
            durationMs: 3,
          },
        ],
      },
    };

    const onRetry = vi.fn();
    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          conversationId="conv_u8_1"
          isStreaming={false}
          message={msg}
          onRetry={onRetry}
        />
      </SendMessageProvider>,
    );

    expect(screen.getByText(offlineMsg)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
    expect(container.querySelector('[data-testid="web-search-tool-failed-notice"]')).toBeNull();
  });

  it('suppresses the amber "from model memory" banner when an interrupted partial turn failed on WebSearch', () => {
    const msg: Message = {
      id: 'msg_u8_2',
      conversation_id: 'conv_u8_1',
      parent_id: 'msg_u1',
      active_child_id: null,
      role: 'assistant',
      content: { type: 'text', text: 'Checking the web now.' },
      model: 'qwen2.5:7b',
      tier: 'Local',
      tokens_input: 10,
      tokens_output: 5,
      cost: null,
      created_at: '2026-11-28T17:06:01.000Z',
      edited_at: null,
      status: 'failed',
      metadata: {
        interrupted: true,
        interruptedError:
          'Could not search the web — no internet connection. Check your connection and try again.',
        toolCalls: [
          {
            id: 'tc_u8_ws_2',
            toolName: 'WebSearch',
            input: { query: 'current population of Iceland' },
            status: 'error',
            outcome: 'failed',
            isError: true,
            output: 'No internet connection — could not reach web search.',
            durationMs: 3,
          },
        ],
      },
    };

    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          conversationId="conv_u8_1"
          isStreaming={false}
          message={msg}
          onRetry={vi.fn()}
        />
      </SendMessageProvider>,
    );

    expect(container.querySelector('[data-testid="web-search-tool-failed-notice"]')).toBeNull();
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
  });
});
