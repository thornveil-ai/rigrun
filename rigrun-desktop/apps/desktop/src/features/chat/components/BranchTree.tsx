// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Message } from '@rigrun/chat-engine';
import { getActivePath } from '@rigrun/chat-engine';
import { useConversationStore } from '@/stores/conversationStore';
import { apiFetch } from '@/lib/api';

// ---------------------------------------------------------------------------
// BranchTree
//
// Collapsible panel showing the conversation's branch tree.
//
// ---------------------------------------------------------------------------
// FINISH.md P3-28 -- WHAT THIS COMPONENT USED TO BE
// ---------------------------------------------------------------------------
//
// A closed loop that could not render, drawn over a store nothing wrote:
//
//   return null unless `branchTree` or `treeNodes` is non-empty
//     `branchTree`  <- branchStore.branchTrees[id], written only by
//                      `loadBranchTree`, whose only callers were its own
//                      declaration and a test
//     `treeNodes`   <- `branches`, set only by `fetchBranches`, which ran only
//                      `if (isOpen)`; `isOpen` started false and its only
//                      setter was in the JSX BELOW the early return
//
// So: renders null, the toggle never appears, `isOpen` is never true, the fetch
// never runs, renders null. chat-layout mounted it on every conversation and it
// drew nothing, ever.
//
// It had a third defect underneath those two, and that one settles whether this
// was ever a working feature: `fetchBranches` read `data.items` from
// `GET /conversations/:id/branches`, and that endpoint has never returned an
// `items` field. go-server answers
// `{conversation_id, nodes, active_path, branch_points}`, with node fields
// `message_id` / `children` -- not `id` / `children_count`. Had the panel ever
// opened, `setBranches(undefined)` would have made the very next render throw
// on `branches.length`. Nobody had run this code even once.
//
// ---------------------------------------------------------------------------
// WHY IT IS WIRED RATHER THAN DELETED
// ---------------------------------------------------------------------------
//
// 35B deleted A/B testing rather than wire it because four pieces were missing.
// Here, none are. The server maintains a genuine message tree
// (internal/chat/branch.go: BuildBranchTree, GetActivePath, NavigateBranch,
// CountBranchPoints), both routes are registered, `BranchNavigator` already
// walks siblings, and P3-58 stops the client deleting the siblings this panel
// exists to draw. What was missing was a component that asked for the shape the
// server sends, and a render gate that could ever be true.
//
// THE GATE IS NOW COMPUTED FROM DATA THE COMPONENT ALREADY HAS: a branch point
// is a message in the conversation store with more than one child. That is the
// same array `BranchNavigator` counts siblings in and the same array
// `MessageList` renders, so the panel appears exactly when the transcript
// contains a branch and cannot appear when it does not. Deciding it needs no
// fetch, which is precisely what was broken.
// ---------------------------------------------------------------------------

interface BranchTreeProps {
  conversationId: string;
}

/** A node of the tree, in the shape go-server's /branches endpoint sends it. */
interface BranchNodeWire {
  message_id: string;
  parent_id?: string;
  children?: string[];
  active_child_id?: string;
  role: string;
  preview: string;
  depth: number;
}

interface BranchTreeWire {
  conversation_id: string;
  nodes: BranchNodeWire[] | null;
  active_path: string[] | null;
  branch_points: number;
}

interface TreeNodeData {
  id: string;
  role: string;
  preview: string;
  children: TreeNodeData[];
}

interface TreeEntry {
  id: string;
  parentId: string | null;
  role: string;
  preview: string;
}

/**
 * Build the nested tree from a flat list.
 *
 * Children keep list order and roots are the entries whose parent is absent
 * from the list, which is how `chat.BuildBranchTree` orders it server-side --
 * so the local and fetched views agree.
 */
