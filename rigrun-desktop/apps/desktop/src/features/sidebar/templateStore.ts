// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { apiFetch, getFileApiBase } from '@/lib/api';
import { sanitizeTextInput } from '@rigrun/shared/sanitize';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// templateStore
//
// Zustand store for conversation templates. Templates store a title,
// description, system prompt, and tags. Users can create conversations
// from templates to bootstrap common workflows.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Template {
  id: string;
  title: string;
  description: string;
  system_prompt: string;
  tags: string[];
  /**
   * P3-147: the setup the template carries forward.
   *
   * A template made with "Use as Template" used to carry NOTHING of the
   * conversation it came from — its whole system prompt was the sentence "You
   * are a helpful assistant. This template was created from the conversation
   * X", no model, no marking — so using it produced an unrelated, unmarked
   * conversation. Both are optional: a template written by hand in the editor
   * legitimately has neither, and the conversation then falls back to `auto`
   * and the account's default classification.
   */
  model?: string;
  classification?: string;
  created_at: string;
  updated_at: string;
}

export interface CreateTemplateRequest {
  title: string;
  description: string;
  system_prompt: string;
  tags?: string[];
  model?: string;
  classification?: string;
}

export interface UpdateTemplateRequest {
  title?: string;
  description?: string;
  system_prompt?: string;
  tags?: string[];
  model?: string;
  classification?: string;
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

export interface TemplateStore {
  // State
  templates: Template[];
  isLoading: boolean;
  error: string | null;
  searchQuery: string;

  // Filtered view
  filteredTemplates: () => Template[];

  // CRUD
  fetchTemplates: () => Promise<void>;
  createTemplate: (req: CreateTemplateRequest) => Promise<Template>;
  updateTemplate: (id: string, req: UpdateTemplateRequest) => Promise<void>;
  deleteTemplate: (id: string) => Promise<void>;

  // UI actions
  setSearchQuery: (query: string) => void;

  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// ---------------------------------------------------------------------------
// CHAT-H02 FIX: Sanitize template fields at ingestion boundary to prevent
// stored XSS via control chars, bidi overrides, null bytes.
// ---------------------------------------------------------------------------

function sanitizeTemplate(t: Template): Template {
  return {
    ...t,
    title: sanitizeTextInput(t.title),
    description: sanitizeTextInput(t.description),
    system_prompt: sanitizeTextInput(t.system_prompt),
    // `?? []` because a template with no tags comes back with the field absent
    // (omitempty), and .map on undefined throws inside the store's own
    // sanitiser — which would empty the picker rather than show one bad row.
    tags: (t.tags ?? []).map(sanitizeTextInput),
    ...(t.model ? { model: sanitizeTextInput(t.model) } : {}),
    ...(t.classification ? { classification: sanitizeTextInput(t.classification) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

export const useTemplateStore = create<TemplateStore>((set, get) => ({
  // Initial state
  templates: [],
  isLoading: false,
  error: null,
  searchQuery: '',

  // Filtered view
  filteredTemplates: () => {
    const { templates, searchQuery } = get();
    if (!searchQuery.trim()) return templates;
    const q = searchQuery.toLowerCase();
    return templates.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q) ||
        (t.tags ?? []).some((tag) => tag.toLowerCase().includes(q)),
    );
  },

  // -- CRUD ----------------------------------------------------------------

  fetchTemplates: async () => {
    set({ isLoading: true, error: null });
    try {
      const result = await apiFetch<{ templates: Template[] }>('/templates', {
        baseUrl: getFileApiBase(),
      });
      // CHAT-H02: Sanitize at ingestion
      set({ templates: (result.templates ?? []).map(sanitizeTemplate), isLoading: false });
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
    }
  },

  createTemplate: async (req) => {
    set({ isLoading: true, error: null });
    try {
      const rawTemplate = await apiFetch<Template>('/templates', {
        method: 'POST',
        body: JSON.stringify(req),
        baseUrl: getFileApiBase(),
      });
      // CHAT-H02: Sanitize at ingestion
      const template = sanitizeTemplate(rawTemplate);
      set((state) => ({
        templates: [...state.templates, template],
        isLoading: false,
      }));
      return template;
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
      throw err;
    }
  },

  updateTemplate: async (id, req) => {
    set({ error: null });
    try {
      const rawTemplate = await apiFetch<Template>(`/templates/${id}`, {
        method: 'PUT',
        body: JSON.stringify(req),
        baseUrl: getFileApiBase(),
      });
      // CHAT-H02: Sanitize at ingestion
      const template = sanitizeTemplate(rawTemplate);
      set((state) => ({
        templates: state.templates.map((t) => (t.id === id ? template : t)),
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  deleteTemplate: async (id) => {
    set({ error: null });
    try {
      await apiFetch<void>(`/templates/${id}`, { method: 'DELETE', baseUrl: getFileApiBase() });
      set((state) => ({
        templates: state.templates.filter((t) => t.id !== id),
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  // -- UI ------------------------------------------------------------------

  setSearchQuery: (query) => set({ searchQuery: query }),

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    set({
      templates: [],
      isLoading: false,
      error: null,
      searchQuery: '',
    });
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('template', () => useTemplateStore.getState().reset());
