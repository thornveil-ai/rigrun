// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback } from 'react';
import { useAttachmentStore } from '../stores/attachmentStore';
import { AttachmentThumbnail } from './attachment-thumbnail';

// ---------------------------------------------------------------------------
// AttachmentPreviewStrip
//
// Horizontal scrollable strip shown above the chat input when attachments
// exist. Renders an AttachmentThumbnail for each attachment. Includes a
// "Clear all" button when multiple attachments are present.
// ---------------------------------------------------------------------------

export const AttachmentPreviewStrip = React.memo(
  function AttachmentPreviewStrip() {
    const attachments = useAttachmentStore((s) => s.attachments);
    const removeAttachment = useAttachmentStore((s) => s.removeAttachment);
    const retryUpload = useAttachmentStore((s) => s.retryUpload);
    const clearAll = useAttachmentStore((s) => s.clearAll);

    const handleRemove = useCallback(
      (id: string) => {
        removeAttachment(id);
      },
      [removeAttachment],
    );

    const handleRetry = useCallback(
      (id: string) => {
        retryUpload(id);
      },
      [retryUpload],
    );

    const handleClearAll = useCallback(() => {
      clearAll();
    }, [clearAll]);

    // FINISH.md P0-286. `attachmentStore.error` used to be rendered a few lines
    // BELOW this early return, so the `role="alert"` banner was unreachable in
    // exactly the state it was written for: attach one unsupported file and
    // nothing else, and there is no thumbnail, no banner and no message.
    //
    // MOVING THIS RETURN WOULD NOT HAVE FIXED IT, and that is the whole lesson
    // of the row. `rich-input-container.tsx` mounts this component as
    // `{hasAttachments && <AttachmentPreviewStrip />}` — the component is not
    // rendered at all when the list is empty, so a guard inside it is never
    // consulted. The trigger lived outside the element the predicate matched,
    // which is [[P3-435]]'s exact shape.
    //
    // So the banner is LIFTED to the composer, outside that gate, rather than
    // kept here behind a different guard. Three reasons, in order of weight:
    //   1. It is the only place it can work. The parent gate is the real one.
    //   2. This element is `role="region" aria-label="Attachments"`. A region
    //      announced as "Attachments" that contains one error and no
    //      attachments misdescribes its own contents.
    //   3. The error OUTLIVES the list. `addFiles`'s detached signature check
    //      removes the offending item and sets `error` in the same `set()`, so
    //      rejecting the only attachment empties the list at the instant the
    //      explanation arrives. An error owned by the list dies with it.
    //
    // There is deliberately no `{error && ...}` branch left in this file: two
    // `role="alert"` nodes carrying one store field would double-announce.
    if (attachments.length === 0) return null;

    return (
      <div data-testid="attachment-preview-strip" role="region" aria-label="Attachments">
        {/* Strip */}
        <div className="flex items-start gap-3">
          {/* Scrollable thumbnails */}
          <div
            className="flex flex-1 gap-3 overflow-x-auto py-2"
            style={{ scrollbarWidth: 'thin' }}
            role="list"
            aria-label="Attached files"
          >
            {attachments.map((item) => (
              <div key={item.id} role="listitem">
                <AttachmentThumbnail
                  item={item}
                  onRemove={handleRemove}
                  onRetry={handleRetry}
                />
              </div>
            ))}
          </div>

          {/* Clear all button */}
          {attachments.length > 1 && (
            <button
              type="button"
              className="mt-2 flex-shrink-0 rounded px-2 py-1 text-[10px] font-medium transition-colors focus-visible:outline-none"
              style={{ color: 'var(--c-text-secondary)' }}
              onClick={handleClearAll}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = 'var(--c-danger)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--c-text-secondary)';
              }}
              aria-label="Clear all attachments"
              data-testid="attachment-clear-all"
            >
              Clear all
            </button>
          )}
        </div>
      </div>
    );
  },
);
