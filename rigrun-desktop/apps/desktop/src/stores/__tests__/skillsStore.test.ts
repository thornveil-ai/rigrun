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

import { useSkillsStore, type Skill } from '../skillsStore';

describe('skillsStore — Zustand store for skills management', () => {
  beforeEach(() => {
    useSkillsStore.getState().reset();
    mockApiFetch.mockReset().mockResolvedValue({});
  });

  describe('initial state', () => {
    it('should start with built-in skills and empty search', () => {
      const state = useSkillsStore.getState();
      // Built-in skills are pre-populated
      expect(Array.isArray(state.skills)).toBe(true);
      expect(state.searchQuery).toBe('');
      expect(state.activeTab).toBe('examples');
      expect(state.expandedSkillId).toBeNull();
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('setSearch', () => {
    it('should update search query', () => {
      useSkillsStore.getState().setSearch('document');
      expect(useSkillsStore.getState().searchQuery).toBe('document');
    });
  });

  describe('setTab', () => {
    it('should switch between tabs', () => {
      useSkillsStore.getState().setTab('examples');
      expect(useSkillsStore.getState().activeTab).toBe('examples');

      useSkillsStore.getState().setTab('yours');
      expect(useSkillsStore.getState().activeTab).toBe('yours');
    });
  });

  describe('setExpandedSkillId', () => {
    it('should set and clear expanded skill', () => {
      useSkillsStore.getState().setExpandedSkillId('skill-1');
      expect(useSkillsStore.getState().expandedSkillId).toBe('skill-1');

      useSkillsStore.getState().setExpandedSkillId(null);
      expect(useSkillsStore.getState().expandedSkillId).toBeNull();
    });
  });

  describe('toggleSkill', () => {
    it('should toggle the enabled state of a skill', () => {
      const skills = useSkillsStore.getState().skills;
      if (skills.length > 0) {
        const first = skills[0];
        const originalEnabled = first.enabled;
        useSkillsStore.getState().toggleSkill(first.id);

        const updated = useSkillsStore.getState().skills.find((s) => s.id === first.id);
        expect(updated?.enabled).toBe(!originalEnabled);
      }
    });
  });

  describe('setSkills', () => {
    it('should replace the skills list', () => {
      const custom: Skill[] = [
        {
          id: 'custom-1',
          name: 'Custom Skill',
          description: 'A test skill',
          body: 'Do the thing',
          enabled: true,
          builtIn: false,
          tags: ['test'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ];
      useSkillsStore.getState().setSkills(custom);

      expect(useSkillsStore.getState().skills).toEqual(custom);
    });
  });

  describe('deleteSkill', () => {
    it('should remove a non-built-in skill by ID', () => {
      // Add a custom skill first (built-in skills cannot be deleted)
      const custom: Skill[] = [
        ...useSkillsStore.getState().skills,
        {
          id: 'custom-delete-test',
          name: 'Delete Me',
          description: 'A deletable skill',
          body: 'body',
          enabled: true,
          builtIn: false,
          tags: [],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ];
      useSkillsStore.getState().setSkills(custom);

      useSkillsStore.getState().deleteSkill('custom-delete-test');
      const remaining = useSkillsStore.getState().skills;
      expect(remaining.find((s) => s.id === 'custom-delete-test')).toBeUndefined();
    });

    it('should not delete built-in skills', () => {
      const skills = useSkillsStore.getState().skills;
      const builtIn = skills.find((s) => s.builtIn);
      if (builtIn) {
        useSkillsStore.getState().deleteSkill(builtIn.id);
        expect(useSkillsStore.getState().skills.find((s) => s.id === builtIn.id)).toBeDefined();
      }
    });
  });

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useSkillsStore.getState().setSearch('test');
      useSkillsStore.getState().setTab('examples');
      useSkillsStore.getState().setExpandedSkillId('s-1');

      useSkillsStore.getState().reset();

      const state = useSkillsStore.getState();
      expect(state.searchQuery).toBe('');
      expect(state.activeTab).toBe('examples');
      expect(state.expandedSkillId).toBeNull();
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });
  });
});
