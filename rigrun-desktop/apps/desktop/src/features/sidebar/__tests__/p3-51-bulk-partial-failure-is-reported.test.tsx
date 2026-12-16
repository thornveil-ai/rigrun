// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-51 — "a partial bulk failure is reported"
//
// `batchedPromiseAll` ran `await fn(items[current])` bare inside its worker
// loop. One rejection ended that worker, so with concurrency 5 a single
// failure silently skipped the rest of that worker's share of the batch --
// roughly an eighth of a 40-item selection. `Promise.all` then rejected into
// a catch block whose entire body was the comment "Errors captured in store".
//
// The user saw the selection clear and had no way to find out which
// conversations had not moved.
//
// Two things are asserted here, and the old implementation fails both:
//   1. every item is ATTEMPTED, not just the ones before the first failure
//   2. the partial failure becomes text the user can read
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const archived: string[] = [];
let failOn: Set<string> = new Set();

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

import { BulkActionBar } from '../bulk-action-bar';
import { useBulkSelectionStore } from '../bulkSelectionStore';
import { useConversationStore } from '@/stores/conversationStore';
import { useToastStore } from '@/stores/toastStore';

const IDS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10'];

beforeEach(() => {
  archived.length = 0;
  failOn = new Set();

  useBulkSelectionStore.setState({
    selectedIds: new Set(IDS),
    isSelecting: true,
  } as never);

  useToastStore.setState({ toasts: [] } as never);

  useConversationStore.setState({
    updateConversation: async (id: string) => {
      archived.push(id);
      if (failOn.has(id)) throw new Error('backend said no');
    },
  } as never);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderBar() {
  render(<BulkActionBar allConversationIds={IDS} />);
}

describe('P3-51: a bulk operation attempts every item', () => {
  // The stranding pattern has to be chosen deliberately. The five workers
  // share one index, so ONE dying just leaves the survivors to drain the rest
  // -- a single failure is not observable from the outside, and a test using
  // one passes on the broken implementation too (measured: it did).
  //
  // Every worker has to die for work to be stranded. With concurrency 5 the
  // workers begin on the first five ids, so failing exactly those kills all
  // five before any of them reaches item six: the old implementation attempts
  // 5 of 10 and abandons the other half in silence.
  it('attempts all ten when every worker is killed on its first item', async () => {
    failOn = new Set(['c1', 'c2', 'c3', 'c4', 'c5']);

    renderBar();
    fireEvent.click(screen.getByText('Archive'));

    await waitFor(() => {
      expect(archived.length).toBe(IDS.length);
    });
    expect([...archived].sort()).toEqual([...IDS].sort());
  });

  it('attempts all ten when everything fails', async () => {
    failOn = new Set(IDS);

    renderBar();
    fireEvent.click(screen.getByText('Archive'));

    await waitFor(() => {
      expect(archived.length).toBe(IDS.length);
    });
  });

  // Positive control: a single failure was never observable through the item
  // count, and must not become a false signal now.
  it('attempts all ten when only one fails', async () => {
    failOn = new Set(['c2']);

    renderBar();
    fireEvent.click(screen.getByText('Archive'));

    await waitFor(() => {
      expect(archived.length).toBe(IDS.length);
    });
  });
});

describe('P3-51: a partial bulk failure is reported', () => {
  it('raises a toast naming how many did not go through', async () => {
    failOn = new Set(['c2', 'c7']);

    renderBar();
    fireEvent.click(screen.getByText('Archive'));

    await waitFor(() => {
      expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
    });

    const [toast] = useToastStore.getState().toasts;
    // Pre-fix: zero toasts. The catch block was empty.
    expect(toast.message).toContain('2');
    expect(toast.message).toContain('10');
    expect(toast.type).toBe('warning');
  });

  it('calls a total failure an error, not a warning', async () => {
    failOn = new Set(IDS);

    renderBar();
    fireEvent.click(screen.getByText('Archive'));

    await waitFor(() => {
      expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
    });

    expect(useToastStore.getState().toasts[0].type).toBe('error');
  });

  it('stays quiet when everything worked', async () => {
    renderBar();
    fireEvent.click(screen.getByText('Archive'));

    await waitFor(() => {
      expect(archived.length).toBe(IDS.length);
    });

    // Success is not an event worth interrupting for; the defect was silence
    // on FAILURE, not the absence of congratulation.
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