function buildTree(entries: TreeEntry[]): TreeNodeData[] {
  const byId = new Map<string, TreeNodeData>();
  for (const e of entries) {
    byId.set(e.id, { id: e.id, role: e.role, preview: e.preview, children: [] });
  }
  const roots: TreeNodeData[] = [];
  for (const e of entries) {
    const node = byId.get(e.id)!;
    const parent = e.parentId ? byId.get(e.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * Number of nodes in the tree with more than one child.
 *
 * FINISH.md P0-295 -- ITERATIVE, AND THAT IS THE WHOLE POINT.
 *
 * This was a recursive `walk` with one stack frame per level, running inside a
 * `useMemo` DURING RENDER, over a tree built from every message in the
 * conversation. A conversation nobody ever branched is a LINEAR chain -- each
 * message the only child of the last -- which is a tree of depth N, so ten
 * thousand messages meant ten thousand frames and `RangeError: Maximum call
 * stack size exceeded`. Measured at 10,000 and at 100,000 in
 * `__tests__/p0-295-a-linear-chain-is-a-tree-at-its-worst-depth.test.tsx`.
 *
 * It took the entire window with it, not one row: `BranchTree` is rendered
 * unconditionally for every non-empty conversation as a SIBLING ABOVE
 * `<MessageList>`, so it sits outside MessageList's per-row ErrorBoundary and
 * under the app-level one. The app was replaced by "Something went wrong".
 *
 * P0-295 was filed against `branch.ts` / `visible-path.ts` on the strength of
 * the right clue -- a linear chain is the degenerate case of a branch tree --
 * and both of those are iterative already. `getActivePath` has been a `while`
 * loop with a cycle-detecting `Set` since F-73. One concept, two
 * implementations, one of them hardened: which is exactly why the defect was
 * invisible to anyone reading the hardened one.
 *
 * AND IT IS NOT ONLY THE TEST FIXTURE. A user who never branches produces this
 * shape exactly, and 10,000 messages is a heavy but real conversation on the
 * surface P3-45 made reachable by joining pagination.
 *
 * The `seen` set is the same insurance `getActivePath` carries. A node has at
 * most one parent, so a cycle cannot currently be REACHED from a root -- but
 * that is an invariant of `buildTree`, not of this function, and a walk that
 * leans on someone else's invariant is how the first version of this got
 * written.
 */
function countBranchPoints(roots: TreeNodeData[]): number {
  let n = 0;
  const stack: TreeNodeData[] = [...roots];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    if (node.children.length > 1) n += 1;
    for (const c of node.children) stack.push(c);
  }
  return n;
}

function previewOf(msg: Message): string {
  const text = msg.content.type === 'text' ? (msg.content.text ?? '') : '';
  return text.slice(0, 60).replace(/\n/g, ' ');
}

export const BranchTree = React.memo(function BranchTree({
  conversationId,
}: BranchTreeProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [fetched, setFetched] = useState<BranchNodeWire[] | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const messages = useConversationStore((s) => s.messages);
  const rootId = useConversationStore((s) => s.activeConversation?.root_id);

  // The tree as the client already knows it. This decides whether the panel
  // exists at all, so it must not depend on anything asynchronous.
  const localRoots = useMemo(
    () =>
      buildTree(
        messages.map((m) => ({
          id: m.id,
          parentId: m.parent_id,
          role: m.role,
          preview: previewOf(m),
        })),
      ),
    [messages],
  );
  const localBranchPoints = useMemo(() => countBranchPoints(localRoots), [localRoots]);

  // The message ids on the branch currently displayed, so the tree can show
  // WHERE you are. Read from the conversation store rather than from
  // branchStore's `activePaths`: navigating a branch re-fetches the
  // conversation, so this is always current, and a second copy of the same
  // state could only ever disagree with it.
  const activePathSet = useMemo(
    () => new Set(rootId ? getActivePath(messages, rootId).map((m) => m.id) : []),
    [messages, rootId],
  );

  // message-id -> the client's own preview text. The server truncates to 50
  // characters; the store has the whole message.
  const previewById = useMemo(() => {
    const map = new Map<string, { role: string; preview: string }>();
    for (const m of messages) map.set(m.id, { role: m.role, preview: previewOf(m) });
    return map;
  }, [messages]);

  const loadBranches = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      // The REAL response shape. `data.items` -- what this used to read -- has
      // never existed on this endpoint.
      const data = await apiFetch<BranchTreeWire>(
        `/conversations/${conversationId}/branches`,
      );
      setFetched(data.nodes ?? []);
    } catch (err) {
      // P3-159's shape is a silent discard, and this had it: the old handler
      // was `catch { setBranches([]) }`, which made a failed load
      // indistinguishable from a conversation with no branches, while the
      // `error` state below was declared, rendered, and never assigned anything
      // but null. apiFetch already sanitises what it throws.
      setFetched(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    if (isOpen) void loadBranches();
  }, [isOpen, loadBranches]);

  // Switching conversations must not leave the previous one's tree on screen.
  useEffect(() => {
    setIsOpen(false);
    setFetched(null);
    setError(null);
  }, [conversationId]);

  const rootNodes = useMemo((): TreeNodeData[] => {
    if (!fetched) return localRoots;
    return buildTree(
      fetched.map((n): TreeEntry => {
        const local = previewById.get(n.message_id);
        return {
          id: n.message_id,
          parentId: n.parent_id ?? null,
          role: local?.role ?? n.role,
          preview: local?.preview ?? n.preview,
        };
      }),
    );
  }, [fetched, localRoots, previewById]);

  // A conversation with no branch point has no tree worth drawing. This is a
  // real answer computed from real data, not the unreachable early return this
  // component used to open with.
  if (localBranchPoints === 0) return null;

  return (
    <div
      className="shrink-0"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      {/* Toggle button */}
      <button
        type="button"
        className="flex w-full items-center justify-between px-4 py-2 text-xs transition-colors rr-hover-bg"
        style={{ color: 'var(--c-text-secondary)' }}
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        aria-label="Toggle branch tree"
      >
        <div className="flex items-center gap-2">
          <svg
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="6" y1="3" x2="6" y2="15" />
            <circle cx="18" cy="6" r="3" />
            <circle cx="6" cy="18" r="3" />
            <path d="M18 9a9 9 0 01-9 9" />
          </svg>
          <span className="font-medium">Branches</span>
          <span
            className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 12%, transparent)',
              color: 'var(--c-accent)',
            }}
          >
            {localBranchPoints}
          </span>
        </div>
        <svg
          className={`h-3 w-3 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>

      {/* Collapsible tree panel */}
      {isOpen && (
        <div
          className="overflow-auto px-4 pb-3"
          style={{ maxHeight: '240px' }}
        >
          {isLoading ? (
            <div className="flex items-center gap-2 py-2">
              <svg
                className="h-3.5 w-3.5 animate-spin"
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
              >
                <circle
                  className="opacity-25"
                  cx="12"
                  cy="12"
                  r="10"
                  stroke="var(--c-text-secondary)"
                  strokeWidth="4"
                />
                <path
                  className="opacity-75"
                  fill="var(--c-text-secondary)"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                />
              </svg>
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                Loading branches...
              </span>
            </div>
          ) : error ? (
            <p
              className="py-2 text-[10px]"
              style={{ color: 'var(--c-danger)' }}
              role="alert"
            >
              {error}
            </p>
          ) : rootNodes.length === 0 ? (
            <p className="py-2 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
              No branches in this conversation
            </p>
          ) : (
            <div className="space-y-0.5">
              {rootNodes.map((node) => (
                <BranchTreeNode
                  key={node.id}
                  node={node}
                  depth={0}
                  activePathSet={activePathSet}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// BranchTreeNode — recursive tree node renderer
//
// Read-only, DELIBERATELY. The previous version threaded an `onNavigate` prop
// down to every node and no node ever called it: the row was `cursor-default`
// with no click handler. Rather than leave a prop that looks like an
// affordance, the plumbing is gone -- and the reason it is not wired up instead
// is a capability the server does not have. `NavigateBranch` moves ONE step
// among siblings (`direction: -1 | 1`); there is no request that means "show me
// THAT node", and the ‹ › control in BranchNavigator is already the exact shape
// of what the server can do. This panel answers "what branches exist and where
// am I", which nothing else in the product shows.
// ---------------------------------------------------------------------------

function BranchTreeNode({
  node,
  depth,
  activePathSet,
}: {
  node: TreeNodeData;
  depth: number;
  activePathSet: Set<string>;
}) {
  const isActive = activePathSet.has(node.id);
  const isBranchPoint = node.children.length > 1;
  const roleIcon = node.role === 'user' ? 'U' : node.role === 'assistant' ? 'A' : 'S';
  const roleColor = node.role === 'user' ? 'var(--c-accent)' : 'var(--c-text-secondary)';

  return (
    <div>
      <div
        className="flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors cursor-default"
        style={{
          marginLeft: depth * 12,
          backgroundColor: isActive
            ? 'color-mix(in srgb, var(--c-accent) 8%, transparent)'
            : 'transparent',
          borderLeft: isBranchPoint
            ? '2px solid var(--c-accent)'
            : '2px solid transparent',
        }}
      >
        {/* Role badge */}
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold"
          style={{
            backgroundColor: `color-mix(in srgb, ${roleColor} 15%, transparent)`,
            color: roleColor,
          }}
        >
          {roleIcon}
        </span>

        {/* Preview text */}
        <span
          className="flex-1 truncate text-[10px]"
          style={{
            color: isActive ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
            fontWeight: isActive ? 500 : 400,
          }}
        >
          {node.preview || '(empty)'}
        </span>

        {/* Branch indicator */}
        {isBranchPoint && (
          <span
            className="shrink-0 rounded-full px-1 py-0.5 text-[10px] font-medium"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 12%, transparent)',
              color: 'var(--c-accent)',
            }}
          >
            {node.children.length}
          </span>
        )}
      </div>

      {/* Child nodes */}
      {node.children.map((child) => (
        <BranchTreeNode
          key={child.id}
          node={child}
          depth={depth + 1}
          activePathSet={activePathSet}
        />
      ))}
    </div>
  );
}
