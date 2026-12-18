// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch, getFileApiBase } from '@/lib/api';

// ---------------------------------------------------------------------------
// memoryProfileStore
//
// Manages the user's memory profile: persistent context sections that the AI
// uses to personalize responses. Syncs with Go backend at /v1/memory/profile,
// with localStorage as cache.
// ---------------------------------------------------------------------------

export interface MemorySection {
  key: string;
  label: string;
  placeholder: string;
  content: string;
}

interface MemoryProfileState {
  sections: MemorySection[];
  isEditing: boolean;
  loading: boolean;
  error: string | null;
  lastFetched: number | null;
}

interface MemoryProfileActions {
  fetchProfile: () => Promise<void>;
  updateSection: (key: string, content: string) => void;
  resetProfile: () => Promise<void>;
  setEditing: (editing: boolean) => void;
  reset: () => void;
}

// ---------------------------------------------------------------------------
// API response type (matches Go backend)
// ---------------------------------------------------------------------------

interface MemoryProfileApiResponse {
  sections: Record<string, string>;
  last_updated: string;
}

// ---------------------------------------------------------------------------
// Default sections (fallback and source of labels/placeholders)
// ---------------------------------------------------------------------------

const DEFAULT_SECTIONS: MemorySection[] = [
  { key: 'work_context', label: 'Work context', placeholder: 'What do you do for work?', content: '' },
  { key: 'personal_context', label: 'Personal context', placeholder: 'What are your interests and hobbies?', content: '' },
  { key: 'top_of_mind', label: 'Top of mind', placeholder: 'What are you working on right now?', content: '' },
  { key: 'communication_style', label: 'Communication style', placeholder: 'How should the AI communicate with you?', content: '' },
];

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const initialState: MemoryProfileState = {
  sections: DEFAULT_SECTIONS,
  isEditing: false,
  loading: false,
  error: null,
  lastFetched: null,
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useMemoryProfileStore = create<MemoryProfileState & MemoryProfileActions>()(
  persist(
    (set, get) => ({
      ...initialState,

      // -------------------------------------------------------------------
      // fetchProfile — sync with Go backend, merge into default sections
      // -------------------------------------------------------------------
      fetchProfile: async () => {
        set({ loading: true, error: null });
        try {
          const data = await apiFetch<MemoryProfileApiResponse>(
            '/memory/profile',
            { baseUrl: getFileApiBase() },
          );

          // Merge API sections into defaults, preserving labels/placeholders
          const merged = DEFAULT_SECTIONS.map((section) => ({
            ...section,
            content: data.sections[section.key] ?? '',
          }));

          set({
            sections: merged,
            loading: false,
            lastFetched: Date.now(),
          });
        } catch (err) {
          // Backend unavailable — keep cached state, clear loading
          set({
            loading: false,
            error: err instanceof Error ? err.message : 'Failed to fetch memory profile',
          });
        }
      },

      // -------------------------------------------------------------------
      // updateSection — optimistic update + API sync
      // -------------------------------------------------------------------
      updateSection: (key, content) => {
        // Save pre-update content for revert (not whole array — avoids overwriting
        // concurrent edits to other keys)
        const prevContent = get().sections.find((s) => s.key === key)?.content ?? '';

        // Optimistic update
        set((state) => ({
          sections: state.sections.map((s) =>
            s.key === key ? { ...s, content } : s,
          ),
        }));

        // Fire-and-forget API sync
        apiFetch<void>('/memory/profile', {
          baseUrl: getFileApiBase(),
          method: 'PUT',
          body: JSON.stringify({ sections: { [key]: content } }),
        }).catch(() => {
          // Revert only the specific key, preserving concurrent edits to other keys
          set((state) => ({
            sections: state.sections.map((s) =>
              s.key === key ? { ...s, content: prevContent } : s,
            ),
          }));
        });
      },

      // -------------------------------------------------------------------
      // resetProfile — delete via API, then reset to defaults
      // -------------------------------------------------------------------
      resetProfile: async () => {
        set({ loading: true, error: null });
        try {
          await apiFetch<void>('/memory/profile', {
            baseUrl: getFileApiBase(),
            method: 'DELETE',
          });
          set({
            sections: DEFAULT_SECTIONS,
            loading: false,
            lastFetched: Date.now(),
          });
        } catch (err) {
          set({
            loading: false,
            error: err instanceof Error ? err.message : 'Failed to reset memory profile',
          });
        }
      },

      setEditing: (editing) => set({ isEditing: editing }),

      reset: () => set(initialState),
    }),
    {
      name: 'rigrun:memoryProfile',
      partialize: (state) => ({
        sections: state.sections,
      }),
    },
  ),
);

// Self-register for global store reset
registerStoreReset('memoryProfile', () => useMemoryProfileStore.getState().reset());
