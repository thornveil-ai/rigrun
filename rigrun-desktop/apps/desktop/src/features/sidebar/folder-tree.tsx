// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { useTranslation } from '@/lib/use-translation';
import { useFolderStore, type FolderTreeNode } from './folderStore';
import { FolderNode } from './folder-node';
import { parseDragEnd, handleConversationDrop } from './use-drag-conversation';

// ---------------------------------------------------------------------------
// FolderTree
//
// Collapsible folder tree with dnd-kit drag-and-drop support. Renders a
// recursive tree of FolderNode components with max 3 levels of nesting.
// Conversations can be dragged onto folders, and folders display drop zone
// highlighting when a valid drag is over them.
// ---------------------------------------------------------------------------

interface FolderTreeProps {
  onCreateFolder?: (parentId?: string | null) => void;
}

export const FolderTree = React.memo(function FolderTree({
  onCreateFolder,
}: FolderTreeProps) {
  const { t } = useTranslation('sidebar');
  const folders = useFolderStore((s) => s.folders);
  const selectedFolderId = useFolderStore((s) => s.selectedFolderId);
  const expandedFolderIds = useFolderStore((s) => s.expandedFolderIds);
  const buildTree = useFolderStore((s) => s.buildTree);
  const fetchFolders = useFolderStore((s) => s.fetchFolders);
  const setSelectedFolder = useFolderStore((s) => s.setSelectedFolder);
  const toggleExpanded = useFolderStore((s) => s.toggleExpanded);

  const [activeDragId, setActiveDragId] = useState<string | null>(null);

  // Fetch folders on mount
  useEffect(() => {
    fetchFolders().catch(() => {});
  }, [fetchFolders]);

  // Listen for create-subfolder events from context menus
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ parentId: string }>).detail;
      onCreateFolder?.(detail.parentId);
    };
    window.addEventListener('rigrun:create-subfolder', handler);
    return () => window.removeEventListener('rigrun:create-subfolder', handler);
  }, [onCreateFolder]);

  // Build the tree from the flat folder list
  const tree = useMemo(() => buildTree(), [folders, buildTree]);

  // dnd-kit sensors
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
  );

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setActiveDragId(String(event.active.id));
  }, []);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    setActiveDragId(null);

    const parsed = parseDragEnd(event as Parameters<typeof parseDragEnd>[0]);
    if (parsed && parsed.activeConversationId && parsed.overFolderId) {
      handleConversationDrop(
        parsed.activeConversationId,
        parsed.overFolderId,
      ).catch(() => {});
    }
  }, []);

  const handleDragCancel = useCallback(() => {
    setActiveDragId(null);
  }, []);

  const handleSelect = useCallback(
    (id: string) => {
      setSelectedFolder(id);
    },
    [setSelectedFolder],
  );

  const handleToggleExpand = useCallback(
    (id: string) => {
      toggleExpanded(id);
    },
    [toggleExpanded],
  );

  // Recursive renderer
  const renderNode = useCallback(
    (node: FolderTreeNode) => {
      const isExpanded = expandedFolderIds.has(node.id);
      const isSelected = selectedFolderId === node.id;

      return (
        <div key={node.id} data-testid={`folder-tree-item-${node.id}`}>
          <FolderNode
            node={node}
            isExpanded={isExpanded}
            isSelected={isSelected}
            onToggleExpand={handleToggleExpand}
            onSelect={handleSelect}
          />
          {/* Render children if expanded */}
          {isExpanded && node.children.length > 0 && (
            <div role="group" aria-label={`${node.name} subfolders`}>
              {node.children.map(renderNode)}
            </div>
          )}
        </div>
      );
    },
    [expandedFolderIds, selectedFolderId, handleToggleExpand, handleSelect],
  );

  // FINISH.md P3-55. This is where `if (folders.length === 0) return null;`
  // used to stand, and it took the "+ New folder" button down with it -- the
  // button being the ONLY unconditional entry point to the feature. The
  // conversation context menu grows 'Move to Folder' only once a folder
  // exists (measured: 7 menu items with zero folders, 8 with one), so from a
  // clean install folders had no door at all and the auditor had to POST one
  // by hand to see the feature. EVERY new user starts at zero folders, so
  // "cannot create the first one" is not an edge case -- it is the only case.
  //
  // What is withheld at zero is the CONTENT, not the control: the header and
  // its create button always render; the `role="tree"` wrapper, the nodes and
  // the "All Conversations" reset only appear once there is something to list.
  //
  // Checked for the same shape elsewhere before fixing it here, because an
  // empty state that hides its own create affordance is a CLASS:
  //   - `project-dashboard.tsx:203` -- SAFE. The "New Project" card sits
  //     inside the grid, AFTER `activeProjects.map(...)`, so an empty array
  //     renders the card alone. This is the pattern this file now follows.
  //   - `template-picker.tsx:272` -- SAFE. The empty branch renders only the
  //     "No templates available" message, and "New template" lives in the
  //     dialog header at :206, outside the conditional entirely.
  //   - `pinned-section.tsx:60` -- NOT an instance. It returns null at zero
  //     pinned conversations, but pinning is performed from a conversation's
  //     own context menu; the section has no create affordance to hide.
  // So folders were the only occurrence on this surface, not one of several.

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <div
        className="flex flex-col"
        data-testid="folder-tree"
      >
        {/* Section header */}
        <div
          className="flex items-center justify-between px-3 py-1.5"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          <span className="text-xs font-medium uppercase tracking-wider">
            Folders
          </span>
          {/* 24x24, not 18x18. A 14px icon with `p-0.5` measured 18x18px in
              every qa-capture screen, under the 24x24 CSS pixels WCAG 2.2 AA
              2.5.8 asks for. The ICON is unchanged -- what grew is the box a
              pointer has to hit, and the hover fill with it, so the target is
              now visible as one. */}
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={() => onCreateFolder?.(null)}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = 'var(--c-text-primary)';
              e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--c-text-secondary)';
              e.currentTarget.style.backgroundColor = 'transparent';
            }}
            aria-label="Create folder"
            title="New folder"
            data-testid="create-folder-button"
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
          </button>
        </div>

        {/* Tree nodes. `role="tree"` moves onto this wrapper rather than the
            section container: a tree whose only children are a heading and a
            button is not a tree, and at zero folders that is exactly what the
            container held. */}
        {folders.length > 0 && (
          <div role="tree" aria-label="Folders" data-testid="folder-tree-nodes">
            {tree.map(renderNode)}
          </div>
        )}

        {folders.length === 0 && (
          <p
            className="px-3 pb-1 text-xs"
            style={{ color: 'var(--c-text-tertiary)' }}
            data-testid="folder-tree-empty"
          >
            {t('folders.emptyHint')}
          </p>
        )}

        {/* "All Conversations" reset option */}
        {folders.length > 0 && (
        <button
          type="button"
          className="flex items-center gap-1.5 px-3 py-1 text-xs transition-colors focus-visible:outline-none"
          style={{
            color: selectedFolderId === null ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
            backgroundColor: selectedFolderId === null ? 'var(--c-border)' : 'transparent',
          }}
          onClick={() => setSelectedFolder(null)}
          onMouseEnter={(e) => {
            if (selectedFolderId !== null) {
              e.currentTarget.style.backgroundColor = 'var(--c-border)';
            }
          }}
          onMouseLeave={(e) => {
            if (selectedFolderId !== null) {
              e.currentTarget.style.backgroundColor = 'transparent';
            }
          }}
          data-testid="all-conversations-button"
        >
          <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M4 6h16M4 12h16M4 18h16"
            />
          </svg>
          <span>All Conversations</span>
        </button>
        )}

        {/* Divider */}
        <div className="mx-3 my-1" style={{ borderTop: '1px solid var(--c-border)' }} />
      </div>

      {/* Drag overlay */}
      <DragOverlay>
        {activeDragId ? (
          <div
            className="rounded-lg px-3 py-2 text-xs shadow-large"
            style={{
              backgroundColor: 'var(--c-bg-hover)',
              border: '1px solid var(--c-accent)',
              color: 'var(--c-text-primary)',
            }}
          >
            Moving...
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
});
