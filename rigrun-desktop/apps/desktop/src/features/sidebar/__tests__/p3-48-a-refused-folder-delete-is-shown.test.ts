// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-48 -- THE SERVER REFUSES AND NOBODY IS TOLD.
 *
 * The confirmation half of this row was fixed by P3-46, which gave
 * `conversation_count` and the folder list real values so the guard at
 * `folder-context-menu.tsx:171` can fire. The REFUSAL half was not.
 *
 * The server-side policy is deliberate and good: DELETE /folders/{id} refuses
 * with 400 *"cannot delete folder that contains sub-folders"* and offers
 * `?force=true` to orphan conversations to root. The client never showed it.
 * The reason was written down TWICE and rendered ZERO times:
 *
 *   * `folderStore.deleteFolder` set `error` on the store -- and nothing in
 *     the tree reads `useFolderStore(s => s.error)`, unlike the conversation
 *     and connector stores which both render theirs.
 *   * its one caller, `folder-node.tsx:164`, ended in
 *     `.catch(e => console.warn('Failed to delete folder:', e))`.
 *
 * So the user clicked Delete, nothing happened, and nothing explained why.
 *
 * The assertion is on the SERVER'S OWN SENTENCE, not merely on "a toast
 * appeared": the whole value of this path is that the backend said exactly
 * what was wrong, and `api.ts`'s envelope-provenance carrier already decided
 * that first-party text may be shown. A generic "Could not delete folder"
 * would satisfy a weaker test and would be the defect again in nicer words.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiFetch = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...a: unknown[]) => apiFetch(...a),
    // P0-218 / P0-228: under `...actual` an export nobody names is the REAL
    // one, and apiFetchRaw opens a socket. It throws rather than returning a
    // benign value so an unstubbed call is a visible failure, not a quiet
    // request to whatever is listening on :8787.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useFolderStore } from '../folderStore';
import { useToastStore } from '@/stores/toastStore';

const REFUSAL = 'cannot delete folder that contains sub-folders';

function refusal(): Error {
  const err = new Error('Request failed. Please try again.') as Error & {
    status?: number;
    serverMessage?: string;
  };
  err.status = 400;
  err.serverMessage = REFUSAL;
  return err;
}

describe('P3-48 a refused folder delete reaches the user', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    useToastStore.getState().reset();
    useFolderStore.setState({ folders: [] });
  });

  it("shows the server's own reason when the delete is refused", async () => {
    apiFetch.mockRejectedValueOnce(refusal());

    await expect(useFolderStore.getState().deleteFolder('f1')).rejects.toThrow();

    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(
      messages.join(' | '),
      'the delete was refused and the only place the reason went was console.warn',
    ).toContain(REFUSAL);
  });

  it('says nothing when the delete succeeds', async () => {
    apiFetch.mockResolvedValueOnce(undefined);
    await useFolderStore.getState().deleteFolder('f1');
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
