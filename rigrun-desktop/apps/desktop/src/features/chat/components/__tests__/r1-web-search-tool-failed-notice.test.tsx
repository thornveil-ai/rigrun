// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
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
import { MessageBubble } from '../message-bubble';

function makeAssistantMessage(text: string, metadata: Record<string, unknown> | null): Message {
  return {
    id: 'msg_r1_1',
    conversation_id: 'conv_r1_1',
    parent_id: 'msg_u1',
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text },
    model: 'gemma3:4b',
    tier: 'Local',
    tokens_input: 32,
    tokens_output: 48,
    cost: null,
    created_at: '2026-11-19T12:00:00.000Z',
    edited_at: null,
    status: 'delivered',
    metadata,
  };
}

describe('R1(b) — fixed app-side notice when WebSearch tool fails', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders the fixed app-side failure row above the answer when WebSearch fails', () => {
    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          conversationId="conv_r1_1"
          isStreaming={false}
          message={makeAssistantMessage(
            'The current stable version of Go is likely 1.14.3.',
            {
              toolCalls: [
                {
                  id: 'tc_ws_1',
                  toolName: 'WebSearch',
                  input: { query: 'latest stable version of Go' },
                  status: 'error',
                  outcome: 'failed',
                  isError: true,
                  output: 'DuckDuckGo bot check (HTTP 202); Brave Search rate limited (HTTP 429)',
                  durationMs: 412,
                },
              ],
            },
          )}
        />
      </SendMessageProvider>,
    );

    const notice = container.querySelector('[data-testid="web-search-tool-failed-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toBe(
      "Web search failed: DuckDuckGo bot check (HTTP 202); Brave Search rate limited (HTTP 429). This answer is from the model's memory.",
    );

    const answer = container.querySelector('.rigrun-bubble-content');
    expect(answer).not.toBeNull();
    // Notice MUST appear above the answer content
    expect(
      notice!.compareDocumentPosition(answer!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('does not show the notice when a subsequent WebSearch retry succeeded', () => {
    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          conversationId="conv_r1_1"
          isStreaming={false}
          message={makeAssistantMessage('Go 1.26 is the latest release.', {
            toolCalls: [
              {
                id: 'tc_ws_1',
                toolName: 'WebSearch',
                input: { query: 'latest Go' },
                status: 'error',
                outcome: 'failed',
                isError: true,
                output: 'DuckDuckGo bot check (HTTP 202)',
                durationMs: 200,
              },
              {
                id: 'tc_ws_2',
                toolName: 'WebSearch',
                input: { query: 'Go release' },
                status: 'complete',
                outcome: 'ok',
                isError: false,
                output: '[1] Go Release History\n    URL: https://go.dev/doc/devel/release',
                durationMs: 310,
              },
            ],
          })}
        />
      </SendMessageProvider>,
    );

    expect(container.querySelector('[data-testid="web-search-tool-failed-notice"]')).toBeNull();
  });

  it('does not show the notice when a non-search tool failed', () => {
    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          conversationId="conv_r1_1"
          isStreaming={false}
          message={makeAssistantMessage('Command failed.', {
            toolCalls: [
              {
                id: 'tc_bash_1',
                toolName: 'Bash',
                input: { command: 'ls /missing' },
                status: 'error',
                outcome: 'failed',
                isError: true,
                output: 'No such file or directory',
                durationMs: 50,
              },
            ],
          })}
        />
      </SendMessageProvider>,
    );

    expect(container.querySelector('[data-testid="web-search-tool-failed-notice"]')).toBeNull();
  });
});
