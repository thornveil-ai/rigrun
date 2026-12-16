// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-51 (3) — the "Deleting..." placeholder never rendered
//
// conversation-item.tsx has a whole branch for a row that is pending
// deletion, and it was unreachable. `useUndoDelete().isPendingDelete` was a
// `useCallback(..., [])` reading a ref: a function whose identity never
// changed, over storage whose mutation schedules no render. ConversationList
// is a bare `React.memo`, and across a softDelete every other prop it
// receives is reference-identical, so the shallow compare bailed and
// `isPendingDelete(conv.id)` was never re-evaluated for the newly-pending id.
//
// The measured symptom: at t+0.4s and t+2.4s the row looked entirely normal,
// then vanished at t=5s when the delete committed. The five-second undo
// window existed and gave the user no sign of itself.
//
// This test mounts the REAL memoised ConversationList against the REAL hook
// and calls the hook's real delete. It is deliberately NOT a direct render of
// ConversationItem with `isPendingDelete={true}` -- that prop was always
// honoured; the defect was that nothing ever passed it, and a test that
// passes it itself would go green on the broken tree.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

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
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

// ConversationList is virtualised (@tanstack/react-virtual), and jsdom has no
// ResizeObserver and reports every element as zero-height -- so the real
// virtualiser concludes nothing is on screen and renders an empty spacer.
//
// The virtualiser is replaced with a pass-through that yields every row. That
// is infrastructure, not the subject: the defect under test is at
// ConversationList's OWN memo boundary, which is upstream of anything the
// virtualiser does, so a broken tree still fails here (proven by reverting
// use-undo-delete.ts and watching all three go red).
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: (i: number) => number }) => {
    let start = 0;
    const items = Array.from({ length: count }, (_, index) => {
      const size = estimateSize(index);
      const row = { index, key: index, start, size, end: start + size, lane: 0 };
      start += size;
      return row;
    });
    return {
      getVirtualItems: () => items,
      getTotalSize: () => start,
      scrollToIndex: () => {},
      measureElement: () => {},
    };
  },
}));

import { ConversationList } from '../conversation-list';
import { useUndoDelete } from '../use-undo-delete';
import enSidebar from '../../../locales/en/sidebar.json';

const CONVERSATIONS = [
  {
    id: 'c1',
    user_id: 'u1',
    title: 'Thermal detector tuning',
    model: 'gemma4:e4b',
    classification: 'UNCLASSIFIED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  },
  {
    id: 'c2',
    user_id: 'u1',
    title: 'Sandbox exit codes',
    model: 'gemma4:e4b',
    classification: 'UNCLASSIFIED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  },
] as unknown as React.ComponentProps<typeof ConversationList>['conversations'];

// The smallest possible stand-in for the Sidebar's ownership of the hook: it
// owns useUndoDelete and hands `isPendingDelete` to the memoised list, exactly
// as sidebar.tsx does. Every other prop is a stable literal, which is the
// condition that made the memo bail in production.
let triggerDelete: (id: string, title: string) => void = () => {};

const NOOP = () => {};

function Host() {
  const { deleteConversation, isPendingDelete } = useUndoDelete();
  triggerDelete = deleteConversation;

  return (
    <ConversationList
      conversations={CONVERSATIONS}
      activeConversationId={null}
      focusedIndex={-1}
      focusOffset={0}
      isPendingDelete={isPendingDelete}
      onSelect={NOOP}
      onContextAction={NOOP}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('P3-51: a row pending deletion says so', () => {
  it('shows the Deleting placeholder for the row that was deleted', () => {
    render(<Host />);

    expect(screen.getByText('Thermal detector tuning')).toBeInTheDocument();
    expect(screen.queryByText(enSidebar['item.deleting'])).not.toBeInTheDocument();

    act(() => {
      triggerDelete('c1', 'Thermal detector tuning');
    });

    // Pre-fix: the memo bailed, this row re-rendered never, and the title was
    // still on screen until the commit removed it five seconds later.
    expect(screen.getByText(enSidebar['item.deleting'])).toBeInTheDocument();
    expect(screen.queryByText('Thermal detector tuning')).not.toBeInTheDocument();
  });

  it('leaves the other rows alone', () => {
    render(<Host />);

    act(() => {
      triggerDelete('c1', 'Thermal detector tuning');
    });

    expect(screen.getByText('Sandbox exit codes')).toBeInTheDocument();
    expect(screen.getAllByText(enSidebar['item.deleting'])).toHaveLength(1);
  });

  it('puts the row back when the delete is undone', () => {
    let undo: (id: string) => void = () => {};

    function UndoHost() {
      const { deleteConversation, undoDelete, isPendingDelete } = useUndoDelete();
      triggerDelete = deleteConversation;
      undo = undoDelete;
      return (
        <ConversationList
          conversations={CONVERSATIONS}
          activeConversationId={null}
          focusedIndex={-1}
          focusOffset={0}
          isPendingDelete={isPendingDelete}
          onSelect={NOOP}
          onContextAction={NOOP}
        />
      );
    }

    render(<UndoHost />);

    act(() => {
      triggerDelete('c1', 'Thermal detector tuning');
    });
    expect(screen.getByText(enSidebar['item.deleting'])).toBeInTheDocument();

    act(() => {
      undo('c1');
    });

    // The undo window is only useful if the row comes back, and it can only
    // come back through the same re-render path the placeholder needed.
    expect(screen.getByText('Thermal detector tuning')).toBeInTheDocument();
    expect(screen.queryByText(enSidebar['item.deleting'])).not.toBeInTheDocument();
  });
});
