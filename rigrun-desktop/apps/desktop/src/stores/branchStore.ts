// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { apiFetch } from '@/lib/api';
import { registerStoreReset } from '@/lib/store-registry';
import { useConversationStore } from '@/stores/conversationStore';

// ---------------------------------------------------------------------------
// branchStore
//
// The state of a branch SWITCH in flight. One action, one flag.
//
// ---------------------------------------------------------------------------
// FINISH.md P3-28 -- WHAT WAS DELETED HERE, AND WHY
// ---------------------------------------------------------------------------
//
// This store had seven actions and roughly 400 lines of green tests. Six of the
// seven had no caller anywhere in the application:
//
//   loadBranchTree        called only by its own declaration and a test. It
//                         fetched every message in the conversation to rebuild
//                         a tree the conversation store already holds, and
//                         wrote it to `branchTrees`, whose only reader was
//                         BranchTree -- a component that could not render (see
//                         its header). A cache nothing filled, read by a panel
//                         nothing could open.
//   branchTrees /
//   activePaths           the cache itself, plus the LRU (MAX_CACHED_TREES,
//                         touchAccessOrder, evictLRU, accessOrder) that existed
//                         only to bound it. Memory hygiene for data that was
//                         never stored.
//   setActivePath         zero callers.
//   clearBranches         zero callers. `reset()` covers logout.
//   clearInactiveBranches zero callers. It evicted the cache above.
//   createBranch          zero callers -- `useMessageActions` returned a
//                         `branch()` that MessageActionBar does not destructure
//                         -- AND it POSTed to `/messages/:id/branch`, a route
//                         go-server does not register, inside a bare `catch {}`
//                         commented "Branch creation failure is non-critical".
//                         Had anything called it, it would have 404ed in
//                         silence forever.
//
// BranchTree now derives the tree from the conversation store (the array the
// transcript is already rendered from) and fetches the authoritative one from
// `GET /conversations/:id/branches` when it is opened, so none of the above has
// a reader left. What remains is what `BranchNavigator` calls when a person
// clicks ‹ or ›.
//
// STORES-F-V2-01: Provides reset() for centralized logout cleanup.
// ---------------------------------------------------------------------------

interface BranchState {
  /** True while a branch switch is in flight, so the arrows can disable. */
  isNavigating: boolean;

  /**
   * Move one step among the siblings of `messageId`.
   *
   * The server owns the decision: it repoints the parent's `active_child_id`
   * and recomputes the active path, then the conversation is re-fetched so the
   * transcript shows the branch that is now active. There is no local mirror of
   * the path -- a second copy could only ever disagree with the store the
   * transcript renders from.
   */
  navigateBranch: (
    conversationId: string,
    messageId: string,
    direction: -1 | 1,
  ) => Promise<void>;

  // STORES-F-V2-01: Reset action
  reset: () => void;
}

const initialState = {
  isNavigating: false,
};

export const useBranchStore = create<BranchState>((set) => ({
  ...initialState,

  navigateBranch: async (conversationId, messageId, direction) => {
    set({ isNavigating: true });

    try {
      await apiFetch<{ new_active_id: string; active_path: string[] }>(
        `/conversations/${conversationId}/branches/navigate`,
        {
          method: 'POST',
          body: JSON.stringify({
            message_id: messageId,
            direction,
          }),
        },
      );

      set({ isNavigating: false });

      // Re-fetch conversation messages so the UI displays the new active branch
      await useConversationStore.getState().setActiveConversation(conversationId);
    } catch {
      // The server rejected the move (ErrBoundaryReached / ErrNoSiblings) or the
      // request failed. Nothing local was changed optimistically, so there is
      // nothing to roll back: the transcript still shows the branch it showed
      // before, which is still the branch the server has active.
      set({ isNavigating: false });
    }
  },

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    set(initialState);
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('branch', () => useBranchStore.getState().reset());
