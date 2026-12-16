// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-28 -- "BranchTree is a closed loop that can never render."
//
// Verified at HEAD before anything was changed, by rendering it: with a
// conversation containing a real branch point in the store, the component
// returned null and no toggle existed to open. The loop the row describes:
//
//   return null unless branchTree or treeNodes is non-empty
//     branchTree <- branchStore.branchTrees[id]  <- loadBranchTree(), 0 callers
//     treeNodes  <- branches <- fetchBranches(), runs only if isOpen
//     isOpen     <- starts false; its only setter is BELOW that early return
//
// The gate is now computed from the conversation store -- a branch point is a
// message with more than one child -- which is the same array the transcript is
// rendered from and the same one BranchNavigator counts siblings in. So the
// panel is present exactly when a branch is, and absent when none is.
//
// SAFETY: the whole point of the first case is that the panel renders with NO
// network at all, so `fetch` is a recorder that RECORDS the URL and THROWS, and
// the last case asserts it saw nothing. A live backend on :8787 is unreachable
// from here by construction: nothing may return a fabricated success.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

import { BranchTree } from '../BranchTree';
import { useConversationStore } from '@/stores/conversationStore';

const ROOT = 'msg_root';

function m(
  id: string,
  role: string,
  text: string,
  parent: string | null,
  activeChild: string | null = null,
) {
  return {
    id,
    conversation_id: 'conv_1',
    parent_id: parent,
    active_child_id: activeChild,
    role,
    content: { type: 'text', text },
    created_at: '2026-08-01T10:00:00Z',
    status: 'delivered',
    metadata: null,
  };
}

/** A linear conversation: root -> question -> answer. No branch point. */
const LINEAR = [
  m(ROOT, 'system', '', null, 'msg_q'),
  m('msg_q', 'user', 'What is the pier depth?', ROOT, 'msg_a'),
  m('msg_a', 'assistant', 'Sixteen feet.', 'msg_q'),
];

/**
 * The same conversation after the question was edited once.
 *
 * root now has two children, which is a branch point, and its active_child_id
 * points at the newer of them. This is the tree go-server's AddMessage leaves
 * behind (internal/chat/service.go) and, since P3-58, the tree the client store
 * retains instead of truncating.
 */
const BRANCHED = [
  m(ROOT, 'system', '', null, 'msg_q2'),
  m('msg_q', 'user', 'What is the pier depth?', ROOT, 'msg_a'),
  m('msg_a', 'assistant', 'Sixteen feet.', 'msg_q'),
  m('msg_q2', 'user', 'What is the pier depth at low tide?', ROOT, 'msg_a2'),
  m('msg_a2', 'assistant', 'Eleven feet at low tide.', 'msg_q2'),
];

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

function seed(messages: unknown[]) {
  useConversationStore.setState({
    activeConversationId: 'conv_1',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    activeConversation: { id: 'conv_1', root_id: ROOT } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messages: messages as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
}

beforeEach(() => {
  escaped = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('P3-28 -- the branch tree is reachable', () => {
  it('renders its toggle when the conversation contains a branch point', () => {
    seed(BRANCHED);
    render(<BranchTree conversationId="conv_1" />);

    // THE DEFECT: this returned null for every conversation that ever existed,
    // so the toggle below could not be clicked, so the fetch behind it never
    // ran, so the state its render gate read stayed empty.
    const toggle = screen.getByLabelText('Toggle branch tree');
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Counted from the store, not from a fetch: root has two children.
    expect(screen.getByText('1')).toBeTruthy();
  });

  it('renders nothing for a conversation with no branch', () => {
    seed(LINEAR);
    const { container } = render(<BranchTree conversationId="conv_1" />);

    // The old early return was right about linear conversations and wrong about
    // every other kind. Keeping it right about this one is half the fix.
    expect(container.firstChild).toBeNull();
    expect(screen.queryByLabelText('Toggle branch tree')).toBeNull();
  });

  it('decides all of that without a request', () => {
    seed(BRANCHED);
    render(<BranchTree conversationId="conv_1" />);
    // A gate that needs the network cannot open the panel that triggers the
    // network. That circularity WAS the bug.
    expect(escaped).toEqual([]);
  });
});
