// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// bulkSelectionStore
//
// Zustand store for bulk selection mode. Tracks a Set of selected
// conversation IDs and provides toggle/selectAll/clearAll operations.
// When isSelecting is true, conversation items show checkboxes.
//
// SIDE-H03: Locks selection during pending delete operations. While an
// undo timer is active, items in pendingDeleteIds cannot be re-selected.
// On undo, they are restored; on timer expiry, the delete is committed.
//
// STORES-F-V2-01: Provides reset() for centralized logout cleanup.
// ---------------------------------------------------------------------------

export interface BulkSelectionStore {
  // State
  selectedIds: Set<string>;
  isSelecting: boolean;
  /** SIDE-H03: IDs pending deletion during undo window */
  pendingDeleteIds: Set<string>;
  /** SIDE-H03: IDs locked from selection (pending or deleting) */
  lockedIds: Set<string>;

  // Actions
  toggle: (id: string) => void;
  select: (id: string) => void;
  deselect: (id: string) => void;
  selectAll: (ids: string[]) => void;
  clearAll: () => void;
  setSelecting: (selecting: boolean) => void;
  toggleSelecting: () => void;

  // SIDE-H03: Bulk delete with lock
  lockForDelete: (ids: string[]) => void;
  unlockFromDelete: (ids: string[]) => void;
  commitDelete: (ids: string[]) => void;

  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const initialState = {
  selectedIds: new Set<string>(),
  isSelecting: false,
  pendingDeleteIds: new Set<string>(),
  lockedIds: new Set<string>(),
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useBulkSelectionStore = create<BulkSelectionStore>((set, get) => ({
  ...initialState,

  toggle: (id) =>
    set((state) => {
      // SIDE-H03: Prevent toggling locked items
      if (state.lockedIds.has(id)) return state;

      const next = new Set(state.selectedIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return {
        selectedIds: next,
        // Auto-enter selection mode when toggling
        isSelecting: next.size > 0 ? true : state.isSelecting,
      };
    }),

  select: (id) =>
    set((state) => {
      // SIDE-H03: Prevent selecting locked items
      if (state.lockedIds.has(id)) return state;

      const next = new Set(state.selectedIds);
      next.add(id);
      return { selectedIds: next, isSelecting: true };
    }),

  deselect: (id) =>
    set((state) => {
      const next = new Set(state.selectedIds);
      next.delete(id);
      return { selectedIds: next };
    }),

  selectAll: (ids) =>
    set((state) => {
      // SIDE-H03: Filter out locked IDs
      const unlocked = ids.filter((id) => !state.lockedIds.has(id));
      return {
        selectedIds: new Set(unlocked),
        isSelecting: unlocked.length > 0,
      };
    }),

  clearAll: () =>
    set(() => ({
      selectedIds: new Set<string>(),
      isSelecting: false,
    })),

  setSelecting: (selecting) =>
    set((state) => ({
      isSelecting: selecting,
      // Clear selection when exiting selection mode
      selectedIds: selecting ? state.selectedIds : new Set<string>(),
    })),

  toggleSelecting: () =>
    set((state) => ({
      isSelecting: !state.isSelecting,
      selectedIds: state.isSelecting ? new Set<string>() : state.selectedIds,
    })),

  // SIDE-H03: Lock IDs during undo window
  lockForDelete: (ids) =>
    set((state) => {
      const newPending = new Set(state.pendingDeleteIds);
      const newLocked = new Set(state.lockedIds);
      const newSelected = new Set(state.selectedIds);

      for (const id of ids) {
        newPending.add(id);
        newLocked.add(id);
        newSelected.delete(id); // Remove from selection
      }

      return {
        pendingDeleteIds: newPending,
        lockedIds: newLocked,
        selectedIds: newSelected,
      };
    }),

  // SIDE-H03: Unlock IDs on undo (restore them)
  unlockFromDelete: (ids) =>
    set((state) => {
      const newPending = new Set(state.pendingDeleteIds);
      const newLocked = new Set(state.lockedIds);

      for (const id of ids) {
        newPending.delete(id);
        newLocked.delete(id);
      }

      return {
        pendingDeleteIds: newPending,
        lockedIds: newLocked,
      };
    }),

  // SIDE-H03: Commit delete -- remove from all tracking sets
  commitDelete: (ids) =>
    set((state) => {
      const newPending = new Set(state.pendingDeleteIds);
      const newLocked = new Set(state.lockedIds);
      const newSelected = new Set(state.selectedIds);

      for (const id of ids) {
        newPending.delete(id);
        newLocked.delete(id);
        newSelected.delete(id);
      }

      return {
        pendingDeleteIds: newPending,
        lockedIds: newLocked,
        selectedIds: newSelected,
      };
    }),

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    set({
      selectedIds: new Set<string>(),
      isSelecting: false,
      pendingDeleteIds: new Set<string>(),
      lockedIds: new Set<string>(),
    });
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('bulkSelection', () => useBulkSelectionStore.getState().reset());
