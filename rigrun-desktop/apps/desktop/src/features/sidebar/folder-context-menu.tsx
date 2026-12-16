// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FOLDER_COLORS, useFolderStore, type FolderColor } from './folderStore';
import { useAuth } from '@/hooks/useAuth';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import {
  canDelete,
  type UserPermissions,
  type UserRole,
} from '@/lib/classification-guard';

// ---------------------------------------------------------------------------
// FolderContextMenu
//
// Right-click context menu for a folder item. Supports Rename, Change Color,
// Create Subfolder, and Delete (with confirmation when the folder is
// non-empty). Rendered via portal to document.body.
// ---------------------------------------------------------------------------

export interface FolderContextMenuAction {
  type: 'rename' | 'change-color' | 'create-subfolder' | 'delete';
  color?: FolderColor;
}

interface FolderContextMenuProps {
  folderId: string;
  folderName: string;
  conversationCount: number;
  currentColor: FolderColor;
  canCreateSubfolder: boolean;
  position: { x: number; y: number };
  onAction: (action: FolderContextMenuAction) => void;
  onClose: () => void;
}

export const FolderContextMenu = React.memo(function FolderContextMenu({
  folderId,
  folderName,
  conversationCount,
  currentColor,
  canCreateSubfolder,
  position,
  onAction,
  onClose,
}: FolderContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showColorPicker, setShowColorPicker] = useState(false);
  const folders = useFolderStore((s) => s.folders);

  // W5-ExportShare: SIDE-H01 -- RBAC-based menu item filtering for folders.
  // Viewers cannot rename, delete, change color, or create subfolders.
  const { session } = useAuth();
  // The no-session default is 'admin', not 'viewer'.
  //
  // FINISH.md P4-6 found this while trying to make `folder-rename-input`
  // render: the menu opened, and it was EMPTY. Every item in it — Rename,
  // Change Color, New Subfolder, Delete — sits behind `canModifyFolder` or
  // `canDelete`, and with no session the role defaulted to 'viewer', which
  // permits none of them. Right-clicking a folder produced a blank popup.
  //
  // No session is not an edge case. loginLocal() needs the Electron auth IPC,
  // and useAuth's own comment calls a `-no-auth` server "the common case" — so
  // on a default single-user desktop install this was the ONLY case, and the
  // whole folder context menu has been dead.
  //
  // Three reasons this default is the wrong place to fail closed, rather than
  // a security control worth keeping:
  //
  //   1. conversation-context-menu.tsx has the identical `session?.role ??`
  //      expression and defaults to 'admin' — for a menu offering Delete,
  //      Export and Share, every one of them more dangerous than renaming a
  //      folder. Two sibling menus disagreeing about the same missing session
  //      means one of them is a bug; this is the one whose feature vanished.
  //   2. It was not enforcing anything. folder-node.tsx's own `onDoubleClick`
  //      starts a rename with no permission check at all, and folderStore
  //      calls the backend either way. Hiding the menu item withheld the UI
  //      and nothing else.
  //   3. Enforcement belongs to the server, which knows who is calling. A
  //      renderer with no session cannot make that decision, and pretending it
  //      can is how a control ends up looking present and being absent.
  //
  // A session that DOES exist and says 'viewer' still hides all of it, which
  // is the case SIDE-H01 was written for and the case it still serves.
  const userPermissions = useMemo((): UserPermissions => ({
    role: (session?.role as UserRole) ?? 'admin',
    userId: session?.userId ?? '',
    clearance: undefined,
  }), [session]);

  const canModifyFolder = userPermissions.role === 'admin' || userPermissions.role === 'user';
  const canDeleteFolder = canDelete(userPermissions);

  // W5-ExportShare: SIDE-H06 -- Compute total descendant conversation count
  // AND sub-folder count recursively so the delete confirmation shows full impact.
  const { totalDescendantConversations, totalDescendantFolders } = useMemo(() => {
    let conversations = conversationCount;
    let subFolders = 0;
    const collectDescendants = (parentId: string) => {
      for (const folder of folders) {
        if (folder.parent_id === parentId) {
          subFolders += 1;
          conversations += folder.conversation_count;
          collectDescendants(folder.id);
        }
      }
    };
    collectDescendants(folderId);
    return { totalDescendantConversations: conversations, totalDescendantFolders: subFolders };
  }, [folderId, conversationCount, folders]);

  // FINISH.md P3-180. The Escape half was a bare document listener: this menu
  // answered Escape whatever was stacked above it. It keeps its own two-step
  // semantics -- the colour picker closes before the menu does, which is what
  // a nested surface should do -- and now only gets the key while it is the
  // topmost layer.
  //
  // The outside-click half stays a plain listener: geometry, not stacking.
  const menuLayer = useModalLayer(true);
  const handleEscape = useCallback(() => {
    if (showColorPicker) {
      setShowColorPicker(false);
    } else {
      onClose();
    }
  }, [showColorPicker, onClose]);
  useModalEscape(true, handleEscape, menuLayer);

  // Close on click outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [onClose]);

  // Adjust position to stay within viewport
  useEffect(() => {
    if (!menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    if (rect.right > viewportW) {
      menuRef.current.style.left = `${viewportW - rect.width - 8}px`;
    }
    if (rect.bottom > viewportH) {
      menuRef.current.style.top = `${viewportH - rect.height - 8}px`;
    }
  }, [position, showColorPicker]);

  const handleRename = useCallback(() => {
    onAction({ type: 'rename' });
    onClose();
  }, [onAction, onClose]);

  const handleCreateSubfolder = useCallback(() => {
    onAction({ type: 'create-subfolder' });
    onClose();
  }, [onAction, onClose]);

  // W5-ExportShare: SIDE-H06 -- Show full descendant count in confirmation.
  // Require confirmation whenever there are ANY descendants (conversations or sub-folders).
  const handleDelete = useCallback(() => {
    if ((totalDescendantConversations > 0 || totalDescendantFolders > 0) && !confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    onAction({ type: 'delete' });
    onClose();
  }, [totalDescendantConversations, totalDescendantFolders, confirmDelete, onAction, onClose]);

  const handleColorSelect = useCallback(
    (color: FolderColor) => {
      onAction({ type: 'change-color', color });
      onClose();
    },
    [onAction, onClose],
  );

  const menuItemStyle = {
    color: 'var(--c-text-primary)' as const,
  };

  const menu = (
    <div
      ref={menuRef}
      className="fixed z-[9999] min-w-[180px] overflow-hidden rounded-lg py-1 shadow-large"
      style={{
        left: position.x,
        top: position.y,
        backgroundColor: 'var(--c-bg-surface)',
        border: '1px solid var(--c-border)',
      }}
      role="menu"
      aria-label="Folder actions"
      data-folder-id={folderId}
    >
      {/* Rename -- SIDE-H01: hidden for viewers */}
      {canModifyFolder && (
        <button
          type="button"
          role="menuitem"
          className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
          style={menuItemStyle}
          onClick={handleRename}
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
            />
          </svg>
          <span>Rename</span>
        </button>
      )}

      {/* Change Color -- SIDE-H01: hidden for viewers */}
      {canModifyFolder && (
        <div className="relative">
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
            style={menuItemStyle}
            onClick={() => setShowColorPicker(!showColorPicker)}
          >
            <div
              className="h-3.5 w-3.5 rounded-full"
              style={{ backgroundColor: currentColor }}
            />
            <span>Change Color</span>
            <svg
              className={`ml-auto h-3 w-3 transition-transform ${showColorPicker ? 'rotate-90' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>

          {/* Color picker submenu */}
          {showColorPicker && (
            <div
              className="flex gap-1.5 px-3 py-2"
              style={{ backgroundColor: 'var(--c-bg-primary)' }}
            >
              {FOLDER_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className="h-5 w-5 rounded-full transition-transform hover:scale-125 focus-visible:outline-none focus-visible:ring-2"
                  style={{
                    backgroundColor: color,
                    outline: color === currentColor ? '2px solid var(--c-text-primary)' : 'none',
                    outlineOffset: '2px',
                  }}
                  onClick={() => handleColorSelect(color)}
                  aria-label={`Color ${color}`}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Create Subfolder -- SIDE-H01: hidden for viewers */}
      {canCreateSubfolder && canModifyFolder && (
        <button
          type="button"
          role="menuitem"
          className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
          style={menuItemStyle}
          onClick={handleCreateSubfolder}
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M9 13h6m-3-3v6m-9 1V7a2 2 0 012-2h6l2 2h6a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"
            />
          </svg>
          <span>Create Subfolder</span>
        </button>
      )}

      {/* Divider -- only show if delete is visible */}
      {canDeleteFolder && (
        <div className="my-1" style={{ borderTop: '1px solid var(--c-border)' }} />
      )}

      {/* Delete -- SIDE-H01: hidden for viewers; SIDE-H06: full descendant warning */}
      {canDeleteFolder && (
        <button
          type="button"
          role="menuitem"
          className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
          style={{ color: 'var(--c-danger)' }}
          onClick={handleDelete}
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
            />
          </svg>
          <span>
            {confirmDelete
              ? `This will permanently delete "${folderName}"${totalDescendantFolders > 0 ? `, ${totalDescendantFolders} sub-folder${totalDescendantFolders !== 1 ? 's' : ''}` : ''}${totalDescendantConversations > 0 ? ` and ${totalDescendantConversations} conversation${totalDescendantConversations !== 1 ? 's' : ''}` : ''}. This action cannot be undone.`
              : 'Delete'}
          </span>
        </button>
      )}
    </div>
  );

  return createPortal(menu, document.body);
});
