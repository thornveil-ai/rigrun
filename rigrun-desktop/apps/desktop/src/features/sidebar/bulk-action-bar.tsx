// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useBulkSelectionStore } from './bulkSelectionStore';
import { useConversationStore } from '@/stores/conversationStore';
import { useFolderStore, type Folder } from './folderStore';
import { useToastStore } from '@/stores/toastStore';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// F-59: Concurrency-limited batch execution
// ---------------------------------------------------------------------------

/**
 * Execute an async function on each item with a maximum number of concurrent
 * operations. Prevents overwhelming the backend with unbounded parallelism.
 *
 * FINISH.md P3-51. This used to `await fn(...)` bare inside the worker loop,
 * so ONE rejection ended that worker: with concurrency 5 over 40
 * conversations, a single failure at item 3 silently skipped roughly an
 * eighth of the batch, and `Promise.all` then rejected into a catch block
 * whose entire body was the comment "Errors captured in store". The user saw
 * the selection clear and had no way to learn which conversations had not
 * moved.
 *
 * Now every item is attempted, and the ones that failed come back. The caller
 * has to do something with that list -- the return type is what makes
 * ignoring it a visible choice rather than the default.
 */
async function batchedPromiseAll<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  concurrency = 5,
): Promise<T[]> {
  let index = 0;
  const failed: T[] = [];

  async function worker(): Promise<void> {
    while (index < items.length) {
      const current = index++;
      try {
        await fn(items[current]);
      } catch {
        // Recorded, not swallowed: the caller reports the count. Continuing
        // is the point -- one bad id must not decide the fate of the rest.
        failed.push(items[current]);
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return failed;
}

// ---------------------------------------------------------------------------
// F-60: Pending delete item type for undo support
// ---------------------------------------------------------------------------

interface PendingBulkDelete {
  ids: string[];
  timer: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// BulkActionBar
//
// Floating action bar shown at the bottom of the sidebar when bulk
// selection mode is active and items are selected. Displays the selected
// count and action buttons for: Move to Folder, Archive, Delete, Export.
// Also provides Select All / Deselect All controls.
// ---------------------------------------------------------------------------

interface BulkActionBarProps {
  /** All conversation IDs currently visible in the list (for Select All). */
  allConversationIds: string[];
  /** Callback to open the export dialog with selected IDs. */
  onExport?: (ids: string[]) => void;
}

export const BulkActionBar = React.memo(function BulkActionBar({
  allConversationIds,
  onExport,
}: BulkActionBarProps) {
  const selectedIds = useBulkSelectionStore((s) => s.selectedIds);
  const isSelecting = useBulkSelectionStore((s) => s.isSelecting);
  const selectAll = useBulkSelectionStore((s) => s.selectAll);
  const clearAll = useBulkSelectionStore((s) => s.clearAll);

  // SIDE-H03: Lock/unlock/commit for bulk delete race condition prevention
  const lockForDelete = useBulkSelectionStore((s) => s.lockForDelete);
  const unlockFromDelete = useBulkSelectionStore((s) => s.unlockFromDelete);
  const commitDelete = useBulkSelectionStore((s) => s.commitDelete);

  const updateConversation = useConversationStore((s) => s.updateConversation);
  const deleteConversation = useConversationStore((s) => s.deleteConversation);

  const folders = useFolderStore((s) => s.folders);
  const moveConversationToFolder = useFolderStore((s) => s.moveConversationToFolder);

  const [showFolderMenu, setShowFolderMenu] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  // F-60: Pending bulk delete state for undo support
  const [pendingBulkDelete, setPendingBulkDelete] = useState<PendingBulkDelete | null>(null);
  const pendingDeleteRef = useRef<PendingBulkDelete | null>(null);
  pendingDeleteRef.current = pendingBulkDelete;

  const count = selectedIds.size;
  const { t } = useTranslation('sidebar');
  const addToast = useToastStore((s) => s.addToast);

  // FINISH.md P3-51: a bulk operation that partly failed used to end in an
  // empty catch. This is the one place that turns "some of them did not work"
  // into something the user can read.
  const reportPartialFailure = useCallback(
    (attempted: number, failed: number, operation: string) => {
      if (failed === 0) return;
      addToast(
        failed === attempted ? 'error' : 'warning',
        t('bulk.partialFailure', { failed, attempted, operation }),
        8000,
      );
    },
    [addToast, t],
  );

  const handleSelectAll = useCallback(() => {
    selectAll(allConversationIds);
  }, [selectAll, allConversationIds]);

  const handleDeselectAll = useCallback(() => {
    clearAll();
  }, [clearAll]);

  // F-59: Use batchedPromiseAll with concurrency limit of 5
  const handleMoveToFolder = useCallback(
    async (folder: Folder) => {
      setIsProcessing(true);
      setShowFolderMenu(false);
      try {
        const ids = Array.from(selectedIds);
        const failed = await batchedPromiseAll(
          ids,
          (id) => moveConversationToFolder(id, folder.id),
          5,
        );
        reportPartialFailure(ids.length, failed.length, t('bulk.opMove'));
        clearAll();
      } catch {
        // batchedPromiseAll no longer rejects on a per-item failure, so this
        // arm is now only reachable if the batching itself breaks.
        addToast('error', t('bulk.opFailed', { operation: t('bulk.opMove') }));
      } finally {
        setIsProcessing(false);
      }
    },
    [selectedIds, moveConversationToFolder, clearAll, reportPartialFailure, addToast, t],
  );

  // F-59: Use batchedPromiseAll with concurrency limit of 5
  const handleArchive = useCallback(async () => {
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedIds);
      const failed = await batchedPromiseAll(
        ids,
        (id) => updateConversation(id, { archived: true }),
        5,
      );
      reportPartialFailure(ids.length, failed.length, t('bulk.opArchive'));
      clearAll();
    } catch {
      addToast('error', t('bulk.opFailed', { operation: t('bulk.opArchive') }));
    } finally {
      setIsProcessing(false);
    }
  }, [selectedIds, updateConversation, clearAll, reportPartialFailure, addToast, t]);

  // F-60: Undo mechanism for bulk delete -- items enter a pending queue with
  // a 5-second timeout before actual deletion. Showing an undo snackbar.
  // SIDE-H03: Uses commitDelete to atomically clear locked IDs after deletion.
  const executePendingDelete = useCallback(
    async (ids: string[]) => {
      setIsProcessing(true);
      try {
        const failed = await batchedPromiseAll(ids, (id) => deleteConversation(id), 5);
        reportPartialFailure(ids.length, failed.length, t('bulk.opDelete'));
        // SIDE-H03: Atomically clear selection and unlock deleted IDs for the
        // ones that actually went. The failures are unlocked instead, so they
        // are still there to retry rather than stuck in a delete that never
        // happened.
        const failedSet = new Set(failed);
        const deleted = ids.filter((id) => !failedSet.has(id));
        if (deleted.length > 0) commitDelete(deleted);
        if (failed.length > 0) unlockFromDelete(failed);
      } catch {
        // SIDE-H03: On failure, unlock the IDs so they can be re-selected
        unlockFromDelete(ids);
        addToast('error', t('bulk.opFailed', { operation: t('bulk.opDelete') }));
      } finally {
        setIsProcessing(false);
        setPendingBulkDelete(null);
      }
    },
    [deleteConversation, commitDelete, unlockFromDelete, reportPartialFailure, addToast, t],
  );

  // SIDE-H03: On undo, unlock the IDs so they can be re-selected
  const handleUndoBulkDelete = useCallback(() => {
    const pending = pendingDeleteRef.current;
    if (pending) {
      clearTimeout(pending.timer);
      unlockFromDelete(pending.ids);
      setPendingBulkDelete(null);
    }
  }, [unlockFromDelete]);

  const handleDelete = useCallback(async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }

    // F-60: Instead of immediate delete, queue items with a 5-second undo window
    // SIDE-H03: Snapshot IDs and lock them immediately to prevent stale-snapshot
    // race condition. Locked IDs cannot be toggled/selected while pending.
    const ids = Array.from(selectedIds) as string[];
    setConfirmDelete(false);

    // SIDE-H03: Lock selection during pending delete operation
    lockForDelete(ids);

    const timer = setTimeout(() => {
      executePendingDelete(ids);
    }, 5000);

    setPendingBulkDelete({ ids, timer });
  }, [confirmDelete, selectedIds, executePendingDelete, lockForDelete]);

  const handleExport = useCallback(() => {
    const ids = Array.from(selectedIds) as string[];
    onExport?.(ids);
  }, [selectedIds, onExport]);

  // Clean up pending delete timer on unmount
  // SIDE-H03: Also unlock IDs if component unmounts during undo window
  useEffect(() => {
    return () => {
      const pending = pendingDeleteRef.current;
      if (pending) {
        clearTimeout(pending.timer);
        // Unlock IDs so they are not permanently stuck in locked state
        useBulkSelectionStore.getState().unlockFromDelete(pending.ids);
      }
    };
  }, []);

  // Reset confirm state when selection changes
  React.useEffect(() => {
    setConfirmDelete(false);
    setShowFolderMenu(false);
  }, [count]);

  if (!isSelecting || count === 0) return null;

  const bar = (
    <div
      className="fixed bottom-6 left-1/2 z-[9998] -translate-x-1/2"
      data-testid="bulk-action-bar"
    >
      <div
        className="flex items-center gap-3 rounded-xl px-4 py-3 shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
      >
        {/* Count */}
        <span
          className="text-xs font-medium"
          style={{ color: 'var(--c-text-primary)' }}
        >
          {count} selected
        </span>

        {/* Divider */}
        <div className="h-4" style={{ borderLeft: '1px solid var(--c-border)' }} />

        {/* Select All / Deselect All */}
        <button
          type="button"
          className="text-xs transition-colors focus-visible:outline-none"
          style={{ color: 'var(--c-accent)' }}
          onClick={count === allConversationIds.length ? handleDeselectAll : handleSelectAll}
          onMouseEnter={(e) => {
            e.currentTarget.style.textDecoration = 'underline';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.textDecoration = 'none';
          }}
          data-testid="bulk-select-toggle"
        >
          {count === allConversationIds.length ? 'Deselect All' : 'Select All'}
        </button>

        {/* Divider */}
        <div className="h-4" style={{ borderLeft: '1px solid var(--c-border)' }} />

        {/* Move to Folder */}
        <div className="relative">
          <button
            type="button"
            className="flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors focus-visible:outline-none rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={() => setShowFolderMenu(!showFolderMenu)}
            disabled={isProcessing}
            data-testid="bulk-move-button"
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"
              />
            </svg>
            <span>Move</span>
          </button>

          {/* Folder submenu */}
          {showFolderMenu && folders.length > 0 && (
            <div
              className="absolute bottom-full left-0 mb-1 min-w-[140px] overflow-hidden rounded-lg py-1 shadow-large"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-border)',
              }}
              role="menu"
              aria-label="Select folder"
            >
              {folders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
                  style={{ color: 'var(--c-text-primary)' }}
                  onClick={() => handleMoveToFolder(folder)}
                >
                  <div
                    className="h-2.5 w-2.5 rounded"
                    style={{ backgroundColor: folder.color }}
                  />
                  <span className="truncate">{folder.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Archive */}
        <button
          type="button"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors focus-visible:outline-none rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={handleArchive}
          disabled={isProcessing}
          data-testid="bulk-archive-button"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"
            />
          </svg>
          <span>Archive</span>
        </button>

        {/* Export */}
        <button
          type="button"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors focus-visible:outline-none rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={handleExport}
          disabled={isProcessing}
          data-testid="bulk-export-button"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
            />
          </svg>
          <span>Export</span>
        </button>

        {/* Delete */}
        <button
          type="button"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors focus-visible:outline-none"
          style={{ color: confirmDelete ? 'var(--c-danger)' : 'var(--c-text-secondary)' }}
          onClick={handleDelete}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
            e.currentTarget.style.color = 'var(--c-danger)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'transparent';
            e.currentTarget.style.color = confirmDelete ? 'var(--c-danger)' : 'var(--c-text-secondary)';
          }}
          disabled={isProcessing}
          data-testid="bulk-delete-button"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
            />
          </svg>
          <span>{confirmDelete ? 'Confirm' : 'Delete'}</span>
        </button>

        {/* Divider */}
        <div className="h-4" style={{ borderLeft: '1px solid var(--c-border)' }} />

        {/* Close / Exit selection mode */}
        <button
          type="button"
          className="rounded p-1 transition-colors focus-visible:outline-none"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={handleDeselectAll}
          onMouseEnter={(e) => {
            e.currentTarget.style.color = 'var(--c-text-primary)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = 'var(--c-text-secondary)';
          }}
          aria-label="Exit selection mode"
          title="Exit selection mode"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  );

  // F-60: Undo snackbar for pending bulk delete
  const undoSnackbar = pendingBulkDelete ? (
    <div className="fixed bottom-20 left-1/2 z-[9999] -translate-x-1/2">
      <div
        className="flex items-center gap-3 rounded-lg px-4 py-3 shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
      >
        <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
          Deleting {pendingBulkDelete.ids.length} conversation{pendingBulkDelete.ids.length !== 1 ? 's' : ''}...
        </span>
        <button
          type="button"
          className="text-xs font-medium transition-colors"
          style={{ color: 'var(--c-accent)' }}
          onClick={handleUndoBulkDelete}
          onMouseEnter={(e) => {
            e.currentTarget.style.textDecoration = 'underline';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.textDecoration = 'none';
          }}
        >
          Undo
        </button>
      </div>
    </div>
  ) : null;

  return createPortal(
    <>
      {bar}
      {undoSnackbar}
    </>,
    document.body,
  );
});
