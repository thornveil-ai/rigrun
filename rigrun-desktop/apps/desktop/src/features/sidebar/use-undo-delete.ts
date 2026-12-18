// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConversationStore } from '@/stores/conversationStore';
import { useBulkSelectionStore } from './bulkSelectionStore';

// ---------------------------------------------------------------------------
// useUndoDelete
//
// Soft-delete hook with a 5-second undo window. When deleteConversation is
// called, the conversation is immediately hidden from the list but not
// actually removed from the backend until the timeout expires. Calling
// undoDelete within the window cancels the pending deletion. Supports
// multiple concurrent pending deletes.
//
// SIDE-H03: Integrates with bulkSelectionStore to lock IDs during the undo
// window. Prevents stale ID snapshots by:
//   - Locking IDs in bulkSelectionStore when delete starts
//   - Unlocking IDs on undo (restore)
//   - Committing delete and clearing locks on timer expiry
// ---------------------------------------------------------------------------

const UNDO_TIMEOUT_MS = 5_000;

interface PendingDelete {
  conversationId: string;
  title: string;
  timeoutId: ReturnType<typeof setTimeout>;
  createdAt: number;
}

export function useUndoDelete() {
  const deleteConversation = useConversationStore((s) => s.deleteConversation);
  const lockForDelete = useBulkSelectionStore((s) => s.lockForDelete);
  const unlockFromDelete = useBulkSelectionStore((s) => s.unlockFromDelete);
  const commitDeleteInStore = useBulkSelectionStore((s) => s.commitDelete);

  const [pendingDeletes, setPendingDeletes] = useState<
    Omit<PendingDelete, 'timeoutId'>[]
  >([]);
  const pendingRef = useRef<Map<string, PendingDelete>>(new Map());

  // -------------------------------------------------------------------------
  // FINISH.md P3-1894. The backend half of the commit, with NO setState in it.
  //
  // Split out because the unmount path below has to run it AFTER the component
  // is gone, and a commit that also updates React state would be reaching for a
  // component that no longer exists. Two callers, one behaviour.
  // -------------------------------------------------------------------------
  const commitToBackend = useCallback(
    async (conversationId: string) => {
      // SIDE-H03: Commit in bulk selection store (clear locks)
      commitDeleteInStore([conversationId]);
      try {
        await deleteConversation(conversationId);
      } catch {
        // Error captured in conversation store
      }
    },
    [deleteConversation, commitDeleteInStore],
  );

  // The cleanup below runs once, with `[]` deps, so it would close over the
  // FIRST render's callback. A ref keeps it pointed at the current one.
  //
  // ASSIGNED IN AN EFFECT, NOT DURING RENDER. This used to read
  //     commitToBackendRef.current = commitToBackend;
  // at the top level, which `react-hooks/refs` refuses as a crash-class rule
  // rather than a style one: under concurrent rendering React may render a
  // component and then THROW THAT RENDER AWAY, and a ref mutated during
  // render keeps the discarded value -- so the cleanup below could commit a
  // delete using a callback from a render that never happened.
  //
  // No dependency array, so it runs after every COMMITTED render. Effects
  // commit before cleanups run and this one has no cleanup of its own to
  // interleave, so at unmount the ref holds the last real render's callback,
  // which is exactly what P3-1894 requires.
  const commitToBackendRef = useRef(commitToBackend);
  useEffect(() => {
    commitToBackendRef.current = commitToBackend;
  });

  // -------------------------------------------------------------------------
  // FINISH.md P3-1894 -- CLEANUP HONOURS THE USER'S LAST INSTRUCTION.
  //
  // This used to clearTimeout every pending delete and clear the map without
  // committing, so an unmount inside the 5 s window ABANDONED the operation:
  // the row was already hidden locally, the backend never heard, and there was
  // no restore -- the conversation reappeared on the next fetch with no
  // explanation. The user's last instruction was DELETE; the timer exists to
  // offer a reversal, not to make the outcome depend on navigation. An undo
  // that happens because you changed screens is not an undo.
  //
  // NOT CLOSED HERE, and deliberately not faked: closing the WINDOW is not an
  // unmount. A `beforeunload` commit starts a fetch the process may not live
  // to finish, which is a control that reports success without carrying the
  // property. That half needs a durable queue.
  // -------------------------------------------------------------------------
  useEffect(() => {
    return () => {
      const abandoned = Array.from(pendingRef.current.values());
      pendingRef.current.clear();
      for (const pending of abandoned) {
        clearTimeout(pending.timeoutId);
        void commitToBackendRef.current(pending.conversationId);
      }
    };
  }, []);

  const commitDelete = useCallback(
    async (conversationId: string) => {
      pendingRef.current.delete(conversationId);
      setPendingDeletes(
        Array.from(pendingRef.current.values()).map(({ timeoutId, ...rest }) => rest),
      );
      await commitToBackend(conversationId);
    },
    [commitToBackend],
  );

  const softDelete = useCallback(
    (conversationId: string, title: string) => {
      // If already pending, ignore
      if (pendingRef.current.has(conversationId)) return;

      // SIDE-H03: Lock the ID in bulk selection store during undo window
      lockForDelete([conversationId]);

      const timeoutId = setTimeout(() => {
        commitDelete(conversationId);
      }, UNDO_TIMEOUT_MS);

      const entry: PendingDelete = {
        conversationId,
        title,
        timeoutId,
        createdAt: Date.now(),
      };

      pendingRef.current.set(conversationId, entry);
      setPendingDeletes(
        Array.from(pendingRef.current.values()).map(({ timeoutId: _, ...rest }) => rest),
      );
    },
    [commitDelete, lockForDelete],
  );

  const undoDelete = useCallback((conversationId: string) => {
    const pending = pendingRef.current.get(conversationId);
    if (!pending) return;

    clearTimeout(pending.timeoutId);
    pendingRef.current.delete(conversationId);
    setPendingDeletes(
      Array.from(pendingRef.current.values()).map(({ timeoutId: _, ...rest }) => rest),
    );

    // SIDE-H03: Unlock the ID in bulk selection store (restore it)
    unlockFromDelete([conversationId]);
  }, [unlockFromDelete]);

  // ---------------------------------------------------------------------------
  // FINISH.md P3-51 (3). This used to be `useCallback(id =>
  // pendingRef.current.has(id), [])` -- a permanently stable function reading
  // a ref. Nothing about it ever changed identity, and mutating a ref does not
  // schedule a render.
  //
  // ConversationList is wrapped in a bare React.memo, and every other prop it
  // receives across a softDelete is reference-identical (the conversations
  // array is memoised on inputs that did not change). So the shallow compare
  // bailed, the list never re-rendered, `isPendingDelete(conv.id)` was never
  // re-evaluated for the newly-pending id, and the "Deleting..." branch in
  // conversation-item.tsx was dead in practice: measured at t+0.4s and t+2.4s
  // the row looked entirely normal, then vanished at t=5s when the commit
  // landed. The undo window existed and was invisible.
  //
  // Deriving the set from `pendingDeletes` -- the STATE the same three
  // mutators already keep in step with the ref -- gives the callback a new
  // identity exactly when the answer changes, which is the only thing memo can
  // see. The ref stays as the synchronous source for the timeout callbacks.
  // ---------------------------------------------------------------------------
  const pendingIds = useMemo(
    () => new Set(pendingDeletes.map((p) => p.conversationId)),
    [pendingDeletes],
  );
  const isPendingDelete = useCallback(
    (id: string) => pendingIds.has(id),
    [pendingIds],
  );

  return {
    /** Initiate a soft delete with undo window */
    deleteConversation: softDelete,
    /** Cancel a pending delete */
    undoDelete,
    /** Currently pending deletes (for displaying undo toasts) */
    pendingDeletes,
    /** Whether a specific conversation is pending deletion */
    isPendingDelete,
  };
}
