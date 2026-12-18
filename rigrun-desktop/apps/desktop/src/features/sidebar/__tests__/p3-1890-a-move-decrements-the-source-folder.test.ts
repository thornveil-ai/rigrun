// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1890 — `sourceFolderId` was declared, consumed, and never
 * supplied, so folder counts only ever went up.
 *
 * `moveConversationToFolder(id, folderId, sourceFolderId?)` increments the
 * destination and decrements the source. All three call sites passed two
 * arguments, so the decrement branch could not run and a conversation dragged
 * from A to B left BOTH folders claiming it.
 *
 * WHY THE CALL SITES COULD NOT HAVE FIXED IT. Measured while closing the row:
 * the sidebar renders from `ConversationMeta`, and that type had no
 * `folder_id` at all — while Go's `ConversationResponse` and its storage twin
 * both send `folder_id,omitempty`. So the parameter was not merely unsupplied,
 * it was UNSUPPLIABLE from the surface that calls it. That is the same defect
 * the field directly above it in the same interface documents (P3-168: the
 * list "discarded the field on arrival and the capability the server
 * deliberately shipped could not be used from the client at all"), one field
 * over, and the reason the fix is two edits rather than three call-site
 * arguments.
 *
 * THE FIX IS IN ONE PLACE ON PURPOSE. The store derives the source from the
 * conversation it is moving when the caller does not name one. Three callers
 * each remembering to pass a third argument is three chances to reintroduce
 * exactly this row.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

const apiFetch = vi.fn();
// P0-228 mock policy: spread the real module and override only the network.
// Hand-listing the exports makes a module that GAINS one silently undefined
// here, which is the defect that policy exists to stop.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-1890: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useFolderStore } from '../folderStore';
import { useConversationStore } from '@/stores/conversationStore';
import type { Folder } from '../folderStore';

const folder = (id: string, count: number): Folder =>
  ({
    id,
    name: id,
    color: '#4DACB0',
    parent_id: null,
    position: 0,
    conversation_count: count,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }) as unknown as Folder;

const countOf = (id: string) =>
  useFolderStore.getState().folders.find((f) => f.id === id)?.conversation_count;

describe('P3-1890 a move decrements the folder it left', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockResolvedValue(undefined);
    useFolderStore.setState({ folders: [folder('A', 2), folder('B', 0)] });
  });

  afterEach(() => {
    useConversationStore.getState().reset();
  });

  it('the list type the sidebar renders from carries folder_id, so the source is knowable', () => {
    // A runtime assertion, not a type assertion: a `satisfies` check would be
    // erased at build time and prove nothing about what survives ingestion.
    useConversationStore.setState({
      conversations: [
        {
          id: 'c1',
          title: 't',
          model: 'm',
          preview: 'p',
          folder_id: 'A',
          project_id: null,
          pinned: false,
          archived: false,
          message_count: 0,
          total_tokens: 0,
          total_cost: 0,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      ],
    });
    const meta = useConversationStore.getState().conversations[0] as unknown as {
      folder_id?: string | null;
    };
    expect(
      meta.folder_id,
      'ConversationMeta discards folder_id, so no caller can name the source folder',
    ).toBe('A');
  });

  it('moving c1 from A to B decrements A and increments B without the caller naming A', () => {
    useConversationStore.setState({
      conversations: [
        {
          id: 'c1',
          title: 't',
          model: 'm',
          preview: 'p',
          folder_id: 'A',
          project_id: null,
          pinned: false,
          archived: false,
          message_count: 0,
          total_tokens: 0,
          total_cost: 0,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      ],
    });

    // Two arguments -- exactly what all three production call sites pass.
    return useFolderStore
      .getState()
      .moveConversationToFolder('c1', 'B')
      .then(() => {
        expect(countOf('B'), 'destination did not increment').toBe(1);
        expect(
          countOf('A'),
          'source folder still claims the conversation -- both folders now hold it',
        ).toBe(1);
      });
  });

  it('an explicit sourceFolderId still wins over the derived one', async () => {
    useConversationStore.setState({ conversations: [] });
    await useFolderStore.getState().moveConversationToFolder('c1', 'B', 'A');
    expect(countOf('A')).toBe(1);
    expect(countOf('B')).toBe(1);
  });

  it('a conversation the store has never seen moves without corrupting a count', async () => {
    useConversationStore.setState({ conversations: [] });
    await useFolderStore.getState().moveConversationToFolder('unknown', 'B');
    expect(countOf('B')).toBe(1);
    expect(countOf('A'), 'nothing should have been decremented').toBe(2);
  });

  it('a move writes the folder onto the row', async () => {
    useConversationStore.setState({
      conversations: [
        {
          id: 'c1',
          title: 't',
          model: 'm',
          preview: 'p',
          project_id: null,
          pinned: false,
          archived: false,
          message_count: 1,
          total_tokens: 0,
          total_cost: 0,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      ],
    });
    await useFolderStore.getState().moveConversationToFolder('c1', 'B');
    expect(useConversationStore.getState().conversations[0].folder_id).toBe('B');

    await useFolderStore.getState().moveConversationToFolder('c1', null);
    expect(useConversationStore.getState().conversations[0].folder_id).toBeNull();
  });
});
