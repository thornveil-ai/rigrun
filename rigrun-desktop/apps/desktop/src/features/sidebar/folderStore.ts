// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import type { UpdateConversationRequest } from '@rigrun/chat-engine';
import { apiFetch, apiErrorServerMessage } from '@/lib/api';
import { dedupeById } from '@/lib/array-utils';
import { registerStoreReset } from '@/lib/store-registry';
import { useConversationStore } from '@/stores/conversationStore';
import { useToastStore } from '@/stores/toastStore';

// ---------------------------------------------------------------------------
// folderStore
//
// Zustand store for folder management. Maintains a flat array of folders
// with parent_id references and provides tree-building utilities. Supports
// CRUD operations, drag-reorder, and max 3 levels of nesting.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FolderColor = '#4DACB0' | '#4ECDC4' | '#95B8D1' | '#E8A87C' | '#C38D9E' | '#7B8794';

export const FOLDER_COLORS: FolderColor[] = [
  '#4DACB0', // teal (default)
  '#4ECDC4', // teal
  '#95B8D1', // steel blue
  '#E8A87C', // peach
  '#C38D9E', // mauve
  '#7B8794', // slate
];

export interface Folder {
  id: string;
  name: string;
  parent_id: string | null;
  color: FolderColor;
  sort_order: number;
  conversation_count: number;
  created_at: string;
  updated_at: string;
}

export interface FolderTreeNode extends Folder {
  children: FolderTreeNode[];
  depth: number;
}

export interface CreateFolderRequest {
  name: string;
  parent_id?: string | null;
  color?: FolderColor;
}

export interface UpdateFolderRequest {
  name?: string;
  parent_id?: string | null;
  color?: FolderColor;
  sort_order?: number;
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

export interface FolderStore {
  // State
  folders: Folder[];
  selectedFolderId: string | null;
  expandedFolderIds: Set<string>;
  isLoading: boolean;
  /** Timestamp of last failed fetch — used to prevent rapid retry spam. */
  _lastFailedAt: number;

  // Tree building
  buildTree: () => FolderTreeNode[];
  getDepth: (folderId: string) => number;

  // CRUD
  fetchFolders: () => Promise<void>;
  createFolder: (req: CreateFolderRequest) => Promise<Folder>;
  updateFolder: (id: string, req: UpdateFolderRequest) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;

  // UI actions
  setSelectedFolder: (id: string | null) => void;
  toggleExpanded: (id: string) => void;
  setExpanded: (id: string, expanded: boolean) => void;

  // Drag-reorder
  reorderFolder: (folderId: string, newParentId: string | null, newSortOrder: number) => Promise<void>;
  moveConversationToFolder: (conversationId: string, folderId: string | null, sourceFolderId?: string | null) => Promise<void>;

  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// ---------------------------------------------------------------------------
// Max nesting depth
// ---------------------------------------------------------------------------

const MAX_DEPTH = 3;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Flatten the server's NESTED folder response into the flat array this store
 * keeps.
 *
 * FINISH.md P3-46. `GET /api/v1/folders` returns a tree -- `FolderResponse` has
 * a `children: []FolderResponse` field -- and this store stored
 * `result.folders` verbatim as a flat array, then rebuilt the hierarchy from
 * `parent_id`. Every non-root folder therefore existed ONLY inside a
 * `children[]` array that nothing ever read, so the store held only root
 * folders and only root folders rendered. Sub-folders were created
 * successfully, persisted correctly, and were invisible.
 *
 * Flattening on ingest rather than consuming the tree directly is deliberate:
 * `buildTreeFromFlat` is the store's own model, it already sorts and computes
 * depth, and every other action (create, delete, reorder) maintains the flat
 * array. Consuming `children[]` here would leave two representations to keep in
 * agreement, which is the defect family this whole wave is about.
 *
 * Cycle-safe via `seen`: a `parent_id`/`children` loop in the data would
 * otherwise recurse forever, and a corrupt folder file must not hang the
 * sidebar.
 */
function flattenFolderTree(nodes: unknown): Folder[] {
  if (!Array.isArray(nodes)) return [];
  const out: Folder[] = [];
  const seen = new Set<string>();

  const walk = (list: unknown[]): void => {
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const node = raw as Partial<Folder> & { children?: unknown };
      if (typeof node.id !== 'string' || seen.has(node.id)) continue;
      seen.add(node.id);

      const { children, ...rest } = node;
      out.push({
        ...(rest as Folder),
        // P3-46: the server's FolderResponse carries NO conversation_count, so
        // this was `undefined` on every folder -- which made the count badge's
        // `undefined > 0` guard permanently false and turned every move's
        // `count + 1` into NaN. Defaulting to 0 keeps the arithmetic numeric.
        // It is NOT a claim that the folder is empty: the server does not
        // report the figure at all yet (reported separately, server-side).
        conversation_count:
          typeof node.conversation_count === 'number' ? node.conversation_count : 0,
      });

      if (Array.isArray(children)) walk(children);
    }
  };

