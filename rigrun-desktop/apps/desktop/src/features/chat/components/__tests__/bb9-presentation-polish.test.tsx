// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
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
import { ContentPanelArtifact } from '../content-panel-artifact';
import { useArtifactStore } from '@/stores/artifactStore';
import { applyChatWidth, CHAT_WIDTHS, DEFAULT_CHAT_WIDTH } from '@/lib/chat-width';

describe('BB9 — table wrapping, code artifact syntax highlighting, and wider chat column', () => {
  beforeEach(() => {
    useArtifactStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useArtifactStore.getState().reset();
  });

  it('keeps table headers and inline code cells unbroken and uses full column width for assistant messages', () => {
    const msg: Message = {
      id: 'msg_bb9_table',
      conversation_id: 'conv_bb9',
      parent_id: null,
      active_child_id: null,
      role: 'assistant',
      content: {
        type: 'text',
        text: '| Operation | Time Complexity | Explanation |\n| --- | --- | --- |\n| `get(key)` | $O(1)$ | Hash map lookup |\n| `put(key, value)` | $O(1)$ | Updates or inserts |',
      },
      model: 'gemma4:12b',
      tier: 'Local',
      tokens_input: 10,
      tokens_output: 40,
      cost: null,
      created_at: '2026-12-02T12:00:00Z',
      edited_at: null,
      status: 'delivered',
      metadata: null,
    };

    const { container } = render(
      <SendMessageProvider>
        <MessageBubble message={msg} conversationId="conv_bb9" />
      </SendMessageProvider>,
    );

    const styleEl = container.querySelector('style');
    expect(styleEl?.textContent).toContain('white-space: nowrap');
    expect(styleEl?.textContent).toContain('& th code, & td code');
    expect(styleEl?.textContent).not.toContain('word-break: break-word');

    // Assistant bubble spans the full chat measure rather than shrinking to 85%
    const article = screen.getByRole('article', { name: 'Assistant said' });
    expect(article.className).toContain('w-full');
    expect(article.className).not.toContain('max-w-[85%]');
  });

  it('renders Shiki syntax highlighting inside the code artifact panel', async () => {
    const pythonCode = [
      'import threading',
      'from collections import OrderedDict',
      '',
      'class LRUCache:',
      '    def __init__(self, capacity: int):',
      '        self.capacity = capacity',
      '        self.cache = OrderedDict()',
      '        self.lock = threading.Lock()',
    ].join('\n');

    useArtifactStore.setState({
      artifacts: new Map([
        [
          'art_lru_1',
          {
            id: 'art_lru_1',
            conversationId: 'conv_bb9',
            messageId: 'msg_bb9',
            type: 'code',
            title: 'lru_cache.py',
            language: 'python',
            currentVersion: 1,
            versions: [
              {
                id: 'v1',
                version: 1,
                title: 'lru_cache.py',
                content: pythonCode,
                messageId: 'msg_bb9',
                createdAt: '2026-12-02T12:00:00Z',
              },
            ],
            createdAt: '2026-12-02T12:00:00Z',
            updatedAt: '2026-12-02T12:00:00Z',
          },
        ],
      ]),
      streamingArtifactId: null,
      streamingContent: '',
    });

    const { container } = render(
      <ContentPanelArtifact data={{ artifactId: 'art_lru_1' }} />,
    );

    await waitFor(
      () => {
        const el = screen.getByTestId('highlighted-code');
        expect(el.getAttribute('data-highlighted')).toBe('true');
      },
      { timeout: 10_000 },
    );

    const highlighted = screen.getByTestId('highlighted-code');
    expect(highlighted.getAttribute('data-language')).toBe('python');
    // Shiki emits coloured token spans inside <pre>
    const coloredSpans = container.querySelectorAll('[data-testid="highlighted-code"] span[style*="color"]');
    expect(coloredSpans.length).toBeGreaterThan(5);
  });

  it('widens the default comfortable chat measure beyond the old 680px ceiling', () => {
    const comfortable = CHAT_WIDTHS.find((w) => w.value === DEFAULT_CHAT_WIDTH);
    expect(comfortable).toBeDefined();
    expect(Number.parseInt(comfortable!.measure, 10)).toBeGreaterThanOrEqual(800);

    applyChatWidth(DEFAULT_CHAT_WIDTH);
    expect(document.documentElement.style.getPropertyValue('--chat-measure')).toBe('820px');
  });
});
