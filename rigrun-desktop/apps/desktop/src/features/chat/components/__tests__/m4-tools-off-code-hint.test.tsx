// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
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

const regenerateResponseMock = vi.fn(async () => {});

vi.mock('@/hooks/useSendMessage', () => ({
  useSendMessage: () => ({
    sendMessage: async () => {},
    regenerateResponse: regenerateResponseMock,
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
    lastWebSearchStatus: null,
    lastModelUpgrade: null,
  }),
}));

import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { MessageBubble } from '../message-bubble';
import { stripArtifactMarkers, deduplicateArtifactCodeFences } from '@/lib/artifact-markers';
import { CAP_CODE_EXEC_KEY } from '@/lib/capability-prefs';
import { useConversationStore } from '@/stores/conversationStore';
import { useToolsStore } from '@/stores/toolsStore';

function makeUserMessage(): Message {
  return {
    id: 'msg_u1',
    conversation_id: 'conv_m4_1',
    parent_id: null,
    active_child_id: 'msg_m4_1',
    role: 'user',
    content: {
      type: 'text',
      text: 'Use Python to compute the SHA-256 of the text christmas and tell me the digest',
    },
    model: null,
    tier: null,
    tokens_input: null,
    tokens_output: null,
    cost: null,
    created_at: '2026-11-19T11:59:59.000Z',
    edited_at: null,
    status: 'delivered',
    metadata: null,
  };
}

function makeAssistantMessage(text: string, routing?: Record<string, unknown>): Message {
  return {
    id: 'msg_m4_1',
    conversation_id: 'conv_m4_1',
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
    metadata: routing ? { routing } : null,
  };
}

describe('M4 / P1 — Tools-off fixed not-run notice, Run with Tools action, deduplication, and nonce hygiene', () => {
  beforeEach(() => {
    localStorage.clear();
    regenerateResponseMock.mockClear();
    useToolsStore.setState({ toolsEnabled: false });
    useConversationStore.setState({ messages: [makeUserMessage()] });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useToolsStore.setState({ toolsEnabled: false });
    useConversationStore.setState({ messages: [] });
  });

  it('P1: renders fixed not-run notice above the answer with a Run with Tools button that turns Tools on and re-sends', () => {
    const msg = makeAssistantMessage(
      '```python\nimport hashlib\nprint(hashlib.sha256(b"christmas").hexdigest())\n```\na1b9c1b423f3e14128e3760892b92a6847988446d29369e9777e9435229e108b',
      {
        tier: 'Local',
        reason: 'local_only',
        override: false,
        requested_model: 'auto',
        tools_off_for_execution: true,
      },
    );
    useConversationStore.setState({ messages: [makeUserMessage(), msg] });

    const { container } = render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_m4_1" />
      </SendMessageProvider>,
    );

    const notice = screen.getByTestId('code-not-run-notice');
    expect(notice.textContent).toContain(
      'No code was run The code in this answer is shown as the model wrote it. Nothing was executed, so any numbers or output it quotes were not computed.',
    );

    // Fixed notice row must appear ABOVE the answer body, whatever the model wrote.
    const bubbleContent = container.querySelector('.rigrun-bubble-content');
    expect(bubbleContent).not.toBeNull();
    expect(notice.compareDocumentPosition(bubbleContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Clicking "Run with Tools" persists Tools ON, updates toolsStore, and re-sends with toolsEnabled: true.
    const btn = screen.getByTestId('run-with-tools-button');
    expect(btn.textContent).toBe('Run with Tools');
    fireEvent.click(btn);

    expect(localStorage.getItem(CAP_CODE_EXEC_KEY)).toBe('true');
    expect(useToolsStore.getState().toolsEnabled).toBe(true);
    expect(regenerateResponseMock).toHaveBeenCalledTimes(1);
    expect(regenerateResponseMock).toHaveBeenCalledWith(
      'msg_u1',
      expect.objectContaining({ toolsEnabled: true }),
    );
  });

  it('T1: renders BOTH air-gapped-tools-withheld-notice and code-not-run-notice together above the answer', () => {
    const msg = makeAssistantMessage(
      '```python\nimport hashlib\nprint(hashlib.sha256(b"launch").hexdigest())\n```\n\nI cannot run code with Tools off.',
      {
        tier: 'Local',
        reason: 'local_only',
        override: false,
        requested_model: 'auto',
        air_gapped_tools_withheld: true,
        tools_off_for_execution: true,
      },
    );
    useConversationStore.setState({ messages: [makeUserMessage(), msg] });

    const { container } = render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_m4_1" />
      </SendMessageProvider>,
    );

    const airGapNotice = screen.getByTestId('air-gapped-tools-withheld-notice');
    const codeNotRunNotice = screen.getByTestId('code-not-run-notice');
    const runWithToolsBtn = screen.getByTestId('run-with-tools-button');
    const bubbleContent = container.querySelector('.rigrun-bubble-content');

    expect(airGapNotice).toBeTruthy();
    expect(codeNotRunNotice).toBeTruthy();
    expect(runWithToolsBtn).toBeTruthy();
    expect(bubbleContent).not.toBeNull();
    expect(airGapNotice.compareDocumentPosition(bubbleContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(codeNotRunNotice.compareDocumentPosition(bubbleContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('T8: notice wording fits answers with no code block on screen ("No code was run...")', () => {
    const msg = makeAssistantMessage(
      "I'm not certain about that. I cannot run code with Tools off.",
      {
        tier: 'Local',
        reason: 'local_only',
        override: false,
        requested_model: 'auto',
        tools_off_for_execution: true,
      },
    );
    useConversationStore.setState({ messages: [makeUserMessage(), msg] });

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_m4_1" />
      </SendMessageProvider>,
    );

    const notice = screen.getByTestId('code-not-run-notice');
    expect(notice.textContent).toContain('No code was run The code in this answer is shown as the model wrote it. Nothing was executed, so any numbers or output it quotes were not computed.');
    expect(notice.textContent).not.toContain('This code was not run');
  });

  it('does not show the not-run notice on ordinary answers without tools_off_for_execution', () => {
    const msg = makeAssistantMessage('```js\nfunction add(a, b) { return a + b; }\n```', {
      tier: 'Local',
      reason: 'local_only',
      override: false,
      requested_model: 'auto',
    });

    render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_m4_1" />
      </SendMessageProvider>,
    );
    expect(screen.queryByTestId('code-not-run-notice')).toBeNull();
    expect(screen.queryByTestId('run-with-tools-button')).toBeNull();
  });

  it('redacts indented or inline artifact nonces in stripArtifactMarkers', () => {
    const indented = 'Code:\n  <artifact v="1" id="art_sha_001" nonce="raw_token_999" type="code">\nx=1\n</artifact>';
    const res = stripArtifactMarkers(indented, { streaming: false, acceptedIds: [] });
    expect(res.text).not.toContain('raw_token_999');
  });

  it('removes a fenced code block that duplicates an accepted artifact body', () => {
    const code = 'import hashlib\nprint(hashlib.sha256(b"christmas").hexdigest())';
    const text = `Here is the Python code:\n\n\`\`\`python\n${code}\n\`\`\`\n`;
    const deduped = deduplicateArtifactCodeFences(text, [code]);
    expect(deduped).not.toContain('import hashlib');
    expect(deduped).toContain('Here is the Python code:');
  });
});
