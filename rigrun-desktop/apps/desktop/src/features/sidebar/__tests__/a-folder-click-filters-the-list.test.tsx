// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ items: [], results: [] })),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: (i: number) => number }) => {
    let start = 0;
    const items = Array.from({ length: count }, (_, index) => {
      const size = estimateSize(index);
      const row = { index, key: index, start, size, end: start + size, lane: 0 };
      start += size;
      return row;
    });
    return {
      getVirtualItems: () => items,
      getTotalSize: () => start,
      scrollToIndex: () => {},
      measureElement: () => {},
    };
  },
}));

import { Sidebar } from '@/features/sidebar/sidebar';
import { useConversationStore } from '@/stores/conversationStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useFolderStore } from '@/features/sidebar/folderStore';

const ROWS = [
  {
    id: 'c1',
    title: 'Mars rover',
    folder_id: 'f1',
    message_count: 1,
    archived: false,
    pinned: false,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
  },
  {
    id: 'c2',
    title: 'Tax notes',
    folder_id: null,
    message_count: 1,
    archived: false,
    pinned: false,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
];

describe('B44 — clicking a folder filters the conversation list', () => {
  beforeEach(() => {
    useConversationStore.setState({
      conversations: ROWS,
      activeConversationId: null,
    } as never);
    useSidebarStore.setState({ isCollapsed: false, searchQuery: '' });
    useFolderStore.setState({ selectedFolderId: null });
  });

  afterEach(() => {
    cleanup();
    useConversationStore.setState({ conversations: [] } as never);
    useFolderStore.setState({ selectedFolderId: null });
  });

  it("shows only the selected folder's chats, and all of them after All Conversations", () => {
    render(<Sidebar />);
    expect(screen.getByText('Mars rover')).toBeTruthy();
    expect(screen.getByText('Tax notes')).toBeTruthy();

    act(() => {
      useFolderStore.getState().setSelectedFolder('f1');
    });
    expect(screen.getByText('Mars rover')).toBeTruthy();
    expect(screen.queryByText('Tax notes')).toBeNull();

    act(() => {
      useFolderStore.getState().setSelectedFolder(null);
    });
    expect(screen.getByText('Mars rover')).toBeTruthy();
    expect(screen.getByText('Tax notes')).toBeTruthy();
  });
});
