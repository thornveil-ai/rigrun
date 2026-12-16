// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { apiFetch } from '@/lib/api';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// projectStore
//
// Manages project/workspace state. Projects group conversations with shared
// context documents, custom instructions, classification floors, and per-project
// settings. All conversations created while a project is active inherit the
// project_id and receive injected context from the project's documents and
// custom instructions.
//
// IL5: Classification floors prevent conversations from being created below
// the project's minimum classification level.
// ---------------------------------------------------------------------------

// --- Types -----------------------------------------------------------------

export interface ProjectSettings {
  default_model?: string;
  thinking_enabled?: boolean;
  tools_enabled?: boolean;
  max_tokens?: number;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  classification_floor: string;
  custom_instructions: string;
  system_prompt_prefix: string;
  settings: ProjectSettings;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface ProjectDocument {
  id: string;
  project_id: string;
  name: string;
  content: string;
  content_type: string; // "text" | "markdown" | "code"
  size_bytes: number;
  is_embedded: boolean;
  created_at: string;
  updated_at: string;
}

// --- Store -----------------------------------------------------------------

export interface ProjectStore {
  /** Map of project ID to Project. */
  projects: Map<string, Project>;
  /** Currently active project ID (null = no project filter). */
  activeProjectId: string | null;
  /** Map of project_id to its documents. */
  documents: Map<string, ProjectDocument[]>;
  /** Whether projects are currently loading. */
  isLoading: boolean;
  /** Last error message, if any. */
  error: string | null;

