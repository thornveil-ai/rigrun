// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// attachment-file-ids
//
// FINISH.md P3-84 — "the id is inside the object the code is already reading,
// one level down, under a different name."
//
// Captured on the wire: the original send carries `"file_ids": ["file_7a88..."]`
// and the Retry carries NO `file_ids` at all, while the user bubble displays the
// filename and size throughout. The persisted message metadata is
//
//   {"attachments":[{"fileId":"file_1a5b...","name":"orchid-memo.txt", ...}]}
//
// The chip renders from `metadata.attachments[].name`. Both `handleUserRetry`
// and `handleRegenerate` read `metadata.fileIds` — which is NEVER WRITTEN. The
// send path persists `{ attachments }` only; `fileIds` travels as a top-level
// request field for that one turn and is not stored. So retry re-asked the
// question with the document detached, while the UI kept showing it attached.
//
// WHY DERIVE RATHER THAN ALSO PERSIST `fileIds`:
//
// Writing a parallel `fileIds` array next to `attachments` would create a second
// copy of the same fact — the exact "one concept, written more than once" shape
// this wave exists to remove, and the one that produced P3-183 (`chatToStored`
// dropping ProjectID), P3-193 (a create response that omits four fields its
// sibling returns) and P3-206 (`isRetryableStatus` implemented four times). The
// ids are already persisted, correctly, one level down. Reading them there is
// the join.
//
// It is also the only fix that repairs conversations ALREADY ON DISK: every
// message written before today has `attachments[].fileId` and will never have a
// `fileIds` array, so a write-side fix would leave existing history permanently
// un-retryable.
// ---------------------------------------------------------------------------

/**
 * Extract the attachment file ids from a persisted message's metadata.
 *
 * Reads `metadata.fileIds` first (nothing writes it today, but a caller that
 * passes one explicitly is being explicit and is honoured), then falls back to
 * the ids carried inside `metadata.attachments[].fileId`.
 *
 * Returns `undefined` rather than `[]` when there are no attachments: the send
 * path gates on `fileIds && fileIds.length > 0`, and an empty array is a
 * different statement from "this message had no attachments".
 */
export function attachmentFileIds(metadata: unknown): string[] | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const meta = metadata as Record<string, unknown>;

  // An explicitly supplied list wins.
  if (Array.isArray(meta.fileIds)) {
    const ids = meta.fileIds.filter((v): v is string => typeof v === 'string' && v.length > 0);
    if (ids.length > 0) return ids;
  }

  if (!Array.isArray(meta.attachments)) return undefined;
  const ids = meta.attachments
    .map((a) => {
      if (!a || typeof a !== 'object') return undefined;
      const att = a as Record<string, unknown>;
      // `fileId` is the name the send path writes. `file_id` and `id` are
      // accepted because the same object is built in more than one place and
      // this function is the one that has to cope with that, rather than each
      // caller.
      for (const key of ['fileId', 'file_id', 'id'] as const) {
        const v = att[key];
        if (typeof v === 'string' && v.length > 0) return v;
      }
      return undefined;
    })
    .filter((v): v is string => typeof v === 'string');

  return ids.length > 0 ? ids : undefined;
}
