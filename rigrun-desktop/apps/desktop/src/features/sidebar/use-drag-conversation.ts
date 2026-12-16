// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// use-drag-conversation
//
// dnd-kit hook for dragging conversations into folders. Returns drag source
// attributes and listeners for the conversation item, and handles the
// folder_id update via API on drop.
// ---------------------------------------------------------------------------

import { useCallback } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { useFolderStore } from './folderStore';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UseDragConversationOptions {
  conversationId: string;
  conversationTitle: string;
}

export interface UseDragConversationReturn {
  /** Props to spread on the draggable element */
  dragAttributes: Record<string, unknown>;
  /** Event listeners for the drag handle */
  dragListeners: Record<string, unknown> | undefined;
  /** Ref setter for the draggable element */
  setDragNodeRef: (node: HTMLElement | null) => void;
  /** Whether this item is currently being dragged */
  isDragging: boolean;
  /** CSS transform style for the drag overlay */
  dragStyle: React.CSSProperties;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useDragConversation({
  conversationId,
  conversationTitle,
}: UseDragConversationOptions): UseDragConversationReturn {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    isDragging,
  } = useDraggable({
    id: `conversation-${conversationId}`,
    data: {
      type: 'conversation',
      conversationId,
      conversationTitle,
    },
  });

  const dragStyle: React.CSSProperties = {
    transform: CSS.Translate.toString(transform),
    opacity: isDragging ? 0.5 : 1,
    cursor: isDragging ? 'grabbing' : 'pointer',
    transition: isDragging ? 'none' : 'opacity 200ms ease',
  };

  return {
    dragAttributes: attributes as unknown as Record<string, unknown>,
    dragListeners: listeners,
    setDragNodeRef: setNodeRef,
    isDragging,
    dragStyle,
  };
}

// ---------------------------------------------------------------------------
// Drop handler (called from the DndContext onDragEnd)
// ---------------------------------------------------------------------------

export interface DragEndData {
  activeType: string;
  activeConversationId?: string;
  overType: string;
  overFolderId?: string;
}

/**
 * Parse dnd-kit DragEndEvent into a typed structure.
 * Returns null if the drop is invalid.
 */
export function parseDragEnd(event: {
  active: { data: { current?: Record<string, unknown> } };
  over: { id: string | number; data: { current?: Record<string, unknown> } } | null;
}): DragEndData | null {
  const activeData = event.active.data.current;
  if (!activeData || activeData.type !== 'conversation') return null;
  if (!event.over) return null;

  const overData = event.over.data.current;
  if (!overData || overData.type !== 'folder') return null;

  return {
    activeType: 'conversation',
    activeConversationId: activeData.conversationId as string,
    overType: 'folder',
    overFolderId: overData.folderId as string,
  };
}

/**
 * Handle dropping a conversation onto a folder.
 * Updates the conversation's folder_id via the folder store.
 */
export async function handleConversationDrop(
  conversationId: string,
  folderId: string,
): Promise<void> {
  const { moveConversationToFolder } = useFolderStore.getState();
  await moveConversationToFolder(conversationId, folderId);
}
