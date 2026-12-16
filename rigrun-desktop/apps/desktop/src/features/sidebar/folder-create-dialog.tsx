// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useFolderStore, FOLDER_COLORS, type FolderColor } from './folderStore';
import { validateFolderName } from '@rigrun/shared/sanitize';

// ---------------------------------------------------------------------------
// FolderCreateDialog
//
// shadcn/ui-style Dialog for creating a new folder. Provides a name input,
// optional parent folder select dropdown, and a color picker with 6 preset
// colors. Built with inline styles matching the warm dark theme.
// ---------------------------------------------------------------------------

interface FolderCreateDialogProps {
  isOpen: boolean;
  defaultParentId?: string | null;
  onClose: () => void;
}

export const FolderCreateDialog = React.memo(function FolderCreateDialog({
  isOpen,
  defaultParentId = null,
  onClose,
}: FolderCreateDialogProps) {
  const folders = useFolderStore((s) => s.folders);
  const createFolder = useFolderStore((s) => s.createFolder);
  const getDepth = useFolderStore((s) => s.getDepth);

  const dialogRef = useRef<HTMLDivElement>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  const [name, setName] = useState('');
  const [parentId, setParentId] = useState<string | null>(defaultParentId);
  const [color, setColor] = useState<FolderColor>(FOLDER_COLORS[0]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset form when dialog opens
  React.useEffect(() => {
    if (isOpen) {
      setName('');
      setParentId(defaultParentId);
      setColor(FOLDER_COLORS[0]);
      setError(null);
      setIsSubmitting(false);
    }
  }, [isOpen, defaultParentId]);

  // Available parent folders (only those with depth < 2 to enforce max 3 levels)
  const availableParents = useMemo(
    () => folders.filter((f) => getDepth(f.id) < 2),
    [folders, getDepth],
  );

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = name.trim();

      // SIDE-H02 FIX: Validate folder name with strict rules —
      // alphanumeric + spaces/hyphens/underscores only, max 50 chars,
      // reject reserved names and path separators.
      const validation = validateFolderName(trimmed);
      if (!validation.valid) {
        setError(validation.error ?? 'Invalid folder name');
        return;
      }

      setIsSubmitting(true);
      setError(null);

      try {
        await createFolder({
          name: trimmed,
          parent_id: parentId,
          color,
        });
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to create folder');
      } finally {
        setIsSubmitting(false);
      }
    },
    [name, parentId, color, createFolder, onClose],
  );

  // P3-148: Escape used to be a React `onKeyDown` on the overlay div, so it
  // only worked while focus was still inside that subtree. Click anything the
  // dialog itself does not focus -- the preview pane, a heading, the backdrop --
  // and focus moves to `body`, the event never reaches the div, and Escape
  // silently stops closing the dialog. Dismissal is bound at the document now
  // and gated to the topmost modal layer, so it works from anywhere without
  // stealing the key from a dialog stacked above this one.
  useModalEscape(isOpen, onClose, modalLayer);

  if (!isOpen) return null;

  const dialog = (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.6)' }}
        onClick={onClose}
      />

      {/* Dialog */}
      <div
        ref={dialogRef}
        className="relative z-10 w-full max-w-md rounded-xl p-6 shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
        role="dialog"
        aria-label="Create folder"
        aria-modal="true"
        data-testid="folder-create-dialog"
      >
        {/* Title */}
        <h2
          className="mb-4 text-base font-semibold"
          style={{ color: 'var(--c-text-primary)' }}
        >
          Create Folder
        </h2>

        <form onSubmit={handleSubmit}>
          {/* Name input */}
          <div className="mb-4">
            <label
              className="mb-1 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="folder-name"
            >
              Name
            </label>
            <input
              id="folder-name"
              type="text"
              className="w-full rounded-lg px-3 py-2 text-sm outline-none transition-colors focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
              }}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Folder"
              maxLength={50}
              autoFocus
              data-testid="folder-name-input"
            />
          </div>

          {/* Parent folder select */}
          <div className="mb-4">
            <label
              className="mb-1 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="folder-parent"
            >
              Parent Folder (optional)
            </label>
            <select
              id="folder-parent"
              className="w-full rounded-lg px-3 py-2 text-sm outline-none transition-colors focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
              }}
              value={parentId ?? ''}
              onChange={(e) => setParentId(e.target.value || null)}
              data-testid="folder-parent-select"
            >
              <option value="">No parent (root level)</option>
              {availableParents.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </div>

          {/* Color picker */}
          <div className="mb-6">
            <span
              className="mb-2 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              Color
            </span>
            <div className="flex gap-2" data-testid="folder-color-picker">
              {FOLDER_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="h-7 w-7 rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2"
                  style={{
                    backgroundColor: c,
                    outline: c === color ? '2px solid var(--c-text-primary)' : 'none',
                    outlineOffset: '2px',
                  }}
                  onClick={() => setColor(c)}
                  aria-label={`Select color ${c}`}
                  aria-pressed={c === color}
                />
              ))}
            </div>
          </div>

          {/* Error message */}
          {error && (
            <p
              className="mb-4 text-xs"
              style={{ color: 'var(--c-danger)' }}
              role="alert"
            >
              {error}
            </p>
          )}

          {/* Actions */}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
              style={{
                color: 'var(--c-text-secondary)',
                border: '1px solid var(--c-border)',
              }}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
              style={{
                backgroundColor: 'var(--c-accent)',
                color: 'var(--c-bg-primary)',
                opacity: isSubmitting ? 0.6 : 1,
              }}
              disabled={isSubmitting}
              onMouseEnter={(e) => {
                if (!isSubmitting) {
                  e.currentTarget.style.backgroundColor = 'var(--c-accent-hover)';
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--c-accent)';
              }}
              data-testid="folder-create-submit"
            >
              {isSubmitting ? 'Creating...' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
});
