// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import type { AttachmentItem } from '../stores/attachmentStore';

// ---------------------------------------------------------------------------
// AttachmentThumbnail
//
// Single attachment thumbnail card. Renders an image preview for images
// (via object URL) or a file type icon for other files. Shows upload
// status overlays: spinner during upload, checkmark when ready, error
// icon on failure. Progress ring around thumbnail during upload.
// Remove button on hover (top-right X).
// ---------------------------------------------------------------------------

interface AttachmentThumbnailProps {
  item: AttachmentItem;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// FINISH.md [[P3-87]]. EVERY OFFICE FILE SHOWED THE SAME DOC ICON, AND THE
// XLS AND PPT BRANCHES WERE UNREACHABLE.
//
// The order below used to test `document` third, and the OOXML media types
// all contain the word:
//
//   .xlsx  application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
//   .pptx  application/vnd.openxmlformats-officedocument.presentationml.presentation
//   .docx  application/vnd.openxmlformats-officedocument.wordprocessingml.document
//
// `officedocument` matched all three, so a spreadsheet and a deck both came
// out as DOC and the two branches under it could never run. Not a cosmetic
// defect: the icon is the only thing distinguishing attachments in a strip
// where the names are truncated.
//
// Fixed by ORDER rather than by a longer condition, because the general rule
// is the readable one: the most specific test first. `.docx` still reaches
// DOC through `wordprocessingml`, which is the discriminating token.
export function getFileIcon(mime: string, name: string): string {
  if (mime.startsWith('image/')) return 'IMG';
  if (mime === 'application/pdf') return 'PDF';
  if (mime.includes('sheet') || mime.includes('excel')) return 'XLS';
  if (mime.includes('presentation') || mime.includes('powerpoint')) return 'PPT';
  if (mime.includes('word') || mime.includes('document')) return 'DOC';
  if (mime.startsWith('text/') || mime === 'application/json') return 'TXT';

  const ext = name.split('.').pop()?.toUpperCase() ?? '?';
  return ext.slice(0, 3);
}

/** SVG progress ring. Radius 28, stroke-dasharray based on percentage. */
function ProgressRing({ progress }: { progress: number }) {
  const radius = 28;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (progress / 100) * circumference;

  return (
    <svg
      className="absolute inset-0 -rotate-90"
      width="100%"
      height="100%"
      viewBox="0 0 64 64"
      aria-hidden="true"
    >
      <circle
        cx="32"
        cy="32"
        r={radius}
        fill="none"
        stroke="var(--c-border)"
        strokeWidth="3"
      />
      <circle
        cx="32"
        cy="32"
        r={radius}
        fill="none"
        stroke="var(--c-accent)"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        style={{ transition: 'stroke-dashoffset 0.2s ease' }}
      />
    </svg>
  );
}

export const AttachmentThumbnail = React.memo(function AttachmentThumbnail({
  item,
  onRemove,
  onRetry,
}: AttachmentThumbnailProps) {
  const [isHovered, setIsHovered] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  // BUG FIX: Revoke blob URL when previewUrl changes or component unmounts
  // to prevent memory leaks from URL.createObjectURL() blobs.
  useEffect(() => {
    return () => {
      if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, [item.previewUrl]);

  const isImage = item.mimeType.startsWith('image/');
  const isFailed = item.status === 'failed';
  const isUploading = item.status === 'uploading';
  const isReady = item.status === 'ready';

  const handleRemove = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onRemove(item.id);
    },
    [item.id, onRemove],
  );

  const handleRetry = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onRetry(item.id);
    },
    [item.id, onRetry],
  );

  const handleClick = useCallback(() => {
    if (isImage && item.previewUrl) {
      setShowPreview(true);
    }
  }, [isImage, item.previewUrl]);

  const handleClosePreview = useCallback(() => {
    setShowPreview(false);
  }, []);

  const truncatedName =
    item.name.length > 18
      ? item.name.slice(0, 8) + '...' + item.name.slice(-7)
      : item.name;

