// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const apiFetch = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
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

const TAX_NOTES = {
  id: 'c1',
  title: 'Tax notes',
  model: 'auto',
  preview: 'deductions',
  message_count: 2,
  total_tokens: 0,
  total_cost: 0,
  archived: false,
  pinned: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
};

describe('B45 — an archived chat can be found again', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/conversations/c1' && init?.method === 'PATCH') {
        return { ...TAX_NOTES, archived: true };
      }
      if (path.startsWith('/conversations?limit=100&include_archived=true')) {
        return { items: [{ ...TAX_NOTES, archived: true }], total: 1 };
      }
      return { items: [], results: [] };
    });

    useConversationStore.setState({
      conversations: [TAX_NOTES],
      activeConversationId: null,
    } as never);
    useSidebarStore.setState({ isCollapsed: false, searchQuery: '' });
    useFolderStore.setState({ selectedFolderId: null });
  });

  afterEach(() => {
    cleanup();
    useConversationStore.setState({ conversations: [] } as never);
  });

  it('archiving says where the chat went and the Archived section lists it', async () => {
    render(<Sidebar />);

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Tax notes' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Archive' }));

    await waitFor(() => {
      expect(screen.getByText(/Archived “Tax notes”/)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));

    await waitFor(() => {
      expect(screen.getByText('Tax notes')).toBeTruthy();
    });
  });
});
