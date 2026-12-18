// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

import {
  buildProvisionalTitle,
  applyProvisionalTitleIfUntouched,
  generateAutoTitle,
} from '@/hooks/useSendMessage';
import { useConversationStore } from '@/stores/conversationStore';

function seedConversation(id: string, title: string) {
  const conv = {
    id,
    title,
    model: 'local/gemma4:12b',
    preview: '',
    project_id: null,
    pinned: false,
    archived: false,
    message_count: 0,
    total_tokens: 0,
    total_cost: 0,
    created_at: '2026-12-02T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
  };
  useConversationStore.setState({
    conversations: [conv],
    activeConversationId: id,
    activeConversation: { ...conv, root_id: null, project_id: null } as never,
    messages: [],
  });
}

describe('BB8 — immediate provisional chat title from opening words of user question', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/conversations/') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { title?: string };
        return {
          id: path.split('/').pop(),
          title: body.title ?? 'New conversation',
          model: 'local/gemma4:12b',
          pinned: false,
          archived: false,
          message_count: 1,
          total_tokens: 0,
          total_cost: 0,
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:01Z',
        };
      }
      return {};
    });
    useConversationStore.getState().reset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    useConversationStore.getState().reset();
  });

  it('derives clean word-boundary provisional titles from short and long questions', () => {
    expect(buildProvisionalTitle('Explain RSA key generation')).toBe(
      'Explain RSA key generation',
    );

    const longQuestion =
      'Write a thread-safe Python LRU cache class with O(1) get and put operations and a benchmark table';
    const provisional = buildProvisionalTitle(longQuestion);
    expect(provisional.endsWith('\u2026')).toBe(true);
    expect(provisional.length).toBeLessThanOrEqual(57);
    // Must break on a word boundary (not mid-word)
    const withoutEllipsis = provisional.slice(0, -1);
    expect(longQuestion.slice(withoutEllipsis.length)).toMatch(/^\s/);
    expect(provisional.startsWith('Write a thread-safe Python LRU cache')).toBe(true);
  });

  it('sets the provisional title synchronously on an untouched conversation and allows generateAutoTitle to refine it', async () => {
    seedConversation('conv_bb8_1', 'New conversation');

    const provisional = applyProvisionalTitleIfUntouched(
      'conv_bb8_1',
      'Compare SQLite WAL mode vs PostgreSQL for a local desktop assistant',
    );
    expect(provisional).toBeTruthy();
    // Synchronous update: visible in sidebar and active header immediately (no wait for LLM)
    expect(useConversationStore.getState().activeConversation?.title).toBe(provisional);
    expect(useConversationStore.getState().conversations[0].title).toBe(provisional);

    // Refined LLM title replaces the provisional title once ready
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'SQLite WAL vs PostgreSQL' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as typeof fetch;

    await generateAutoTitle(
      'conv_bb8_1',
      'Compare SQLite WAL mode vs PostgreSQL for a local desktop assistant',
      'SQLite WAL mode offers single-file simplicity...',
      'http://localhost:8787',
      null,
      'local/gemma4:12b',
    );

    expect(useConversationStore.getState().conversations[0].title).toBe(
      'SQLite WAL vs PostgreSQL',
    );
  });

  it('does NOT overwrite a conversation title the user manually renamed', async () => {
    seedConversation('conv_bb8_2', 'New conversation');

    applyProvisionalTitleIfUntouched('conv_bb8_2', 'Explain RSA key generation');
    // User manually renames while answer is streaming
    useConversationStore.setState((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === 'conv_bb8_2' ? { ...c, title: 'My Crypto Notes' } : c,
      ),
      activeConversation: s.activeConversation
        ? { ...s.activeConversation, title: 'My Crypto Notes' }
        : null,
    }));

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'RSA Cryptography Primer' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as typeof fetch;

    await generateAutoTitle(
      'conv_bb8_2',
      'Explain RSA key generation',
      'RSA chooses two primes p and q...',
      'http://localhost:8787',
      null,
      'local/gemma4:12b',
    );

    expect(useConversationStore.getState().conversations[0].title).toBe('My Crypto Notes');
  });
});
