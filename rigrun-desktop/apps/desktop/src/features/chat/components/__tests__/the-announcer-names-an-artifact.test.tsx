// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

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
    sendMessage: async () => {},
    regenerateResponse: async () => {},
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
    lastWebSearchStatus: null,
    lastModelUpgrade: null,
  }),
}));

import { MessageList } from '../message-list';
import { SendMessageProvider } from '@/hooks/SendMessageContext';
import type { Message } from '@rigrun/chat-engine';

afterEach(() => cleanup());

describe('B47 — the announcer names an artifact instead of reading its markup', () => {
  it('announces the artifact by title, not its markup', async () => {
    const user: Message = {
      id: 'msg_u1',
      conversation_id: 'conv_1',
      parent_id: null,
      active_child_id: 'msg_a1',
      role: 'user',
      content: { type: 'text', text: 'Make a click counter page' },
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
    const assistant: Message = {
      id: 'msg_a1',
      conversation_id: 'conv_1',
      parent_id: 'msg_u1',
      active_child_id: null,
      role: 'assistant',
      content: {
        type: 'text',
        text:
          'Here it is.\n<artifact v="1" id="art_counter_001" nonce="n0nce" type="html" title="Click Counter Page">\n<!DOCTYPE html><p>hi</p>\n</artifact>',
      },
      model: 'local',
      tier: 'Local',
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: '2026-08-01T10:00:01.000Z',
      edited_at: null,
      status: 'delivered',
      metadata: null,
    };

    const { container, rerender } = render(
      <SendMessageProvider>
        <MessageList messages={[user, assistant]} streamingMessageId="streaming-1" />
      </SendMessageProvider>,
    );
    rerender(
      <SendMessageProvider>
        <MessageList messages={[user, assistant]} streamingMessageId={null} />
      </SendMessageProvider>,
    );

    await waitFor(() => {
      const live = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
      expect(live?.textContent).toContain('Assistant created an artifact: Click Counter Page.');
    });

    const live = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
    const announced = live?.textContent ?? '';
    expect(announced).toContain('Here it is.');
    expect(announced).not.toContain('<artifact');
    expect(announced).not.toContain('DOCTYPE');
    expect(announced).not.toContain('n0nce');
  });

  it('M4: never leaks raw, rejected, or indented artifact tags or nonces into the live region', async () => {
    const user: Message = {
      id: 'msg_u2',
      conversation_id: 'conv_2',
      parent_id: null,
      active_child_id: 'msg_a2',
      role: 'user',
      content: { type: 'text', text: 'Use Python to compute SHA-256 of christmas' },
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
    const assistant: Message = {
      id: 'msg_a2',
      conversation_id: 'conv_2',
      parent_id: 'msg_u2',
      active_child_id: null,
      role: 'assistant',
      content: {
        type: 'text',
        text:
          'Here is the script.\n  <artifact v="1" id="art_sha256_001" nonce="live_secret_nonce_42" type="code" language="python" title="SHA-256">\nimport hashlib\n</artifact id="art_sha256_001">',
      },
      model: 'local',
      tier: 'Local',
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: '2026-08-01T10:00:01.000Z',
      edited_at: null,
      status: 'delivered',
      metadata: { artifacts: [] },
    };

    const { container, rerender } = render(
      <SendMessageProvider>
        <MessageList messages={[user, assistant]} streamingMessageId="streaming-2" />
      </SendMessageProvider>,
    );
    rerender(
      <SendMessageProvider>
        <MessageList messages={[user, assistant]} streamingMessageId={null} />
      </SendMessageProvider>,
    );

    await waitFor(() => {
      const live = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
      expect(live?.textContent).toContain('Here is the script.');
    });

    const announced =
      container.querySelector('[aria-live="polite"][aria-atomic="true"]')?.textContent ?? '';
    expect(announced).not.toContain('<artifact');
    expect(announced).not.toContain('&lt;artifact');
    expect(announced).not.toContain('nonce=');
    expect(announced).not.toContain('live_secret_nonce_42');
  });
});
