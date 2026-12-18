// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn().mockResolvedValue({}),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    getFileApiBase: () => 'http://127.0.0.1:8787/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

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

import { useMemoryProfileStore } from '../memoryProfileStore';

describe('memoryProfileStore — Zustand store for user memory profile', () => {
  beforeEach(() => {
    useMemoryProfileStore.getState().reset();
    mockApiFetch.mockReset().mockResolvedValue({});
  });

  describe('initial state', () => {
    it('should start with default empty sections', () => {
      const state = useMemoryProfileStore.getState();
      expect(state.sections.length).toBeGreaterThan(0);
      expect(state.sections.every((s) => s.content === '')).toBe(true);
      expect(state.isEditing).toBe(false);
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
      expect(state.lastFetched).toBeNull();
    });

    it('should have exactly 4 default sections with correct keys', () => {
      const keys = useMemoryProfileStore.getState().sections.map((s) => s.key);
      expect(keys).toEqual(['work_context', 'personal_context', 'top_of_mind', 'communication_style']);
    });

    it('should have non-empty labels and placeholders for all sections', () => {
      const state = useMemoryProfileStore.getState();
      for (const section of state.sections) {
        expect(section.label.length).toBeGreaterThan(0);
        expect(section.placeholder.length).toBeGreaterThan(0);
      }
    });
  });

  describe('updateSection', () => {
    it('should update a specific section content', () => {
      useMemoryProfileStore.getState().updateSection('work_context', 'I am a software engineer');

      const section = useMemoryProfileStore.getState().sections.find((s) => s.key === 'work_context');
      expect(section?.content).toBe('I am a software engineer');
    });

    it('should not modify other sections when updating one', () => {
      useMemoryProfileStore.getState().updateSection('work_context', 'Engineer');

      const personal = useMemoryProfileStore.getState().sections.find((s) => s.key === 'personal_context');
      expect(personal?.content).toBe('');
    });

    it('should fire API sync call with correct body', () => {
      useMemoryProfileStore.getState().updateSection('top_of_mind', 'Writing tests');

      expect(mockApiFetch).toHaveBeenCalledWith('/memory/profile', expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ sections: { top_of_mind: 'Writing tests' } }),
      }));
    });

    it('should preserve label and placeholder after content update', () => {
      useMemoryProfileStore.getState().updateSection('work_context', 'New content');

      const section = useMemoryProfileStore.getState().sections.find((s) => s.key === 'work_context');
      expect(section?.label).toBe('Work context');
      expect(section?.placeholder).toBeTruthy();
    });
  });

  describe('setEditing', () => {
    it('should toggle editing state', () => {
      useMemoryProfileStore.getState().setEditing(true);
      expect(useMemoryProfileStore.getState().isEditing).toBe(true);

      useMemoryProfileStore.getState().setEditing(false);
      expect(useMemoryProfileStore.getState().isEditing).toBe(false);
    });
  });

  describe('fetchProfile', () => {
    it('should merge API response into default sections', async () => {
      mockApiFetch.mockResolvedValueOnce({
        sections: { work_context: 'ML Engineer', top_of_mind: 'Building AI tools' },
        last_updated: '2026-01-01T00:00:00Z',
      });

      await useMemoryProfileStore.getState().fetchProfile();

      const state = useMemoryProfileStore.getState();
      const work = state.sections.find((s) => s.key === 'work_context');
      const top = state.sections.find((s) => s.key === 'top_of_mind');
      expect(work?.content).toBe('ML Engineer');
      expect(top?.content).toBe('Building AI tools');
      expect(state.loading).toBe(false);
    });

    it('should set error on fetch failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Network error'));

      await useMemoryProfileStore.getState().fetchProfile();

      expect(useMemoryProfileStore.getState().error).toBeTruthy();
      expect(useMemoryProfileStore.getState().loading).toBe(false);
    });

    it('should set lastFetched timestamp on success', async () => {
      mockApiFetch.mockResolvedValueOnce({
        sections: { work_context: 'Test' },
        last_updated: '2026-01-01T00:00:00Z',
      });

      const before = Date.now();
      await useMemoryProfileStore.getState().fetchProfile();
      const after = Date.now();

      const lastFetched = useMemoryProfileStore.getState().lastFetched;
      expect(lastFetched).toBeGreaterThanOrEqual(before);
      expect(lastFetched).toBeLessThanOrEqual(after);
    });

    it('should default missing sections to empty content', async () => {
      mockApiFetch.mockResolvedValueOnce({
        sections: { work_context: 'Only this' },
        last_updated: '2026-01-01T00:00:00Z',
      });

      await useMemoryProfileStore.getState().fetchProfile();

      const personal = useMemoryProfileStore.getState().sections.find((s) => s.key === 'personal_context');
      expect(personal?.content).toBe('');
    });

    it('should set loading to true during fetch', async () => {
      let capturedLoading = false;
      mockApiFetch.mockImplementationOnce(() => {
        capturedLoading = useMemoryProfileStore.getState().loading;
        return Promise.resolve({ sections: {}, last_updated: '' });
      });

      await useMemoryProfileStore.getState().fetchProfile();

      expect(capturedLoading).toBe(true);
      expect(useMemoryProfileStore.getState().loading).toBe(false);
    });

    it('should set error message from non-Error objects', async () => {
      mockApiFetch.mockRejectedValueOnce('plain string error');

      await useMemoryProfileStore.getState().fetchProfile();

      expect(useMemoryProfileStore.getState().error).toBe('Failed to fetch memory profile');
    });
  });

  describe('resetProfile', () => {
    it('should delete via API and reset sections to defaults', async () => {
      mockApiFetch.mockResolvedValueOnce(undefined);

      useMemoryProfileStore.getState().updateSection('work_context', 'Will be cleared');
      await useMemoryProfileStore.getState().resetProfile();

      const state = useMemoryProfileStore.getState();
      expect(state.sections.every((s) => s.content === '')).toBe(true);
      expect(state.loading).toBe(false);
      expect(mockApiFetch).toHaveBeenCalledWith('/memory/profile', expect.objectContaining({
        method: 'DELETE',
      }));
    });

    it('should set error on resetProfile failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Delete failed'));

      await useMemoryProfileStore.getState().resetProfile();

      expect(useMemoryProfileStore.getState().error).toBe('Delete failed');
      expect(useMemoryProfileStore.getState().loading).toBe(false);
    });

    it('should set generic error for non-Error reset failures', async () => {
      mockApiFetch.mockRejectedValueOnce('string error');

      await useMemoryProfileStore.getState().resetProfile();

      expect(useMemoryProfileStore.getState().error).toBe('Failed to reset memory profile');
    });
  });

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useMemoryProfileStore.getState().updateSection('work_context', 'Data');
      useMemoryProfileStore.getState().setEditing(true);

      useMemoryProfileStore.getState().reset();

      const state = useMemoryProfileStore.getState();
      expect(state.sections.every((s) => s.content === '')).toBe(true);
      expect(state.isEditing).toBe(false);
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });

    it('should clear lastFetched on reset', () => {
      useMemoryProfileStore.setState({ lastFetched: Date.now() });
      useMemoryProfileStore.getState().reset();
      expect(useMemoryProfileStore.getState().lastFetched).toBeNull();
    });
  });
});