  return (
    <>
      <div
        className="group relative flex flex-col items-center"
        style={{ width: 80 }}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        data-testid={`attachment-thumbnail-${item.id}`}
      >
        {/* Thumbnail container */}
        <div
          className="relative flex h-16 w-16 items-center justify-center overflow-hidden rounded-lg"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            border: `1px solid ${isFailed ? 'var(--c-danger)' : 'var(--c-border)'}`,
            cursor: isImage ? 'pointer' : 'default',
          }}
          onClick={handleClick}
        >
          {/* Image preview or file icon */}
          {isImage && item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.name}
              className="h-full w-full object-cover"
              draggable={false}
            />
          ) : (
            <span
              className="text-xs font-bold"
              style={{ color: 'var(--c-accent)' }}
            >
              {getFileIcon(item.mimeType, item.name)}
            </span>
          )}

          {/* Progress ring overlay */}
          {isUploading && <ProgressRing progress={item.progress} />}

          {/* Status overlay */}
          {isUploading && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/40">
              <span
                className="text-xs font-medium tabular-nums"
                style={{ color: 'var(--c-text-primary)' }}
              >
                {item.progress}%
              </span>
            </div>
          )}

          {isReady && (
            <div className="absolute bottom-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-tier-local">
              <svg className="h-2.5 w-2.5" fill="none" stroke="white" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
              </svg>
            </div>
          )}

          {isFailed && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/40">
              <svg className="h-5 w-5" fill="none" stroke="var(--c-danger)" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
          )}
        </div>

        {/* Remove button (top-right).

            ALWAYS RENDERED, revealed on hover OR keyboard focus.

            This was `{isHovered && (...)}`, so the button did not exist in the
            DOM until a pointer arrived -- measured as zero "Remove …" controls
            at rest and "Remove parts.csv" after a hover. Tab cannot reach a
            node that is not there, so a keyboard user's only way to drop one
            attachment was "Clear all": every file or none.

            Opacity rather than conditional rendering keeps the design exactly
            as it was for a mouse -- invisible until hover -- while leaving the
            control in the tab order. `group-focus-within` and
            `focus-visible:opacity-100` bring it back into view the moment it
            takes focus, so it is never operated blind. */}
        {(
          <button
            type="button"
            className={
              'absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full '
              + 'transition-opacity transition-colors focus-visible:opacity-100 focus-visible:outline-none '
              + 'focus-visible:ring-2 '
              + (isHovered ? 'opacity-100' : 'opacity-0')
            }
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
            onClick={handleRemove}
            aria-label={`Remove ${item.name}`}
            data-testid={`attachment-remove-${item.id}`}
          >
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}

        {/* Retry button for failed uploads */}
        {isFailed && (
          <button
            type="button"
            className="mt-0.5 text-[10px] font-medium transition-colors"
            style={{ color: 'var(--c-accent)' }}
            onClick={handleRetry}
            data-testid={`attachment-retry-${item.id}`}
          >
            Retry
          </button>
        )}

        {/* Filename + size */}
        <p
          className="mt-1 w-full truncate text-center text-[10px]"
          style={{ color: 'var(--c-accent)' }}
          title={item.name}
        >
          {truncatedName}
        </p>
        <p
          className="text-[10px]"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {formatSize(item.sizeBytes)}
        </p>
      </div>

      {/* Full-size image preview overlay */}
      {showPreview && isImage && item.previewUrl && (
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center"
          onClick={handleClosePreview}
          data-testid="attachment-full-preview"
        >
          <div
            className="absolute inset-0"
            style={{ backgroundColor: 'var(--c-overlay)' }}
          />
          <img
            src={item.previewUrl}
            alt={item.name}
            className="relative z-10 max-h-[80vh] max-w-[80vw] rounded-lg object-contain"
          />
          <button
            type="button"
            className="absolute right-4 top-4 z-20 flex h-8 w-8 items-center justify-center rounded-full transition-colors"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
            onClick={handleClosePreview}
            aria-label="Close preview"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}
    </>
  );
});
