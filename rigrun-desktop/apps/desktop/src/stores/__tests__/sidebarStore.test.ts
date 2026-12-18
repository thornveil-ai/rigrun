// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

vi.mock('@/lib/secure-storage', () => ({
  getSecureStorage: vi.fn().mockReturnValue({
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  }),
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
  // P3-114: the store bootstraps SecureStorage at module load now -- the
  // caller initSecureStorage() never had. A mock without it makes this whole
  // file fail to collect.
  bootstrapSecureStorage: vi.fn().mockResolvedValue({ available: true }),
}));

import { useSidebarStore } from '../sidebarStore';

describe('sidebarStore — Zustand store for sidebar UI state', () => {
  beforeEach(() => {
    useSidebarStore.getState().reset();
  });

  describe('initial state', () => {
    it('should start with default width and not collapsed', () => {
      const state = useSidebarStore.getState();
      expect(state.width).toBeGreaterThanOrEqual(200);
      expect(state.isCollapsed).toBe(false);
      expect(state.searchQuery).toBe('');
      expect(state.focusedIndex).toBe(-1);
      expect(state.settingsOpen).toBe(false);
    });
  });

  describe('setWidth', () => {
    it('should update the sidebar width', () => {
      useSidebarStore.getState().setWidth(320);
      expect(useSidebarStore.getState().width).toBe(320);
    });
  });

  describe('collapse / expand', () => {
    it('should toggle collapsed state', () => {
      useSidebarStore.getState().toggleCollapsed();
      expect(useSidebarStore.getState().isCollapsed).toBe(true);

      useSidebarStore.getState().toggleCollapsed();
      expect(useSidebarStore.getState().isCollapsed).toBe(false);
    });
  });

  describe('search', () => {
    it('should set search query', () => {
      useSidebarStore.getState().setSearchQuery('test');
      expect(useSidebarStore.getState().searchQuery).toBe('test');
    });
  });

  describe('focusedIndex', () => {
    it('should set focused index', () => {
      useSidebarStore.getState().setFocusedIndex(3);
      expect(useSidebarStore.getState().focusedIndex).toBe(3);
    });
  });

  describe('settings dialog', () => {
    it('should open settings with specific tab', () => {
      useSidebarStore.getState().openSettings('models');
      const state = useSidebarStore.getState();
      expect(state.settingsOpen).toBe(true);
      expect(state.settingsTab).toBe('models');
    });

    it('should close settings', () => {
      useSidebarStore.getState().openSettings('general');
      useSidebarStore.getState().closeSettings();
      expect(useSidebarStore.getState().settingsOpen).toBe(false);
    });
  });

  describe('sort preferences', () => {
    it('should set sort field and derive direction', () => {
      // setSortBy('title') sets sortDirection to 'asc' (sensible default for title)
      useSidebarStore.getState().setSortBy('title');
      expect(useSidebarStore.getState().sortBy).toBe('title');
      expect(useSidebarStore.getState().sortDirection).toBe('asc');
    });

    it('should toggle direction when same field is selected again', () => {
      // Default is sortBy='updated', sortDirection='desc'.
      // First call with same field toggles desc→asc.
      useSidebarStore.getState().setSortBy('updated');
      expect(useSidebarStore.getState().sortDirection).toBe('asc');

      // Selecting the same field again toggles asc→desc.
      useSidebarStore.getState().setSortBy('updated');
      expect(useSidebarStore.getState().sortDirection).toBe('desc');
    });
  });

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useSidebarStore.getState().setSearchQuery('test');
      useSidebarStore.getState().openSettings('models');
      useSidebarStore.getState().setFocusedIndex(5);

      useSidebarStore.getState().reset();

      const state = useSidebarStore.getState();
      expect(state.searchQuery).toBe('');
      expect(state.settingsOpen).toBe(false);
      expect(state.focusedIndex).toBe(-1);
    });
  });
});
