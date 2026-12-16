// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// customStylesStore
//
// User-created response style presets. Built-in presets live in
// style-presets.ts; this store manages only custom ones.
// ---------------------------------------------------------------------------

export interface CustomStyle {
  id: string;
  label: string;
  description: string;
  fragment: string;
  createdAt: string;
  updatedAt: string;
}

interface CustomStylesState {
  styles: CustomStyle[];
  showEditor: boolean;
  editingId: string | null;
}

interface CustomStylesActions {
  addStyle: (data: { label: string; description: string; fragment: string }) => void;
  updateStyle: (id: string, data: { label: string; description: string; fragment: string }) => void;
  removeStyle: (id: string) => void;
  setShowEditor: (show: boolean, editingId?: string | null) => void;
  reset: () => void;
}

function generateStyleId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return 'style_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const initialState: CustomStylesState = {
  styles: [],
  showEditor: false,
  editingId: null,
};

export const useCustomStylesStore = create<CustomStylesState & CustomStylesActions>()(
  persist(
    (set) => ({
      ...initialState,

      addStyle: (data) =>
        set((state) => ({
          styles: [
            ...state.styles,
            {
              id: generateStyleId(),
              label: data.label,
              description: data.description,
              fragment: data.fragment,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
          showEditor: false,
          editingId: null,
        })),

      updateStyle: (id, data) =>
        set((state) => ({
          styles: state.styles.map((s) =>
            s.id === id
              ? { ...s, ...data, updatedAt: new Date().toISOString() }
              : s,
          ),
          showEditor: false,
          editingId: null,
        })),

      removeStyle: (id) =>
        set((state) => ({
          styles: state.styles.filter((s) => s.id !== id),
        })),

      setShowEditor: (show, editingId = null) =>
        set({ showEditor: show, editingId }),

      reset: () => set(initialState),
    }),
    {
      // NOTE(T-46): Uses rigrun: key prefix for consistency with other stores.
      // Persists to plain localStorage — acceptable because custom style presets
      // contain no sensitive data. SecureStorage migration is not required here.
      name: 'rigrun:custom-styles',
      partialize: (state) => ({
        styles: state.styles,
      }),
    },
  ),
);

// Self-register for global store reset
registerStoreReset('customStyles', () => useCustomStylesStore.getState().reset());
