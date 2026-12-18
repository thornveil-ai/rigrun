// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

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

describe('BB2 — collapsed sidebar hides Archived header and renders one Settings gear', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ items: [], results: [], paranoid_mode: false });
    useConversationStore.setState({
      conversations: [],
      activeConversationId: null,
      isLoading: false,
    } as never);
    useFolderStore.setState({ selectedFolderId: null });
    useSidebarStore.setState({
      isCollapsed: true,
      searchQuery: '',
      settingsOpen: false,
      settingsTab: 'general',
    });
  });

  afterEach(() => {
    cleanup();
    useSidebarStore.setState({
      isCollapsed: false,
      settingsOpen: false,
    });
  });

  it('hides the Archived header and shows exactly one Settings gear when collapsed', () => {
    render(<Sidebar />);

    expect(screen.queryByRole('button', { name: /archived/i })).toBeNull();
    expect(screen.queryByText(/archived/i)).toBeNull();

    const settingsButtons = screen.getAllByRole('button', { name: /^settings$/i });
    expect(settingsButtons).toHaveLength(1);

    fireEvent.click(settingsButtons[0]);
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
  });

  it('shows the Archived section and still renders one Settings gear when expanded', () => {
    useSidebarStore.setState({ isCollapsed: false });
    render(<Sidebar />);

    expect(screen.getByRole('button', { name: /archived/i })).toBeTruthy();
    const settingsButtons = screen.getAllByRole('button', { name: /^settings$/i });
    expect(settingsButtons).toHaveLength(1);
  });
});
