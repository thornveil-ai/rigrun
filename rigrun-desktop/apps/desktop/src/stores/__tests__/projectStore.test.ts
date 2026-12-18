// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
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

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

import {
  useProjectStore,
  type Project,
  type ProjectDocument,
} from '../projectStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'Test Project',
    description: 'A test project',
    icon: 'folder',
    color: '#6366f1',
    classification_floor: 'UNCLASSIFIED',
    custom_instructions: '',
    system_prompt_prefix: '',
    settings: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    archived_at: null,
    ...overrides,
  };
}

function makeDoc(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  return {
    id: 'doc-1',
    project_id: 'proj-1',
    name: 'readme.md',
    content: '# Hello',
    content_type: 'markdown',
    size_bytes: 7,
    is_embedded: false,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('projectStore — Zustand store for project/workspace state', () => {
  beforeEach(() => {
    useProjectStore.getState().reset();
    mockApiFetch.mockReset();
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with empty projects, no active project, and not loading', () => {
      const state = useProjectStore.getState();
      expect(state.projects.size).toBe(0);
      expect(state.activeProjectId).toBeNull();
      expect(state.documents.size).toBe(0);
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // fetchProjects
  // --------------------------------------------------------------------------

  describe('fetchProjects', () => {
    it('should populate projects map from API response', async () => {
      const p1 = makeProject({ id: 'proj-1' });
      const p2 = makeProject({ id: 'proj-2', name: 'Second Project' });
      mockApiFetch.mockResolvedValueOnce([p1, p2]);

      await useProjectStore.getState().fetchProjects();

      const state = useProjectStore.getState();
      expect(state.projects.size).toBe(2);
      expect(state.projects.get('proj-1')?.name).toBe('Test Project');
      expect(state.projects.get('proj-2')?.name).toBe('Second Project');
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });

    it('should set error on fetch failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Network error'));

      await useProjectStore.getState().fetchProjects();

      const state = useProjectStore.getState();
      expect(state.error).toBe('Network error');
      expect(state.isLoading).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // createProject
  // --------------------------------------------------------------------------

  describe('createProject', () => {
    it('should add created project to the map and return it', async () => {
      const created = makeProject({ id: 'proj-new', name: 'Created' });
      mockApiFetch.mockResolvedValueOnce(created);

      const result = await useProjectStore.getState().createProject({ name: 'Created' });

      expect(result.id).toBe('proj-new');
      expect(useProjectStore.getState().projects.get('proj-new')?.name).toBe('Created');
      expect(useProjectStore.getState().isLoading).toBe(false);
    });

    it('should set error and re-throw on creation failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Create failed'));

      await expect(
        useProjectStore.getState().createProject({ name: 'Bad' }),
      ).rejects.toThrow('Create failed');

      expect(useProjectStore.getState().error).toBe('Create failed');
    });
  });

  // --------------------------------------------------------------------------
  // updateProject
  // --------------------------------------------------------------------------

  describe('updateProject', () => {
    it('should update an existing project in the map', async () => {
      // Seed the store
      const original = makeProject({ id: 'proj-1', name: 'Original' });
      useProjectStore.setState({
        projects: new Map([['proj-1', original]]),
      });

      const updated = makeProject({ id: 'proj-1', name: 'Updated' });
      mockApiFetch.mockResolvedValueOnce(updated);

      await useProjectStore.getState().updateProject('proj-1', { name: 'Updated' });

      expect(useProjectStore.getState().projects.get('proj-1')?.name).toBe('Updated');
    });
  });

  // --------------------------------------------------------------------------
  // deleteProject
  // --------------------------------------------------------------------------

  describe('deleteProject', () => {
    it('should remove project from map and clear activeProjectId if it was active', async () => {
      const p = makeProject({ id: 'proj-del' });
      useProjectStore.setState({
        projects: new Map([['proj-del', p]]),
        activeProjectId: 'proj-del',
        documents: new Map([['proj-del', [makeDoc({ project_id: 'proj-del' })]]]),
      });
      mockApiFetch.mockResolvedValueOnce(undefined);

      await useProjectStore.getState().deleteProject('proj-del');

      const state = useProjectStore.getState();
      expect(state.projects.has('proj-del')).toBe(false);
      expect(state.activeProjectId).toBeNull();
      expect(state.documents.has('proj-del')).toBe(false);
    });

    it('should not clear activeProjectId if a different project is active', async () => {
      const p1 = makeProject({ id: 'proj-1' });
      const p2 = makeProject({ id: 'proj-2' });
      useProjectStore.setState({
        projects: new Map([['proj-1', p1], ['proj-2', p2]]),
        activeProjectId: 'proj-2',
      });
      mockApiFetch.mockResolvedValueOnce(undefined);

      await useProjectStore.getState().deleteProject('proj-1');

      expect(useProjectStore.getState().activeProjectId).toBe('proj-2');
    });
  });

  // --------------------------------------------------------------------------
  // setActiveProject
  // --------------------------------------------------------------------------

  describe('setActiveProject', () => {
    it('should set the active project ID', () => {
      useProjectStore.getState().setActiveProject('proj-1');
      expect(useProjectStore.getState().activeProjectId).toBe('proj-1');
    });

    it('should clear the active project when null is passed', () => {
      useProjectStore.getState().setActiveProject('proj-1');
      useProjectStore.getState().setActiveProject(null);
      expect(useProjectStore.getState().activeProjectId).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // Document management
  // --------------------------------------------------------------------------

  describe('document management', () => {
    it('addDocument should append a document to a project', async () => {
      const doc = makeDoc({ id: 'doc-new', project_id: 'proj-1' });
      mockApiFetch.mockResolvedValueOnce(doc);

      await useProjectStore.getState().addDocument('proj-1', { name: 'readme.md' });

      const docs = useProjectStore.getState().documents.get('proj-1');
      expect(docs).toHaveLength(1);
      expect(docs?.[0].id).toBe('doc-new');
    });

    it('deleteDocument should remove a document from a project', async () => {
      const doc1 = makeDoc({ id: 'doc-1' });
      const doc2 = makeDoc({ id: 'doc-2', name: 'other.md' });
      useProjectStore.setState({
        documents: new Map([['proj-1', [doc1, doc2]]]),
      });
      mockApiFetch.mockResolvedValueOnce(undefined);

      await useProjectStore.getState().deleteDocument('proj-1', 'doc-1');

      const docs = useProjectStore.getState().documents.get('proj-1');
      expect(docs).toHaveLength(1);
      expect(docs?.[0].id).toBe('doc-2');
    });
  });

  // --------------------------------------------------------------------------
  // getProjectContext
  // --------------------------------------------------------------------------

  describe('getProjectContext', () => {
    it('should return empty string for unknown project', () => {
      const ctx = useProjectStore.getState().getProjectContext('nonexistent');
      expect(ctx).toBe('');
    });

    it('should assemble context from system prompt, instructions, and documents', () => {
      const project = makeProject({
        id: 'proj-ctx',
        system_prompt_prefix: 'You are a helpful assistant.',
        custom_instructions: 'Always respond in markdown.',
      });
      const docs = [
        makeDoc({ id: 'doc-1', name: 'data.txt', content: 'Some data', content_type: 'text' }),
      ];
      useProjectStore.setState({
        projects: new Map([['proj-ctx', project]]),
        documents: new Map([['proj-ctx', docs]]),
      });

      const ctx = useProjectStore.getState().getProjectContext('proj-ctx');
      expect(ctx).toContain('You are a helpful assistant.');
      expect(ctx).toContain('## Project Instructions');
      expect(ctx).toContain('Always respond in markdown.');
      expect(ctx).toContain('## Project Context Documents');
      expect(ctx).toContain('### data.txt');
      expect(ctx).toContain('Some data');
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      // Populate with some data
      useProjectStore.setState({
        projects: new Map([['proj-1', makeProject()]]),
        activeProjectId: 'proj-1',
        isLoading: true,
        error: 'some error',
      });

      useProjectStore.getState().reset();

      const state = useProjectStore.getState();
      expect(state.projects.size).toBe(0);
      expect(state.activeProjectId).toBeNull();
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });
  });
  // --------------------------------------------------------------------------
  // FINISH.md P3-131 — the active project survives a restart
  //
  // setActiveProject wrote `rigrun:activeProjectId` to localStorage and called
  // it "session recovery". Nothing read it, so the active project was
  // forgotten on every restart and the key was a value with no effect.
  // --------------------------------------------------------------------------

  describe('active project restoration', () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it('restores the saved active project when it still exists', async () => {
      useProjectStore.getState().setActiveProject('proj-1');
      expect(localStorage.getItem('rigrun:activeProjectId')).toBe('proj-1');

      // The restart: a fresh store with nothing in memory.
      useProjectStore.getState().reset();
      localStorage.setItem('rigrun:activeProjectId', 'proj-1');
      expect(useProjectStore.getState().activeProjectId).toBeNull();

      mockApiFetch.mockResolvedValueOnce({ projects: [makeProject()], total: 1 });
      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().activeProjectId).toBe('proj-1');
    });

    it('does not restore a project that no longer exists, and clears the stale key', async () => {
      localStorage.setItem('rigrun:activeProjectId', 'proj-deleted');

      mockApiFetch.mockResolvedValueOnce({ projects: [makeProject()], total: 1 });
      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().activeProjectId).toBeNull();
      expect(localStorage.getItem('rigrun:activeProjectId')).toBeNull();
    });

    it('leaves the active project alone when nothing was saved', async () => {
      mockApiFetch.mockResolvedValueOnce({ projects: [makeProject()], total: 1 });
      await useProjectStore.getState().fetchProjects();

      expect(useProjectStore.getState().activeProjectId).toBeNull();
    });
  });

});