  // Project CRUD
  fetchProjects: () => Promise<void>;
  createProject: (data: Partial<Project>) => Promise<Project>;
  updateProject: (id: string, data: Partial<Project>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  archiveProject: (id: string) => Promise<void>;
  /**
   * FINISH.md P3-130(1). `POST /projects/{id}/unarchive` has existed on
   * the server the whole time and had ZERO client callers, so archiving
   * was a one-way trip through the UI: the dashboard filtered archived
   * projects out, nothing listed them, and the data sat on disk
   * unreachable from the app that wrote it.
   */
  unarchiveProject: (id: string) => Promise<void>;
  setActiveProject: (id: string | null) => void;

  // Document management
  fetchDocuments: (projectId: string) => Promise<void>;
  addDocument: (projectId: string, doc: Partial<ProjectDocument>) => Promise<void>;
  updateDocument: (projectId: string, docId: string, data: Partial<ProjectDocument>) => Promise<void>;
  deleteDocument: (projectId: string, docId: string) => Promise<void>;

  // Context assembly
  getProjectContext: (projectId: string) => string;

  // Reset
  reset: () => void;
}

/** localStorage key holding the project the user last had active. */
const ACTIVE_PROJECT_KEY = 'rigrun:activeProjectId';

/**
 * Reads the saved active project, keeping it only if it still exists.
 *
 * Returns null when there is nothing to restore, and clears the key in that
 * case so a deleted project is not re-checked on every fetch.
 */
function restoreActiveProjectId(projects: Map<string, Project>): string | null {
  if (typeof window === 'undefined') return null;
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(ACTIVE_PROJECT_KEY);
  } catch {
    return null; // Restricted context
  }
  if (!saved) return null;
  if (projects.has(saved)) return saved;
  try {
    localStorage.removeItem(ACTIVE_PROJECT_KEY);
  } catch {
    // Restricted context -- ignore
  }
  return null;
}

const initialState = {
  projects: new Map<string, Project>(),
  activeProjectId: null as string | null,
  documents: new Map<string, ProjectDocument[]>(),
  isLoading: false,
  error: null as string | null,
};

// ---------------------------------------------------------------------------
// FINISH.md P3-138 -- the ingestion boundary for a Project.
//
// The defect, in four steps from cold: create a project, leave *System Prompt
// Prefix* empty (its own placeholder says "Optional"), click Manage Context,
// and the entire window is replaced by "Something went wrong / Cannot read
// properties of undefined (reading trim)". Sidebar, conversations, everything.
//
// The chain, verified end to end:
//   - Go tags the field `json:"system_prompt_prefix,omitempty"`
//     (go-server/internal/storage/projects.go:35), so a blank value is OMITTED
//     ENTIRELY from the payload -- the key is absent, not empty, not null.
//   - The TypeScript type declares it NON-OPTIONAL (`system_prompt_prefix:
//     string`), so `tsc` believes it is always present and cannot warn.
//   - `getProjectContext` calls `.trim()` on it, and `undefined.trim()` throws
//     inside render, which the error boundary escalates to a white screen.
//
// The one-character `?.trim()` would stop the throw and leave the class alone.
// This normalizes at the boundary instead, for the same reason
// `sanitizeConversationMeta` exists in conversationStore: there is exactly ONE
// place a Project enters this store's map, and a field repaired there is
// repaired for every reader, including the readers written next year.
//
// FIVE fields on this struct carry `omitempty` against a non-optional TS
// declaration, not one, and the other four were live defects of their own:
//   - `color`      -> `project-card.tsx:108,135,164` interpolates
//                     `${project.color}40`, which renders the CSS colour
//                     "undefined40" -- an invalid value, silently dropped.
//   - `description`-> `create-project-dialog.tsx:100` seeds a controlled input
//                     with it, so editing a description-less project makes
//                     React switch that input from controlled to uncontrolled.
//   - `custom_instructions` -> `.trim()` at :371-372, the same crash as the
//                     prefix, reachable by the same "left it blank" route.
//   - `icon`       -> latent only; `project-card.tsx:92` already coalesces.
// `archived_at` is the pointer form of the same break: `*time.Time,omitempty`
// omits the key when nil, so `archived_at: string | null` arrives `undefined`
// and `!== null` is true.
//
// A wave-wide census found 34 instances of this contract shape across the Go
// server and the hand-written client types. See the report accompanying this
// change; a general gate is scoped there and is deliberately NOT attempted
// here, because a gate landed in the same change as five instance fixes cannot
// be shown to have caught them.
// ---------------------------------------------------------------------------

/**
 * Repair a Project as it arrives from the API.
 *
 * Every field Go can omit is given the zero value its TypeScript type already
 * claims it has. This is NOT a fallback that invents data: `omitempty` omits
 * precisely when the value IS the zero value, so `'' `and `null` here are the
 * server's actual answer being restored, not a guess standing in for a missing
 * one. A field the server genuinely could not supply is still absent.
 */
/**
 * The one thing normalizeProject cannot repair: a response that is not a
 * project at all.
 *
 * P0-294. `id` is the only field with no sensible default -- every other one is
 * filled in below -- so it is the only field worth testing. A guard that
 * enumerated all twelve would drift from the type the day a field is added,
 * and a guard that drifts silently is the defect it was written against.
 */
export function looksLikeProject(v: unknown): v is Project {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'string' &&
    (v as { id: string }).id !== ''
  );
}

export function normalizeProject(raw: Project): Project {
  return {
    ...raw,
    description: raw.description ?? '',
    icon: raw.icon ?? '',
    color: raw.color ?? '',
    custom_instructions: raw.custom_instructions ?? '',
    system_prompt_prefix: raw.system_prompt_prefix ?? '',
    archived_at: raw.archived_at ?? null,
    settings: raw.settings ?? {},
  };
}

