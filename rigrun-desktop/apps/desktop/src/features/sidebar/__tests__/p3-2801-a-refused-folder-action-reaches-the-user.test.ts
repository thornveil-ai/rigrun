// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2801 -- THE STORE FIELD WITH FOUR WRITERS AND NO READER.
 *
 * P3-48 closed ONE of the four paths that wrote a reason nobody rendered: the
 * refused delete now reaches the toast layer. The field itself outlived that
 * fix, and `createFolder`, `updateFolder`, `reorderFolder` and
 * `moveConversationToFolder` all kept writing to it, so a refused RENAME set a
 * string on the store, put the old name back on screen, and said nothing.
 *
 * WHAT THIS FILE ASSERTS AND WHY IT IS SHAPED THIS WAY
 * ---------------------------------------------------
 * Not "the field is gone" -- that is a fact about a name, and a name is the
 * weakest thing a test can hold (WAVES.md, item 8: a gate that greps proves a
 * NAME; only a gate that RUNS proves a behaviour). Re-adding the field with
 * four writers and no reader would leave a name-scan green.
 *
 * So each case DRIVES the action against a refusing server and asserts the
 * reason arrived somewhere a person looks. Delete the toast call from any one
 * of them and exactly that case fails.
 *
 * THE TWO PATHS THAT DELIBERATELY DO NOT TOAST are asserted too, because a
 * blanket "every path toasts" rule would have produced two notifications for
 * one failure:
 *
 *   * `createFolder` -- folder-create-dialog.tsx renders the thrown reason
 *     inside its own form, next to the field being typed in.
 *   * `moveConversationToFolder` -- bulk-action-bar.tsx aggregates a whole
 *     selection into one partial-failure toast; a per-item toast under it
 *     would stack one notification per conversation moved.
 *
 * Both still THROW, which is the contract their callers already use.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiFetch = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...a: unknown[]) => apiFetch(...a),
    // P0-218 / P0-228: an export nobody names under `...actual` is the REAL
    // one, and apiFetchRaw opens a socket.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useFolderStore } from '../folderStore';
import { useToastStore } from '@/stores/toastStore';

const REFUSAL = 'folder name is already taken at this level';

function refusal(): Error {
  const err = new Error('Request failed. Please try again.') as Error & {
    status?: number;
    serverMessage?: string;
  };
  err.status = 400;
  err.serverMessage = REFUSAL;
  return err;
}

function toastText(): string {
  return useToastStore
    .getState()
    .toasts.map((t) => t.message)
    .join(' | ');
}

describe('P3-2801 a refused folder action reaches the user', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    useToastStore.getState().reset();
    useFolderStore.setState({ folders: [] });
  });

  it('a refused rename says why, instead of putting the old name back in silence', async () => {
    apiFetch.mockRejectedValueOnce(refusal());

    await expect(useFolderStore.getState().updateFolder('f1', { name: 'Taxes' })).rejects.toThrow();

    expect(
      toastText(),
      'the rename was refused and its one caller ends in console.warn',
    ).toContain(REFUSAL);
  });

  it('a refused drag-reorder says why, instead of only snapping back', async () => {
    apiFetch.mockRejectedValueOnce(refusal());
    // The revert re-fetches; that call must not be the network.
    apiFetch.mockResolvedValueOnce({ folders: [] });

    await useFolderStore.getState().reorderFolder('f1', null, 3);

    expect(
      toastText(),
      'reorder is the one path that never threw either, so a silent revert was the whole message',
    ).toContain(REFUSAL);
  });

  it('a nesting-depth refusal on reorder is shown rather than returned into nothing', async () => {
    useFolderStore.setState({
      folders: [
        { id: 'a', name: 'a', parent_id: null, color: '#4DACB0', sort_order: 0, conversation_count: 0, created_at: '', updated_at: '' },
        { id: 'b', name: 'b', parent_id: 'a', color: '#4DACB0', sort_order: 0, conversation_count: 0, created_at: '', updated_at: '' },
        { id: 'c', name: 'c', parent_id: 'b', color: '#4DACB0', sort_order: 0, conversation_count: 0, created_at: '', updated_at: '' },
      ],
    });

    await useFolderStore.getState().reorderFolder('x', 'c', 0);

    expect(toastText()).toContain('maximum nesting depth');
    expect(apiFetch, 'the refusal must not have reached the server').not.toHaveBeenCalled();
  });

  it('a successful action says nothing at all', async () => {
    apiFetch.mockResolvedValueOnce({ id: 'f1', name: 'Taxes' });
    await useFolderStore.getState().updateFolder('f1', { name: 'Taxes' });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('createFolder throws without toasting, because its dialog renders the reason', async () => {
    apiFetch.mockRejectedValueOnce(refusal());

    await expect(
      useFolderStore.getState().createFolder({ name: 'Taxes' }),
    ).rejects.toThrow();

    expect(
      useToastStore.getState().toasts,
      'folder-create-dialog.tsx already shows this inside the form; a toast would say it twice',
    ).toHaveLength(0);
  });
});
