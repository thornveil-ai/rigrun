// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-28.
//
// This file was ~470 lines and entirely green over a store the application
// could not reach. Six of the store's seven actions had no caller anywhere
// (`loadBranchTree`, `setActivePath`, `clearBranches`, `clearInactiveBranches`,
// `createBranch`, plus the `branchTrees`/`activePaths` cache and the LRU that
// existed only to bound it), and these tests were the only thing that had ever
// executed them. `createBranch`'s case asserted that a rejected request is
// swallowed -- which is exactly what it did, against `/messages/:id/branch`, a
// route go-server does not register.
//
// That is why the row's acceptance is "no store action ships with tests but no
// callers": tests over unreachable code are not coverage, they are a report
// that the feature works. The store is now `navigateBranch` + `isNavigating` +
// `reset` -- what BranchNavigator's ‹ › calls -- and this file tests that.
//
// SAFETY: `@/lib/api` is mocked so `apiFetch` never opens a socket, and on top
// of that the global `fetch` is replaced with a recorder that RECORDS the URL
// and THROWS. There is no stubbed success, so nothing here can rest on a
// fabricated answer, and the last case asserts the recorder saw nothing.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockApiFetch, mockSetActiveConversation } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockSetActiveConversation: vi.fn().mockResolvedValue(undefined),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:9999'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:9999'),
    API_BASE: 'http://127.0.0.1:9999/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

// Mock @rigrun/shared/sanitize to prevent transitive import failures when
// conversationStore.ts is resolved by vitest before the mock takes effect.
vi.mock('@rigrun/shared/sanitize', () => ({
  sanitizeTextInput: (s: string) => s,
  // FINISH.md P0-1681: ingestMessage now filters stored message text.
  // Pass-through here -- the filter has its own tests.
  sanitizeMessageText: (s: string) => s,
}));

// Stores that conversationStore transitively imports
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: { getState: vi.fn().mockReturnValue({}) },
}));
vi.mock('@/stores/researchStore', () => ({
  useResearchStore: { getState: vi.fn().mockReturnValue({}) },
}));

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: {
    getState: () => ({
      setActiveConversation: mockSetActiveConversation,
    }),
  },
}));

import { useBranchStore } from '../branchStore';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  useBranchStore.getState().reset();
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
  vi.unstubAllGlobals();
});

describe('branchStore', () => {
  it('starts not navigating', () => {
    expect(useBranchStore.getState().isNavigating).toBe(false);
  });

  describe('navigateBranch', () => {
    it('asks the server to move one sibling forward, then re-reads the conversation', async () => {
      mockApiFetch.mockResolvedValueOnce({
        new_active_id: 'msg-3',
        active_path: ['msg-1', 'msg-3'],
      });

      await useBranchStore.getState().navigateBranch('conv-1', 'msg-2', 1);

      expect(mockApiFetch).toHaveBeenCalledWith(
        '/conversations/conv-1/branches/navigate',
        {
          method: 'POST',
          body: JSON.stringify({ message_id: 'msg-2', direction: 1 }),
        },
      );

      // The re-read is the whole point: the server repointed the parent's
      // active_child_id, and the transcript renders from the conversation
      // store's messages. Without it the arrows would move a pointer nobody is
      // looking at.
      expect(mockSetActiveConversation).toHaveBeenCalledWith('conv-1');
      expect(useBranchStore.getState().isNavigating).toBe(false);
    });

    it('asks the server to move one sibling back', async () => {
      mockApiFetch.mockResolvedValueOnce({
        new_active_id: 'msg-2',
        active_path: ['msg-1', 'msg-2'],
      });

      await useBranchStore.getState().navigateBranch('conv-1', 'msg-3', -1);

      expect(mockApiFetch).toHaveBeenCalledWith(
        '/conversations/conv-1/branches/navigate',
        {
          method: 'POST',
          body: JSON.stringify({ message_id: 'msg-3', direction: -1 }),
        },
      );
    });

    it('does NOT re-read the conversation when the server refuses the move', async () => {
      // go-server answers ErrBoundaryReached / ErrNoSiblings here. The store no
      // longer keeps a local copy of the active path, so there is nothing to
      // roll back -- but it must also not tell the conversation store to
      // reload, which would flash the transcript for a move that never
      // happened.
      mockApiFetch.mockRejectedValueOnce(new Error('already at boundary of sibling list'));

      await useBranchStore.getState().navigateBranch('conv-1', 'msg-2', 1);

      expect(mockSetActiveConversation).not.toHaveBeenCalled();
      expect(useBranchStore.getState().isNavigating).toBe(false);
    });
  });

  describe('reset', () => {
    it('returns to the initial state', () => {
      useBranchStore.setState({ isNavigating: true });
      useBranchStore.getState().reset();
      expect(useBranchStore.getState().isNavigating).toBe(false);
    });
  });

  it('never lets a request reach a real backend', () => {
    expect(escaped).toEqual([]);
  });
});