export const useProjectStore = create<ProjectStore>((set, get) => ({
  ...initialState,

  // -- Project CRUD -----------------------------------------------------------

  fetchProjects: async () => {
    set({ isLoading: true, error: null });
    try {
      // P3-130(1): ARCHIVED PROJECTS ARE FETCHED TOO.
      //
      // The dashboard filters them out of the main grid and lists them
      // separately; it cannot do either if the store never asked for them.
      // `include_archived` is the server's own parameter and it defaults to
      // false, which is why archiving read as deletion.
      const data = await apiFetch<{ projects: Project[]; total: number } | Project[]>(
        '/projects?include_archived=true',
      );
      // Backend returns {projects: [...], total: N} — unwrap
      const projects: Project[] = Array.isArray(data) ? data : (data.projects ?? []);
      // FIX: Build a fresh map instead of merging into existing, so deleted
      // projects are removed rather than preserved indefinitely.
      const newMap = new Map<string, Project>();
      for (const raw of projects) {
        const project = normalizeProject(raw);
        newMap.set(project.id, project);
      }
      // FINISH.md P3-131: the other half of setActiveProject's write.
      //
      // setActiveProject has always stored `rigrun:activeProjectId` in
      // localStorage and labelled it "for session recovery". NOTHING READ IT.
      // So the active project was forgotten on every restart, and the key
      // accumulated a value whose only effect was to look like a feature.
      //
      // Restoration happens here rather than at store construction because the
      // saved id has to be checked against the projects that actually exist:
      // a project deleted from another window, or by another user of the same
      // machine, would otherwise be restored as an active filter pointing at
      // nothing, and the sidebar would show an empty conversation list with no
      // explanation. If it is gone, the stale key goes with it.
      const restored = restoreActiveProjectId(newMap);
      set({ projects: newMap, isLoading: false, ...(restored ? { activeProjectId: restored } : {}) });
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
    }
  },

  createProject: async (data) => {
    set({ isLoading: true, error: null });
    try {
      const project = normalizeProject(await apiFetch<Project>('/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: data.name ?? 'New Project',
          description: data.description ?? '',
          icon: data.icon ?? 'folder',
          color: data.color ?? '#6366f1',
          classification_floor: (data.classification_floor ?? 'unclassified').toLowerCase(),
          custom_instructions: data.custom_instructions ?? '',
          system_prompt_prefix: data.system_prompt_prefix ?? '',
          settings: data.settings ?? {},
        }),
      }));
      set((state) => {
        const newMap = new Map(state.projects);
        newMap.set(project.id, project);
        return { projects: newMap, isLoading: false };
      });
      return project;
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
      throw err;
    }
  },

  updateProject: async (id, data) => {
    set({ error: null });
    try {
      const project = normalizeProject(
        await apiFetch<Project>(`/projects/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      );
      set((state) => {
        const newMap = new Map(state.projects);
        newMap.set(id, project);
        return { projects: newMap };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  deleteProject: async (id) => {
    set({ error: null });
    try {
      await apiFetch<void>(`/projects/${id}`, { method: 'DELETE' });
      set((state) => {
        const newMap = new Map(state.projects);
        newMap.delete(id);
        // Clear active project if it was the deleted one
        const activeProjectId = state.activeProjectId === id ? null : state.activeProjectId;
        // Remove documents for the deleted project
        const newDocs = new Map(state.documents);
        newDocs.delete(id);
        return { projects: newMap, activeProjectId, documents: newDocs };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  archiveProject: async (id) => {
    set({ error: null });
    try {
      const project = normalizeProject(
        await apiFetch<Project>(`/projects/${id}/archive`, {
          method: 'POST',
        }),
      );
      set((state) => {
        const newMap = new Map(state.projects);
        newMap.set(id, project);
        const activeProjectId = state.activeProjectId === id ? null : state.activeProjectId;
        return { projects: newMap, activeProjectId };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  unarchiveProject: async (id) => {
    set({ error: null });
    try {
      // FINISH.md P0-294, honoured rather than ratcheted past. `apiFetch<T>`
      // is a CAST: it renames `unknown` and the compiler then trusts a server
      // it has never seen. scripts/ratchet-gate.mjs counts the spelling and
      // adding one is forbidden, so the three calls this wave added take the
      // response as `unknown` and NARROW it. That is what the row asks for,
      // and it is why the ceiling did not move.
      const raw = await apiFetch(`/projects/${id}/unarchive`, { method: 'POST' });
      if (!looksLikeProject(raw)) {
        // Deliberately not a sentence: nothing renders this. The dashboard's
        // catch logs it, and a store is the one place in this tree with no
        // `t()` -- a user-facing sentence written here is untranslatable by
        // construction (i18n-gate's .ts half, P3-287).
        throw new Error('unarchive_bad_shape');
      }
      const project = normalizeProject(raw);
      set((state) => {
        const newMap = new Map(state.projects);
        newMap.set(id, project);
        return { projects: newMap };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  setActiveProject: (id) => {
    set({ activeProjectId: id });
    // Persist active project in localStorage for session recovery
    if (typeof window !== 'undefined') {
      try {
        if (id) {
          localStorage.setItem(ACTIVE_PROJECT_KEY, id);
        } else {
          localStorage.removeItem(ACTIVE_PROJECT_KEY);
        }
      } catch {
        // Restricted context -- ignore
      }
    }
  },

  // -- Document management ----------------------------------------------------

  fetchDocuments: async (projectId) => {
    set({ error: null });
    try {
      const data = await apiFetch<{ documents: ProjectDocument[]; total: number } | ProjectDocument[]>(
        `/projects/${projectId}/documents`,
      );
      // Backend returns {documents: [...], total: N} — unwrap
      const docs: ProjectDocument[] = Array.isArray(data) ? data : (data.documents ?? []);
      set((state) => {
        const newDocs = new Map(state.documents);
        newDocs.set(projectId, docs);
        return { documents: newDocs };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  addDocument: async (projectId, doc) => {
    set({ error: null });
    try {
      const created = await apiFetch<ProjectDocument>(`/projects/${projectId}/documents`, {
        method: 'POST',
        body: JSON.stringify({
          name: doc.name ?? 'Untitled',
          content: doc.content ?? '',
          content_type: doc.content_type ?? 'text',
        }),
      });
      set((state) => {
        const newDocs = new Map(state.documents);
        const existing = newDocs.get(projectId) ?? [];
        newDocs.set(projectId, [...existing, created]);
        return { documents: newDocs };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  updateDocument: async (projectId, docId, data) => {
    set({ error: null });
    try {
      const updated = await apiFetch<ProjectDocument>(
        `/projects/${projectId}/documents/${docId}`,
        { method: 'PUT', body: JSON.stringify(data) },
      );
      set((state) => {
        const newDocs = new Map(state.documents);
        const existing = newDocs.get(projectId) ?? [];
        newDocs.set(
          projectId,
          existing.map((d) => (d.id === docId ? updated : d)),
        );
        return { documents: newDocs };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  deleteDocument: async (projectId, docId) => {
    set({ error: null });
    try {
      await apiFetch<void>(`/projects/${projectId}/documents/${docId}`, {
        method: 'DELETE',
      });
      set((state) => {
        const newDocs = new Map(state.documents);
        const existing = newDocs.get(projectId) ?? [];
        newDocs.set(
          projectId,
          existing.filter((d) => d.id !== docId),
        );
        return { documents: newDocs };
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  // -- Context assembly -------------------------------------------------------

  getProjectContext: (projectId) => {
    const state = get();
    const project = state.projects.get(projectId);
    if (!project) return '';

    const parts: string[] = [];

    // System prompt prefix
    if (project.system_prompt_prefix.trim()) {
      parts.push(project.system_prompt_prefix.trim());
    }

    // Custom instructions
    if (project.custom_instructions.trim()) {
      parts.push(`## Project Instructions\n${project.custom_instructions.trim()}`);
    }

    // Context documents
    const docs = state.documents.get(projectId) ?? [];
    if (docs.length > 0) {
      parts.push('## Project Context Documents');
      for (const doc of docs) {
        const langTag = doc.content_type === 'code' ? doc.name.split('.').pop() ?? '' : '';
        if (doc.content_type === 'code' && langTag) {
          parts.push(`### ${doc.name}\n\`\`\`${langTag}\n${doc.content}\n\`\`\``);
        } else {
          parts.push(`### ${doc.name}\n${doc.content}`);
        }
      }
    }

    return parts.join('\n\n');
  },

  // -- Reset ------------------------------------------------------------------

  reset: () => {
    // FIX: Also clear persisted localStorage entry to prevent the previous
    // user's active project from being restored after logout/login.
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(ACTIVE_PROJECT_KEY);
      } catch {
        // Restricted context — ignore
      }
    }
    set({
      projects: new Map<string, Project>(),
      activeProjectId: null,
      documents: new Map<string, ProjectDocument[]>(),
      isLoading: false,
      error: null,
    });
  },
}));

// Self-register for global store reset (logout, etc.)
registerStoreReset('project', () => useProjectStore.getState().reset());
