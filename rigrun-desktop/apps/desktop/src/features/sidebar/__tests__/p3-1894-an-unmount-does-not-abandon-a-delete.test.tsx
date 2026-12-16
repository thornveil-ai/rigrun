// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1894 — a delete the user watched succeed did not happen if the
 * sidebar unmounted first.
 *
 * `useUndoDelete`'s cleanup `clearTimeout`ed every pending delete and cleared
 * the map WITHOUT calling `commitDelete`. Inside the 5 s undo window an
 * unmount therefore abandoned the operation: the row was already hidden
 * locally, the backend never heard, and there was no restore — the
 * conversation reappeared on the next fetch with no explanation.
 *
 * THE CORRECT CLEANUP IS COMMIT, NOT CANCEL. The user's last instruction was
 * delete. The timer exists to offer a REVERSAL, not to make the outcome depend
 * on whether they navigated away; an undo that happens because you changed
 * screens is not an undo, it is a coin toss the user cannot see.
 *
 * WHAT THIS DOES NOT CLOSE, stated rather than implied: closing the WINDOW is
 * not an unmount. A `beforeunload` commit would start a fetch the process may
 * not live long enough to finish, so it would be a control that reports
 * success without carrying the property — this file's own subject. That half
 * needs a durable queue and is named in the row rather than faked here.
 */

import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => undefined),
    // P0-228: a spread that leaves apiFetchRaw live lets a real request out.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-1894: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useUndoDelete } from '../use-undo-delete';
import { useConversationStore } from '@/stores/conversationStore';

// Typed to the store's real signature -- `deleteConversation: (id: string)
// => Promise<void>`. An untyped `vi.fn()` makes `mock.calls[0]` an EMPTY
// tuple, so `calls[0][0]` does not compile; silencing that with `as any`
// would give up the one check that catches this spy being wired to a
// different function than the one under test.
const deleteSpy = vi.fn<(id: string) => Promise<void>>(async () => {});

function Harness({ onReady }: { onReady: (api: ReturnType<typeof useUndoDelete>) => void }) {
  const api = useUndoDelete();
  React.useEffect(() => {
    onReady(api);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.deleteConversation, api.undoDelete]);
  return null;
}

beforeEach(() => {
  deleteSpy.mockClear();
  useConversationStore.setState({ deleteConversation: deleteSpy });
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

describe('P3-1894 unmounting mid-undo-window honours the delete', () => {
  it('a pending delete is committed when the sidebar unmounts', async () => {
    let api!: ReturnType<typeof useUndoDelete>;
    const view = render(<Harness onReady={(a) => (api = a)} />);

    await act(async () => {
      api.deleteConversation('conv-1', 'Rust ownership');
    });
    expect(deleteSpy, 'the delete should still be reversible at this point').not.toHaveBeenCalled();

    await act(async () => {
      view.unmount();
    });

    expect(
      deleteSpy.mock.calls.map((c) => c[0]),
      'the row was hidden locally and the backend never heard — no restore, and it ' +
        'reappears on the next fetch with no explanation',
    ).toEqual(['conv-1']);
    vi.useRealTimers();
    cleanup();
  });

  it('an EXPLICIT undo before the unmount is still an undo', async () => {
    let api!: ReturnType<typeof useUndoDelete>;
    const view = render(<Harness onReady={(a) => (api = a)} />);

    await act(async () => {
      api.deleteConversation('conv-2', 'Keep me');
    });
    await act(async () => {
      api.undoDelete('conv-2');
    });
    await act(async () => {
      view.unmount();
    });

    expect(
      deleteSpy,
      'commit-on-unmount must not resurrect a delete the user cancelled — that ' +
        'would be the same defect pointed the other way',
    ).not.toHaveBeenCalled();
    vi.useRealTimers();
    cleanup();
  });

  it('the timer still commits on its own when nothing unmounts', async () => {
    let api!: ReturnType<typeof useUndoDelete>;
    render(<Harness onReady={(a) => (api = a)} />);

    await act(async () => {
      api.deleteConversation('conv-3', 'Goes away');
    });
    await act(async () => {
      vi.advanceTimersByTime(5_100);
      await Promise.resolve();
    });

    expect(deleteSpy.mock.calls.map((c) => c[0])).toEqual(['conv-3']);
    vi.useRealTimers();
    cleanup();
  });
});