  walk(nodes);
  return out;
}

function buildTreeFromFlat(folders: Folder[]): FolderTreeNode[] {
  if (!Array.isArray(folders)) return [];
  const map = new Map<string, FolderTreeNode>();
  const roots: FolderTreeNode[] = [];

  // Create nodes
  for (const folder of folders) {
    map.set(folder.id, { ...folder, children: [], depth: 0 });
  }

  // Build tree
  for (const node of map.values()) {
    if (node.parent_id && map.has(node.parent_id)) {
      const parent = map.get(node.parent_id)!;
      node.depth = parent.depth + 1;
      parent.children.push(node);
    } else {
      node.depth = 0;
      roots.push(node);
    }
  }

  // Sort children by sort_order
  const sortChildren = (nodes: FolderTreeNode[]): void => {
    nodes.sort((a, b) => a.sort_order - b.sort_order);
    for (const node of nodes) {
      sortChildren(node.children);
    }
  };
  sortChildren(roots);

  // Recompute depths recursively
  const setDepths = (nodes: FolderTreeNode[], depth: number): void => {
    for (const node of nodes) {
      node.depth = depth;
      setDepths(node.children, depth + 1);
    }
  };
  setDepths(roots, 0);

  return roots;
}

function getDepthForFolder(folders: Folder[], folderId: string): number {
  let depth = 0;
  let current = folders.find((f) => f.id === folderId);
  // Track visited folder IDs to protect against circular parent_id references
  // which would cause an infinite loop (e.g. A -> B -> C -> A).
  const visited = new Set<string>();
  while (current?.parent_id && !visited.has(current.parent_id)) {
    visited.add(current.id);
    depth++;
    current = folders.find((f) => f.id === current!.parent_id);
    if (depth > MAX_DEPTH) break;
  }
  return depth;
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

export const useFolderStore = create<FolderStore>((set, get) => ({
  // Initial state
  folders: [],
  selectedFolderId: null,
  expandedFolderIds: new Set<string>(),
  isLoading: false,
  _lastFailedAt: 0,

  // Tree building
  buildTree: () => {
    return buildTreeFromFlat(get().folders);
  },

  getDepth: (folderId: string) => {
    return getDepthForFolder(get().folders, folderId);
  },

  // -- CRUD ----------------------------------------------------------------

  fetchFolders: async () => {
    // Suppress rapid retries: if the last fetch failed within 60s, skip.
    // FIX: Read _lastFailedAt once to avoid TOCTOU between the two get() calls
    const now = Date.now();
    const lastFailed = get()._lastFailedAt;
    if (lastFailed > 0 && now - lastFailed < 60_000) {
      return;
    }
    set({ isLoading: true });
    try {
      const result = await apiFetch<{ folders: Folder[] }>('/folders');
      // DUMB-USER B1: Backend can return duplicate folders (observed in audit
      // 2026-06-15 — same "Test Folder" appeared twice). Dedupe at ingestion.
      //
      // P3-46: flatten FIRST. The response is a tree and this store is flat, so
      // reading `result.folders` straight into state kept only the roots and
      // discarded every sub-folder into an unread `children[]`.
      set({
        folders: dedupeById(flattenFolderTree(result.folders ?? [])),
        isLoading: false,
        _lastFailedAt: 0,
      });
    } catch (err) {
      set({ isLoading: false, _lastFailedAt: Date.now() });
    }
  },

  createFolder: async (req) => {
    set({ isLoading: true });

    // Validate nesting depth
    if (req.parent_id) {
      const parentDepth = getDepthForFolder(get().folders, req.parent_id);
      if (parentDepth >= MAX_DEPTH - 1) {
        const message = `Cannot create subfolder: maximum nesting depth of ${MAX_DEPTH} levels reached`;
        set({ isLoading: false });
        throw new Error(message);
      }
    }

    try {
      const folder = await apiFetch<Folder>('/folders', {
        method: 'POST',
        body: JSON.stringify(req),
      });
      set((state) => ({
        folders: dedupeById([...state.folders, folder]),
        isLoading: false,
      }));
      return folder;
    } catch (err) {
      // P3-2801. No toast here on purpose: folder-create-dialog.tsx
      // catches this throw and renders the reason inside its own form,
      // beside the field the user was typing in. A toast as well would
      // say the same thing twice in two places.
      set({ isLoading: false });
      throw err;
    }
  },

  updateFolder: async (id, req) => {
    // Validate nesting depth if changing parent
    if (req.parent_id !== undefined && req.parent_id !== null) {
      const parentDepth = getDepthForFolder(get().folders, req.parent_id);
      if (parentDepth >= MAX_DEPTH - 1) {
        const message = `Cannot move folder: maximum nesting depth of ${MAX_DEPTH} levels reached`;
        useToastStore.getState().addToast('error', message);
        throw new Error(message);
      }
    }

    try {
      const folder = await apiFetch<Folder>(`/folders/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(req),
      });
      set((state) => ({
        folders: state.folders.map((f) => (f.id === id ? folder : f)),
      }));
    } catch (err) {
      // P3-2801. Rename and colour are the two actions that reach this,
      // and both call sites in folder-node.tsx end in `console.warn`, so
      // a refused rename used to put the old name back and say nothing.
      useToastStore
        .getState()
        .addToast('error', apiErrorServerMessage(err) ?? (err instanceof Error ? err.message : String(err)));
      throw err;
    }
  },

  deleteFolder: async (id) => {
    try {
      await apiFetch<void>(`/folders/${id}`, { method: 'DELETE' });
      // Remove the folder and any children
      set((state) => {
        const idsToRemove = new Set<string>();
        const collectChildren = (parentId: string) => {
          idsToRemove.add(parentId);
          for (const f of state.folders) {
            if (f.parent_id === parentId) {
              collectChildren(f.id);
            }
          }
        };
        collectChildren(id);

        return {
          folders: state.folders.filter((f) => !idsToRemove.has(f.id)),
          selectedFolderId:
            state.selectedFolderId && idsToRemove.has(state.selectedFolderId)
              ? null
              : state.selectedFolderId,
        };
      });
    } catch (err) {
      // FINISH.md P3-48, and FINISH.md P3-2801 for what it left behind. The
      // reason was written down twice and rendered zero times: one of the two
      // was a store field NOTHING in the renderer ever selected, the other was
      // the one caller, folder-node.tsx, ending in `console.warn`. So the user
      // pressed Delete, nothing happened, and nothing said why. P3-48 added
      // the toast below; P3-2801 removed the field, because a second place to
      // write a reason that no component reads is how the first one survived
      // four actions and two waves.
      //
      // The server's policy here is deliberate and worth surfacing rather than
      // paraphrasing: it refuses with 400 "cannot delete folder that contains
      // sub-folders" and offers `?force=true` to orphan conversations to root.
      // `apiErrorServerMessage` returns text only when the response arrived in
      // an envelope this product's own server writes, so showing it is the
      // rule api.ts already established, not an exception to it. A generic
      // sentence when the server DID explain itself is the P3-95 defect.
      const explained = apiErrorServerMessage(err);
      const message = explained ?? (err instanceof Error ? err.message : String(err));
      useToastStore.getState().addToast('error', message);
      throw err;
    }
  },

  // -- UI actions -----------------------------------------------------------

  setSelectedFolder: (id) => set({ selectedFolderId: id }),

  toggleExpanded: (id) =>
    set((state) => {
      const next = new Set(state.expandedFolderIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { expandedFolderIds: next };
    }),

  setExpanded: (id, expanded) =>
    set((state) => {
      const next = new Set(state.expandedFolderIds);
      if (expanded) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return { expandedFolderIds: next };
    }),

  // -- Drag-reorder ---------------------------------------------------------

  reorderFolder: async (folderId, newParentId, newSortOrder) => {
    // Validate nesting depth
    if (newParentId) {
      const parentDepth = getDepthForFolder(get().folders, newParentId);
      if (parentDepth >= MAX_DEPTH - 1) {
        // P3-2801. This return is the only one of the four paths that never
        // threw either, so the drag simply snapped back with no account of
        // itself anywhere a person could see.
        useToastStore
          .getState()
          .addToast('error', `Cannot move: maximum nesting depth of ${MAX_DEPTH} levels reached`);
        return;
      }
    }

    // Optimistic update
    set((state) => ({
      folders: state.folders.map((f) =>
        f.id === folderId
          ? { ...f, parent_id: newParentId, sort_order: newSortOrder }
          : f,
      ),
    }));

    try {
      await apiFetch<Folder>(`/folders/${folderId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          parent_id: newParentId,
          sort_order: newSortOrder,
        }),
      });
    } catch (err) {
      // Revert on error by re-fetching. P3-2801: the revert is visible and
      // the reason was not, so the folder jumping back was the whole message.
      useToastStore
        .getState()
        .addToast('error', apiErrorServerMessage(err) ?? (err instanceof Error ? err.message : String(err)));
      get().fetchFolders().catch(() => {});
    }
  },

  moveConversationToFolder: async (conversationId, folderId, sourceFolderId) => {
    // P3-1890. `sourceFolderId` was declared, consumed by the decrement
    // branch below, and passed by NONE of the three call sites, so folder
    // counts only ever went up: a drag from A to B left both folders
    // claiming the conversation. It was also UNSUPPLIABLE -- the sidebar
    // renders from `ConversationMeta`, which did not declare `folder_id`
    // even though Go sends it, so no caller had the answer to give.
    // Deriving it here rather than adding a third argument in three places
    // is deliberate: an optional parameter every caller must remember is
    // this same row waiting for the fourth caller. An explicit argument
    // still wins, so a caller that knows better is not overruled.
    const source =
      sourceFolderId !== undefined
        ? sourceFolderId
        : (useConversationStore
            .getState()
            .conversations.find((c) => c.id === conversationId)?.folder_id ?? null);
    try {
      // P0-1121. Typed, not a bare object literal, so a key this server
      // cannot accept is a compile error rather than a silent 200 -- which is
      // the exact failure P3-46 filed when `folder_id` had no home in Go.
      // `UpdateConversationRequest` had no `folder_id` either, which is why
      // this call site was written outside the type in the first place.
      //
      // `null` becomes `''`, NOT `null`. The server's sentinel for "back to
      // sidebar root" is the empty string: `FolderID` is a `*string` whose nil
      // means "no change", and `{"folder_id": null}` decodes to exactly that
      // nil -- so sending null asks for root and gets a no-op with a 200. No
      // caller passes null today (all three guard on a real id), so this is
      // the declared-but-unreachable half of the capability rather than a live
      // regression; encoding it here means the day someone wires "move to
      // root" it works instead of being debugged from scratch.
      const move: UpdateConversationRequest = { folder_id: folderId ?? '' };
      await apiFetch<void>(`/conversations/${conversationId}`, {
        method: 'PATCH',
        body: JSON.stringify(move),
      });
      useConversationStore.setState((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === conversationId ? { ...c, folder_id: folderId ?? null } : c,
        ),
      }));
      // F-64: Update conversation counts on both source and destination folders.
      // Increment the destination folder and decrement the source folder.
      set((state) => ({
        folders: state.folders.map((f) => {
          // P3-46: `f.conversation_count` was `undefined` on every folder
          // (the server does not send the field), so this arithmetic produced
          // NaN on every move and the count badge -- gated on
          // `undefined > 0` -- could never appear. flattenFolderTree now
          // guarantees a number; this guard keeps that true for folders that
          // entered state by another path.
          const current = Number.isFinite(f.conversation_count) ? f.conversation_count : 0;
          if (f.id === folderId) {
            return { ...f, conversation_count: current + 1 };
          }
          if (source && f.id === source) {
            return { ...f, conversation_count: Math.max(0, current - 1) };
          }
          return f;
        }),
      }));
    } catch (err) {
      // P3-2801. Deliberately no toast: bulk-action-bar.tsx already
      // aggregates these into one partial-failure toast over a whole
      // selection, and a per-item toast underneath it would stack one
      // notification per conversation. The throw is the contract; what
      // sidebar.tsx's single-item drag does with it is P3-2801's named
      // residue rather than its subject.
      throw err;
    }
  },

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    set({
      folders: [],
      selectedFolderId: null,
      expandedFolderIds: new Set<string>(),
      isLoading: false,
      _lastFailedAt: 0,
    });
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('folder', () => useFolderStore.getState().reset());
