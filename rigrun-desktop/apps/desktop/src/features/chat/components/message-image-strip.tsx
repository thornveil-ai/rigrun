// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback } from 'react';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { getBackendUrl } from '@/lib/api';
import { AuthenticatedImage } from '@/components/authenticated-image';

// ---------------------------------------------------------------------------
// MessageImageStrip
//
// Renders inline image thumbnails for a message's image attachments.
// Shows a horizontal row of clickable thumbnails (max-height ~120px,
// rounded corners). Clicking an image opens it in the content panel.
// Shows filename below each thumbnail. If more than 4 images, shows
// "+N more" indicator.
// ---------------------------------------------------------------------------

interface ImageAttachment {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

interface MessageImageStripProps {
  images: ImageAttachment[];
}

const MAX_VISIBLE = 4;

export const MessageImageStrip = React.memo(function MessageImageStrip({
  images,
}: MessageImageStripProps) {
  const visibleImages = images.slice(0, MAX_VISIBLE);
  const overflowCount = images.length - MAX_VISIBLE;

  const handleImageClick = useCallback((image: ImageAttachment) => {
    useContentPanelStore.getState().open('image', {
      url: `${getBackendUrl()}/v1/files/${image.fileId}`,
      alt: image.name,
    });
  }, []);

  return (
    <div className="mb-2 flex flex-wrap gap-2">
      {visibleImages.map((image) => (
        <button
          key={image.fileId}
          type="button"
          className="group/img flex flex-col items-center gap-1 rounded-lg p-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2"
          style={{ backgroundColor: 'transparent' }}
          onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)')}
          onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
          onClick={() => handleImageClick(image)}
          title={image.name}
          aria-label={`View image: ${image.name}`}
        >
          {/* P0-241: was a bare <img src>, which cannot send the bearer token
              /v1/files/{id} requires — measured 401 in the packaged build. */}
          <AuthenticatedImage
            src={`${getBackendUrl()}/v1/files/${image.fileId}`}
            alt={image.name}
            className="rounded-md object-cover"
            style={{
              maxHeight: '120px',
              maxWidth: '160px',
              minWidth: '60px',
              minHeight: '60px',
            }}
            draggable={false}
            loading="lazy"
          />
          <span
            className="max-w-[160px] truncate text-[10px]"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {image.name}
          </span>
        </button>
      ))}

      {overflowCount > 0 && (
        <button
          type="button"
          className="flex items-center justify-center rounded-lg px-3 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            color: 'var(--c-text-secondary)',
            minHeight: '60px',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
            e.currentTarget.style.color = 'var(--c-text-primary)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
            e.currentTarget.style.color = 'var(--c-text-secondary)';
          }}
          onClick={() => {
            // Open the first overflow image
            const nextImage = images[MAX_VISIBLE];
            if (nextImage) handleImageClick(nextImage);
          }}
          aria-label={`View ${overflowCount} more image${overflowCount > 1 ? 's' : ''}`}
        >
          <span className="text-xs font-medium">+{overflowCount} more</span>
        </button>
      )}
    </div>
  );
});
