// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-70 -- RETRY WAS A CHECK THAT COULD NOT PASS.
 *
 * `retryUpload` opens with `if (!item.file) return 'file reference was
 * released. Please re-attach'`. Both paths that write `status: 'failed'` after
 * a real upload attempt set `file: null` in the SAME object literal, under the
 * comment "Release even on failure". So there was no reachable state of
 * failed-with-a-file: the Retry button rendered on exactly the condition that
 * guaranteed it would refuse, forever, and `uploadAll` re-picked failed items
 * and re-failed them for the same reason.
 *
 * The two assertions are the two halves of that:
 *
 *   1. A failure leaves the File in place. This is the one status where the
 *      File is the thing the feature needs; releasing it there is releasing it
 *      at the only moment it still has a job.
 *   2. Retry after a failure actually uploads. Asserting (1) alone would pass
 *      against a store that keeps the File and still refuses, which is the
 *      shape this row is about.
 *
 * MUTATION CHECK: restoring `file: null` to either failure path fails (2), and
 * restoring it to the `uploadAll` path fails (1) as well.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const uploadFile = vi.fn();

vi.mock('../../services/file-upload-service', () => ({
  uploadFile: (...args: unknown[]) => uploadFile(...args),
  cancelUpload: vi.fn(),
}));

import { useAttachmentStore, type AttachmentItem } from '../attachmentStore';

function pendingItem(): AttachmentItem {
  return {
    id: 'attach-p3-70',
    file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    name: 'notes.txt',
    mimeType: 'text/plain',
    sizeBytes: 5,
    status: 'pending',
    progress: 0,
    previewUrl: null,
    serverFileId: null,
    thumbnailUrl: null,
    signatureChecked: true,
  } as AttachmentItem;
}

function only(): AttachmentItem {
  const list = useAttachmentStore.getState().attachments;
  expect(list).toHaveLength(1);
  return list[0];
}

describe('P3-70 a failed upload can be retried', () => {
  beforeEach(() => {
    uploadFile.mockReset();
    useAttachmentStore.setState({ attachments: [pendingItem()], error: null, isUploading: false });
  });

  afterEach(() => {
    useAttachmentStore.getState().reset();
  });

  it('keeps the File when an upload fails, because retry is the reason it is held', async () => {
    uploadFile.mockRejectedValueOnce(new Error('network down'));

    await useAttachmentStore.getState().uploadAll();

    const item = only();
    expect(item.status).toBe('failed');
    expect(
      item.file,
      'a failed upload released its File, so the Retry button beside it can only refuse',
    ).not.toBeNull();
  });

  it('actually uploads on retry rather than refusing with re-attach', async () => {
    uploadFile.mockRejectedValueOnce(new Error('network down'));
    await useAttachmentStore.getState().uploadAll();
    expect(only().status).toBe('failed');

    uploadFile.mockResolvedValueOnce({ id: 'srv-1', thumbnail_url: null });
    await useAttachmentStore.getState().retryUpload(only().id);

    const item = only();
    expect(item.status).toBe('ready');
    expect(item.serverFileId).toBe('srv-1');
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(useAttachmentStore.getState().error ?? '').not.toContain('re-attach');
  });
});
