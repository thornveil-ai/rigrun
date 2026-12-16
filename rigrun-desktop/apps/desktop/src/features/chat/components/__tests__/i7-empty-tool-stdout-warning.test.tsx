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
    id: 'msg-i7-1',
    conversation_id: 'conv-i7',
    parent_id: null,
    active_child_id: null,
    role: 'assistant',
    content: {
      type: 'text',
      text: 'The SHA-256 hash of the string "rigrun" is 32f2c656d0a4f9f4504d9c33a2f7b5b10f752a539a1f8c51045b9f92b3262b0d.',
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

describe('I7: fixed warning row above assistant answer when a tool ran and printed nothing', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders the printed-nothing warning row above the answer when CodeInterpreter returned empty stdout', () => {
    const { container } = render(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            metadata: {
              toolCalls: [
                {
                  id: 'call_1_1',
                  toolName: 'CodeInterpreter',
                  input: { code: 'x = 1' },
                  status: 'complete',
                  outcome: 'ok',
                  isError: false,
                  output: JSON.stringify({
                    exit_code: 0,
                    stdout: '',
                    stderr: '',
                    files: [],
                    note: 'The code ran (exit code 0) and printed nothing, so there is no output to report.',
                  }),
                },
              ],
            },
          })}
          conversationId="conv-i7"
        />
      </SendMessageProvider>,
    );

    const notice = screen.getByTestId('tool-printed-nothing-notice');
    expect(notice).toHaveTextContent(/printed nothing; the text below was written without a tool result/i);

    const bubbleContent = container.querySelector('.rigrun-bubble-content');
    expect(bubbleContent).not.toBeNull();
    const pos = notice.compareDocumentPosition(bubbleContent!);
    expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders the printed-nothing warning row when Bash completed with empty output', () => {
    render(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            metadata: {
              toolCalls: [
                {
                  id: 'call_bash_1',
                  toolName: 'Bash',
                  input: { command: 'true' },
                  status: 'complete',
                  outcome: 'ok',
                  isError: false,
                  output: '',
                },
              ],
            },
          })}
          conversationId="conv-i7"
        />
      </SendMessageProvider>,
    );

    expect(screen.getByTestId('tool-printed-nothing-notice')).toHaveTextContent(
      /printed nothing; the text below was written without a tool result/i,
    );
  });

  it('does NOT render the warning row when CodeInterpreter returned non-empty stdout or when a retry printed output', () => {
    const { rerender } = render(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            metadata: {
              toolCalls: [
                {
                  id: 'call_1_1',
                  toolName: 'CodeInterpreter',
                  input: { code: 'import hashlib; hashlib.sha256(b"rigrun").hexdigest()' },
                  status: 'complete',
                  outcome: 'ok',
                  isError: false,
                  output: JSON.stringify({
                    exit_code: 0,
                    stdout: 'f6e1a784bc89c69a3c35ccae237959b4ab6c9caf64cefbc8acc9b63b75ec602a\n',
                    stderr: '',
                    files: [],
                  }),
                },
              ],
            },
          })}
          conversationId="conv-i7"
        />
      </SendMessageProvider>,
    );

    expect(screen.queryByTestId('tool-printed-nothing-notice')).toBeNull();

    // Retry scenario: call 1 printed nothing, call 2 printed the real digest -> no warning row
    rerender(
      <SendMessageProvider>
        <MessageBubble
          message={makeAssistantMessage({
            metadata: {
              toolCalls: [
                {
                  id: 'call_1_1',
                  toolName: 'CodeInterpreter',
                  input: { code: 'x = 1' },
                  status: 'complete',
                  outcome: 'ok',
                  isError: false,
                  output: JSON.stringify({ exit_code: 0, stdout: '', stderr: '', files: [], note: 'printed nothing' }),
                },
                {
                  id: 'call_2_1',
                  toolName: 'CodeInterpreter',
                  input: { code: 'print(42)' },
                  status: 'complete',
                  outcome: 'ok',
                  isError: false,
                  output: JSON.stringify({ exit_code: 0, stdout: '42\n', stderr: '', files: [] }),
                },
              ],
            },
          })}
          conversationId="conv-i7"
        />
      </SendMessageProvider>,
    );

    expect(screen.queryByTestId('tool-printed-nothing-notice')).toBeNull();
  });
});
