// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAttachmentStore } from '../stores/attachmentStore';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// DropZoneOverlay
//
// Full-screen overlay that appears on dragenter/dragover. Dashed border
// with teal accent, "Drop files here" text + upload icon. On drop,
// extracts files from DataTransfer and passes to attachmentStore.addFiles().
// Animates in/out with opacity transition. Portal rendered.
// ---------------------------------------------------------------------------

export const DropZoneOverlay = React.memo(function DropZoneOverlay() {
  // PARITY 3.9. The three strings below were hardcoded English while
  // `dropZone.ariaLabel`, `dropZone.dropFilesHere` and `dropZone.fileTypes`
  // sat in en/chat.json and ar/chat.json holding those exact sentences,
  // referenced by nothing -- they were among the keys i18n-gate reports as
  // unused. Somebody translated this surface and never joined the halves,
  // which is this repository's signature defect appearing in the i18n layer.
  const { t } = useTranslation('chat');
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounterRef = useRef(0);
  const addFiles = useAttachmentStore((s) => s.addFiles);

  const handleDragEnter = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Only react to files
    if (!e.dataTransfer?.types.includes('Files')) return;

    dragCounterRef.current += 1;
    if (dragCounterRef.current === 1) {
      setIsDragOver(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragOver(false);
    }
  }, []);

  const handleDragOver = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current = 0;
      setIsDragOver(false);

      if (!e.dataTransfer?.files.length) return;

      const files: File[] = [];
      for (let i = 0; i < e.dataTransfer.files.length; i++) {
        files.push(e.dataTransfer.files[i]);
      }
      addFiles(files);
    },
    [addFiles],
  );

  // Register global drag/drop listeners
  useEffect(() => {
    document.addEventListener('dragenter', handleDragEnter);
    document.addEventListener('dragleave', handleDragLeave);
    document.addEventListener('dragover', handleDragOver);
    document.addEventListener('drop', handleDrop);

    return () => {
      document.removeEventListener('dragenter', handleDragEnter);
      document.removeEventListener('dragleave', handleDragLeave);
      document.removeEventListener('dragover', handleDragOver);
      document.removeEventListener('drop', handleDrop);
    };
  }, [handleDragEnter, handleDragLeave, handleDragOver, handleDrop]);

  const overlay = (
    <div
      className="fixed inset-0 z-[9998] flex items-center justify-center transition-opacity duration-200"
      style={{
        opacity: isDragOver ? 1 : 0,
        pointerEvents: isDragOver ? 'auto' : 'none',
        backgroundColor: 'var(--c-overlay)',
      }}
      data-testid="drop-zone-overlay"
      role="region"
      aria-label={t('dropZone.ariaLabel')}
      aria-hidden={!isDragOver}
    >
      <div
        className="flex flex-col items-center gap-4 rounded-2xl p-12"
        style={{
          border: '3px dashed var(--c-accent)',
          backgroundColor: 'var(--c-bg-primary)',
        }}
      >
        {/* Upload icon */}
        <svg
          className="h-16 w-16"
          fill="none"
          stroke="var(--c-accent)"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.5}
            d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
          />
        </svg>

        <div className="text-center">
          <p
            className="text-lg font-semibold"
            style={{ color: 'var(--c-text-primary)' }}
          >
            {t('dropZone.dropFilesHere')}
          </p>
          <p
            className="mt-1 text-sm"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {t('dropZone.fileTypes')}
          </p>
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(overlay, document.body);
});
