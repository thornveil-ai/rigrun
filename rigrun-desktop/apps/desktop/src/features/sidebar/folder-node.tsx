// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, useState, useEffect } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { useFolderStore, type FolderTreeNode, type FolderColor } from './folderStore';
import {
  FolderContextMenu,
  type FolderContextMenuAction,
} from './folder-context-menu';
import { validateFolderName } from '@rigrun/shared/sanitize';

// ---------------------------------------------------------------------------
// FolderNode
//
// Individual folder item in the folder tree. Displays the folder name with
// a colored indicator, conversation count, and expand/collapse chevron.
// Supports inline rename on double-click, right-click context menu, and
// serves as a dnd-kit drop target for conversations.
// ---------------------------------------------------------------------------

interface FolderNodeProps {
  node: FolderTreeNode;
  isExpanded: boolean;
  isSelected: boolean;
  /** Roving tabindex: 0 for the focused item, -1 for others. */
  tabIndex?: 0 | -1;
  onToggleExpand: (id: string) => void;
  onSelect: (id: string) => void;
}

const MAX_DEPTH = 3;

export const FolderNode = React.memo(function FolderNode({
  node,
  isExpanded,
  isSelected,
  tabIndex: rovingTabIndex = -1,
  onToggleExpand,
  onSelect,
}: FolderNodeProps) {
  const updateFolder = useFolderStore((s) => s.updateFolder);
  const deleteFolder = useFolderStore((s) => s.deleteFolder);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(node.name);
  const [isHovered, setIsHovered] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // BUG FIX: Track whether Enter/save was pressed so blur doesn't cancel a committed rename.
  const savedRef = useRef(false);

  // dnd-kit droppable
  const { isOver, setNodeRef: setDropRef } = useDroppable({
    id: `folder-${node.id}`,
    data: {
      type: 'folder',
      folderId: node.id,
    },
  });

  // Focus the rename input when entering rename mode
  useEffect(() => {
    if (isRenaming && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [isRenaming]);

  const handleClick = useCallback(() => {
    onSelect(node.id);
  }, [node.id, onSelect]);

  const handleDoubleClick = useCallback(() => {
    savedRef.current = false;
    setRenameValue(node.name);
    setIsRenaming(true);
  }, [node.name]);

  const handleChevronClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onToggleExpand(node.id);
    },
    [node.id, onToggleExpand],
  );

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setMenuPos({ x: e.clientX, y: e.clientY });
  }, []);

  const handleCloseMenu = useCallback(() => {
    setMenuPos(null);
  }, []);

  // SIDE-H02 FIX: Track rename validation errors
  const [renameError, setRenameError] = useState<string | null>(null);

  const handleRenameSubmit = useCallback(() => {
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === node.name) {
      setIsRenaming(false);
      setRenameError(null);
      return;
    }

    // SIDE-H02 FIX: Validate folder name with strict rules —
    // alphanumeric + spaces/hyphens/underscores only, max 50 chars,
    // reject reserved names and path separators.
    const validation = validateFolderName(trimmed);
    if (!validation.valid) {
      setRenameError(validation.error ?? 'Invalid folder name');
      return;
    }

    setRenameError(null);
    updateFolder(node.id, { name: trimmed }).catch((e) => console.warn('Failed to rename folder:', e));
    setIsRenaming(false);
  }, [renameValue, node.id, node.name, updateFolder]);

  const handleRenameKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        savedRef.current = true;
        handleRenameSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setIsRenaming(false);
        setRenameValue(node.name);
      }
    },
    [handleRenameSubmit, node.name],
  );

  const handleContextAction = useCallback(
    (action: FolderContextMenuAction) => {
      switch (action.type) {
        case 'rename':
          savedRef.current = false;
          setRenameValue(node.name);
          setIsRenaming(true);
          break;
        case 'change-color':
          if (action.color && /^#[0-9A-Fa-f]{6}$/.test(action.color)) {
            updateFolder(node.id, { color: action.color }).catch((e) => console.warn('Failed to change folder color:', e));
          }
          break;
        case 'create-subfolder':
          // This will be handled by the parent creating a folder dialog
          // with parent_id pre-set
          onSelect(node.id);
          // Dispatch a custom event that the folder tree listens for
          window.dispatchEvent(
            new CustomEvent('rigrun:create-subfolder', {
              detail: { parentId: node.id },
            }),
          );
          break;
        case 'delete':
          deleteFolder(node.id).catch((e) => console.warn('Failed to delete folder:', e));
          break;
      }
    },
    [node.id, node.name, updateFolder, deleteFolder, onSelect],
  );

  const hasChildren = node.children.length > 0;
  const canCreateSubfolder = node.depth < MAX_DEPTH - 1;
  const indent = node.depth * 16;

  const bgColor = isSelected
    ? 'var(--c-bg-hover)'
    : isOver
      ? 'var(--c-border)'
      : 'transparent';

  return (
    <>
      <div
        ref={setDropRef}
        className="group relative flex cursor-pointer items-center gap-1.5 transition-colors"
        style={{
          backgroundColor: bgColor,
          paddingLeft: `${12 + indent}px`,
          paddingRight: '12px',
          paddingTop: '4px',
          paddingBottom: '4px',
          borderLeft: isOver ? `2px solid ${node.color}` : '2px solid transparent',
        }}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        role="treeitem"
        tabIndex={rovingTabIndex}
        aria-expanded={hasChildren ? isExpanded : undefined}
        aria-selected={isSelected}
        data-folder-id={node.id}
        data-testid={`folder-node-${node.id}`}
      >
        {/* Expand/collapse chevron */}
        <button
          type="button"
          className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded transition-colors"
          style={{
            color: 'var(--c-text-secondary)',
            visibility: hasChildren ? 'visible' : 'hidden',
          }}
          onClick={handleChevronClick}
          tabIndex={-1}
          aria-label={isExpanded ? 'Collapse folder' : 'Expand folder'}
        >
          <svg
            className={`h-3 w-3 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
        </button>

        {/* Folder color indicator */}
        <div
          className="h-3 w-3 flex-shrink-0 rounded"
          style={{ backgroundColor: node.color }}
          aria-hidden="true"
        />

        {/* Name or rename input */}
        {isRenaming ? (
          <div className="min-w-0 flex-1 flex flex-col">
            <input
              ref={renameInputRef}
              type="text"
              className="min-w-0 w-full rounded px-1 py-0 text-xs outline-none"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: renameError ? '1px solid var(--c-danger)' : '1px solid var(--c-accent)',
              }}
              value={renameValue}
              onChange={(e) => {
                setRenameValue(e.target.value);
                setRenameError(null);
              }}
              onBlur={() => {
                // BUG FIX: Only cancel if Enter/save was NOT pressed.
                // Pressing Enter triggers blur, which would undo the save.
                if (!savedRef.current) {
                  setIsRenaming(false);
                  setRenameValue(node.name);
                  setRenameError(null);
                }
              }}
              onKeyDown={handleRenameKeyDown}
              maxLength={50}
              data-testid="folder-rename-input"
            />
            {renameError && (
              <span
                className="text-xs mt-0.5"
                style={{ color: 'var(--c-danger)', fontSize: '0.5625rem' }}
                role="alert"
              >
                {renameError}
              </span>
            )}
          </div>
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium"
            style={{ color: 'var(--c-text-primary)' }}
            title={node.name}
          >
            {node.name}
          </span>
        )}

        {/* Conversation count badge */}
        {node.conversation_count > 0 && !isRenaming && (
          <span
            className="flex-shrink-0 text-xs"
            style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
          >
            {node.conversation_count}
          </span>
        )}

        {/* Drag handle (visible on hover) */}
        {isHovered && !isRenaming && (
          <div
            className="absolute right-2 flex-shrink-0 cursor-grab"
            style={{ color: 'var(--c-text-secondary)' }}
            aria-label="Drag folder"
          >
            <svg className="h-3 w-3" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="9" cy="5" r="1.5" />
              <circle cx="15" cy="5" r="1.5" />
              <circle cx="9" cy="12" r="1.5" />
              <circle cx="15" cy="12" r="1.5" />
              <circle cx="9" cy="19" r="1.5" />
              <circle cx="15" cy="19" r="1.5" />
            </svg>
          </div>
        )}
      </div>

      {/* Context menu */}
      {menuPos && (
        <FolderContextMenu
          folderId={node.id}
          folderName={node.name}
          conversationCount={node.conversation_count}
          currentColor={node.color}
          canCreateSubfolder={canCreateSubfolder}
          position={menuPos}
          onAction={handleContextAction}
          onClose={handleCloseMenu}
        />
      )}
    </>
  );
});
