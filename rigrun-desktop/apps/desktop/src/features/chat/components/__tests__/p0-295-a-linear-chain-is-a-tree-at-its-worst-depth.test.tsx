// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// ---------------------------------------------------------------------------
// FINISH.md P0-295 — 10,000 MESSAGES OVERFLOWED THE STACK AND THE ERROR
// BOUNDARY ATE THE APP.
//
// WHAT WAS FILED, AND WHY IT SAT. 49H root-caused the symptom correctly:
// `chat-performance.spec.ts` fails at line 48, AFTER `seedMessages`, never at
// line 46 which waits on the same `[role="log"]` and passes; the page shows
// "Something went wrong / Maximum call stack size exceeded". It then named the
// clue exactly right — the fixture builds a 10,000-deep LINEAR `active_child_id`
// chain, and a linear chain is the degenerate case of a branch tree — and
// pointed at `packages/chat-engine/src/branch.ts` and `features/chat/
// visible-path.ts`.
//
// THE HYPOTHESIS WAS WRONG AND THE CLUE WAS RIGHT. Both named files are
// iterative: `getActivePath` is a `while` loop with a cycle-detecting `Set`
// (branch.ts), `conversationVisiblePath` is straight-line (visible-path.ts),
// and `groupMessages` / `flattenGroups` are `for` loops. Nothing there can
// overflow. The recursion is in the branch PANEL, which nobody looked at
// because the failing spec is about the message LIST:
//
//     BranchTree.tsx  countBranchPoints()
//       const walk = (node) => { ...; for (const c of node.children) walk(c); }
//
// It had no depth guard, no visited set and no iterative form, unlike the
// walk in branch.ts one directory over — the same concept, two
// implementations, one of them hardened and one of them not.
//
// WHY IT TAKES THE WHOLE APP RATHER THAN ONE ROW. `BranchTree` is rendered
// unconditionally for every non-empty conversation (chat-layout.tsx), as a
// SIBLING ABOVE `<MessageList>` — so it sits outside MessageList's per-row
// ErrorBoundary and under the app-level one. It subscribes to the entire
// message array, and `countBranchPoints` runs synchronously during render
// inside a `useMemo`. Ten thousand messages, one root, each node with exactly
// one child: depth 10,000, one stack frame per level, RangeError.
//
// THIS IS NOT ONLY A TEST FIXTURE'S PROBLEM. A user who never branches
// produces precisely this shape — every message the single child of the last —
// and 10,000 messages is a heavy but real conversation, on the surface P3-45
// made reachable by joining pagination. The fixture is the degenerate case
// arriving early, not an artificial one.
// ---------------------------------------------------------------------------

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBearerToken: vi.fn().mockResolvedValue('t'),
    apiFetch: vi.fn(async () => {
      throw new Error('apiFetch is not stubbed in this test; it must not reach the network');
    }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw is not stubbed in this test; it must not reach the network');
    }),
  };
});

import { BranchTree } from '../BranchTree';
import { useConversationStore } from '@/stores/conversationStore';
import type { Message } from '@rigrun/chat-engine';

/**
 * The e2e fixture's shape, exactly: a LINEAR chain. `alternatingTurns` +
 * `seedMessages` give every message id `seed-msg-i`, `parent_id` `seed-msg-i-1`
 * and `active_child_id` `seed-msg-i+1`, so the tree is one root and a single
 * spine `count` deep.
 */
function linearChain(count: number): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `seed-msg-${i}`,
    conversation_id: 'conv-1',
    parent_id: i === 0 ? null : `seed-msg-${i - 1}`,
    active_child_id: i === count - 1 ? null : `seed-msg-${i + 1}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: { type: 'text', text: `Performance test message ${i + 1}.` },
    created_at: new Date(Date.now() - (count - i) * 1000).toISOString(),
    status: 'delivered',
  })) as unknown as Message[];
}

/** A chain with one real fork in it, so the panel has something to draw. */
function chainWithOneFork(count: number): Message[] {
  const msgs = linearChain(count);
  // A sibling of seed-msg-2, sharing its parent. That makes seed-msg-1 the one
  // node in the tree with two children.
  return [
    ...msgs,
    {
      id: 'seed-msg-fork',
      conversation_id: 'conv-1',
      parent_id: 'seed-msg-1',
      active_child_id: null,
      role: 'user',
      content: { type: 'text', text: 'The edited version of the question.' },
      created_at: new Date().toISOString(),
      status: 'delivered',
    } as unknown as Message,
  ];
}

function seed(messages: Message[]) {
  useConversationStore.setState({
    messages,
    activeConversationId: 'conv-1',
    activeConversation: { id: 'conv-1', root_id: 'seed-msg-0' } as never,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  useConversationStore.setState({ messages: [], activeConversation: null });
});

describe('P0-295 — a linear chain is a tree at its worst depth', () => {
  // THE DEFECT. Before the fix this throws RangeError out of render, which in
  // the app is caught by the top-level ErrorBoundary and replaces the whole
  // window with "Something went wrong".
  it('survives the 10,000-message chain the performance fixture builds', () => {
    seed(linearChain(10_000));
    expect(() => render(<BranchTree conversationId="conv-1" />)).not.toThrow();
  });

  // The depth at which the old walk died is machine- and build-dependent, so a
  // second, much deeper case pins that the fix is structural (no recursion at
  // all) rather than a raised limit that a bigger conversation walks past.
  it('is not merely deeper — 100,000 is a chain no stack would hold', () => {
    seed(linearChain(100_000));
    expect(() => render(<BranchTree conversationId="conv-1" />)).not.toThrow();
  });

  // ...AND STILL COUNTS CORRECTLY. A crash fixed by returning the wrong number
  // would hide the panel on conversations that do have branches, which is the
  // feature disappearing rather than the defect closing.
  it('still finds the branch point in a deep chain that has one', () => {
    seed(chainWithOneFork(5_000));
    render(<BranchTree conversationId="conv-1" />);
    // One branch point => the panel renders. `localBranchPoints === 0` is the
    // component's own early return, so its presence IS the count assertion.
    expect(screen.getByLabelText('Toggle branch tree')).toBeTruthy();
  });

  it('still renders nothing for a chain with no branch point at all', () => {
    seed(linearChain(5_000));
    const { container } = render(<BranchTree conversationId="conv-1" />);
    expect(container.textContent).toBe('');
  });
});
