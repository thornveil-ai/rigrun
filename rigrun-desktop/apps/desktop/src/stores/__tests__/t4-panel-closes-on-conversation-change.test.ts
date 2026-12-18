// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi } from 'vitest';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw not expected in T4 test');
    }),
  };
});

import { useConversationStore } from '../conversationStore';
import { useContentPanelStore } from '../contentPanelStore';

function makeConv(id: string, title: string) {
  return {
    id,
    title,
    model: 'auto',
    project_id: null,
    pinned: false,
    archived: false,
    message_count: 0,
    total_tokens: 0,
    total_cost: 0,
    created_at: '2026-11-28T10:00:00Z',
    updated_at: '2026-11-28T10:00:00Z',
    classification: 'unclassified',
  };
}

describe('T4: right-hand content panel closes whenever the conversation changes', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    useContentPanelStore.getState().reset();
    useConversationStore.setState({
      conversations: [],
      activeConversationId: 'conv-research-1',
      activeConversation: null,
      messages: [],
      isLoading: false,
      error: null,
    });
  });

  it('closes an open Research Report panel when New Chat calls createConversation', async () => {
    useContentPanelStore.getState().open('report', {
      title: 'SQLite vs PostgreSQL',
      markdown: '# Report',
      sources: [],
    });
    expect(useContentPanelStore.getState().isOpen).toBe(true);
    expect(useContentPanelStore.getState().contentType).toBe('report');

    apiFetchMock.mockResolvedValueOnce(makeConv('conv-new-2', 'New Chat'));
    await useConversationStore.getState().createConversation({ title: 'New Chat', model: 'auto' });

    expect(useConversationStore.getState().activeConversationId).toBe('conv-new-2');
    expect(useContentPanelStore.getState().isOpen).toBe(false);
    expect(useContentPanelStore.getState().contentType).toBeNull();
  });

  it('closes an open Artifact panel when New Chat calls createConversation', async () => {
    useContentPanelStore.getState().open('artifact', { artifactId: 'art_demo_001' });
    expect(useContentPanelStore.getState().isOpen).toBe(true);

    apiFetchMock.mockResolvedValueOnce(makeConv('conv-new-3', 'New Chat'));
    await useConversationStore.getState().createConversation({ title: 'New Chat', model: 'auto' });

    expect(useConversationStore.getState().activeConversationId).toBe('conv-new-3');
    expect(useContentPanelStore.getState().isOpen).toBe(false);
    expect(useContentPanelStore.getState().contentType).toBeNull();
  });

  it('also closes an open Research Report panel when switching to another existing conversation', async () => {
    useContentPanelStore.getState().open('report', {
      title: 'Old Report',
      markdown: '# Old',
      sources: [],
    });

    apiFetchMock.mockResolvedValueOnce({
      conversation: makeConv('conv-other-4', 'Other Chat'),
      messages: [],
      has_more: false,
    });
    await useConversationStore.getState().setActiveConversation('conv-other-4');

    expect(useContentPanelStore.getState().isOpen).toBe(false);
    expect(useContentPanelStore.getState().contentType).toBeNull();
  });
});
