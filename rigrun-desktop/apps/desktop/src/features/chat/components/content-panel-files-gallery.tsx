// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { downloadFromBackend } from '@/lib/download-file';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';
import { useConversationStore } from '@/stores/conversationStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import type { CodegenFile } from '@/stores/codegenStore';
import { getBackendUrlAsync } from '@/lib/api';

// ---------------------------------------------------------------------------
// ContentPanelFilesGallery
//
// Shows all generated files from the current conversation. Reads files from
// message metadata (codegen.files). Click a file to open its full preview.
// ---------------------------------------------------------------------------

function getFileTypeIcon(mimeType: string): { label: string; bg: string; fg: string } {
  if (mimeType.includes('word') || mimeType.includes('.document')) {
    return { label: 'DOC', bg: '#1B3A5C', fg: '#5B9BD5' };
  }
  if (mimeType.includes('presentation') || mimeType.includes('.pptx')) {
    return { label: 'PPT', bg: '#5C2D1B', fg: '#D5825B' };
  }
  if (mimeType.includes('spreadsheet') || mimeType.includes('.xlsx')) {
    return { label: 'XLS', bg: '#1B5C2D', fg: '#5BD582' };
  }
  if (mimeType.includes('pdf')) {
    return { label: 'PDF', bg: '#5C1B1B', fg: '#D55B5B' };
  }
  if (mimeType.startsWith('image/')) {
    return { label: 'IMG', bg: '#3A1B5C', fg: '#B55BD5' };
  }
  if (mimeType.includes('tex')) {
    return { label: 'TEX', bg: '#1B4A3A', fg: '#5BD5A8' };
  }
  return { label: 'FILE', bg: 'var(--c-bg-hover)', fg: 'var(--c-text-secondary)' };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ContentPanelFilesGallery = React.memo(function ContentPanelFilesGallery() {
  const messages = useConversationStore((s) => s.messages);
  const openPanel = useContentPanelStore((s) => s.open);

  // Extract all generated files from conversation messages
  const allFiles = useMemo(() => {
    const files: CodegenFile[] = [];
    for (const msg of messages) {
      const codegen = (msg.metadata as Record<string, unknown> | undefined)?.codegen as
        | { files?: CodegenFile[] }
        | undefined;
      if (codegen?.files) {
        for (const f of codegen.files) {
          files.push(f);
        }
      }
    }
    return files;
  }, [messages]);

  if (allFiles.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6">
        <svg
          width="48"
          height="48"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-text-secondary)"
          strokeWidth="1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </svg>
        <p className="mt-4 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          No files generated yet
        </p>
        <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          Files will appear here when the assistant generates documents
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 p-3">
      <p className="px-2 pb-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {allFiles.length} {allFiles.length === 1 ? 'file' : 'files'} generated
      </p>
      {allFiles.map((file) => (
        <GalleryFileCard key={file.file_id} file={file} onPreview={openPanel} />
      ))}
    </div>
  );
});

// ---------------------------------------------------------------------------
// GalleryFileCard
// ---------------------------------------------------------------------------

function GalleryFileCard({
  file,
  onPreview,
}: {
  file: CodegenFile;
  onPreview: (
    type: 'file',
    data: { fileId: string; filename: string; mimeType: string; sizeBytes: number; url: string },
  ) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const icon = getFileTypeIcon(file.mime_type);

  // FINISH.md P0-310 (iii) -- THE ORIGIN IS RESOLVED IN THE HANDLER, NOT HELD
  // IN STATE.
  //
  // This card used to keep the backend origin in `useState('')`, fill it from
  // an effect, and read that state in `handleClick`. A click in the first tick
  // -- which is exactly when someone who already had the panel open clicks --
  // built `${''}${file.url}`, a RELATIVE url. Under the packaged `app://`
  // scheme a relative url resolves against the SHELL, not the backend, so the
  // preview opened on nothing and said nothing.
  //
  // The imagegen gallery beside this one already awaits the origin inside its
  // handler for the same reason (P0-241). One concept, two implementations,
  // one of them corrected: the recurring shape in this repo.
  const handleClick = useCallback(() => {
    void (async () => {
      let baseUrl = '';
      try {
        baseUrl = await getBackendUrlAsync();
      } catch {
        // SAME_ORIGIN is legitimately '' in the browser and under the dev
        // server, so an empty base is a real answer here and not a failure --
        // what must not happen is reading a base that has not been asked for
        // yet.
        baseUrl = '';
      }
      onPreview('file', {
        fileId: file.file_id,
        filename: file.filename,
        mimeType: file.mime_type,
        sizeBytes: file.size_bytes,
        url: `${baseUrl}${file.url}`,
      });
    })();
  }, [file, onPreview]);

  // FINISH.md P3-72 (3): cross-origin <a download> is a blocked navigation in
  // Electron. Bytes first, blob URL second, and a visible reason on failure.
  //
  // P0-167: "blob URL second" was still nothing under the packaged `app://`
  // origin. The bytes now go to the shell's save bridge, which answers with one
  // of three things — written, cancelled, failed — and each gets a line.
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  // P0-310 (iii), the second instance. This handler read the same state as
  // handleClick did, so an early Download press asked the SHELL for the bytes.
  const handleDownload = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      setDownloadError(null);
      setDownloadNotice(null);
      void (async () => {
        let baseUrl = '';
        try {
          baseUrl = await getBackendUrlAsync();
        } catch {
          baseUrl = '';
        }
        try {
          const outcome = await downloadFromBackend({
            path: `${baseUrl}${file.url}`,
            filename: file.filename,
            mimeType: file.mime_type,
          });
          setDownloadNotice(saveOutcomeNotice(outcome));
        } catch (err: unknown) {
          setDownloadError(saveFailureReason(err));
        }
      })();
    },
    [file],
  );

  return (
    // FINISH.md P0-310 (ii) -- THE SAVE FAILURE GETS ITS OWN LINE.
    //
    // downloadError and downloadNotice used to be <p> children of the
    // `flex items-center` row below, so they laid out as a FOURTH COLUMN
    // beside the icon, the filename and the download button: present in the
    // DOM, unreadable on screen. The imagegen gallery beside this one was
    // already corrected; this card was missed.
    //
    // The row keeps every attribute it had -- it is still the clickable
    // `role="button"` surface, so the hit target and the keyboard handler are
    // unchanged. What is new is a plain block wrapper that gives the notices
    // somewhere to be that is not inside a horizontal flex context.
    <div className="rounded-lg">
      <div
        className="flex items-center gap-3 rounded-lg px-3 py-2.5 transition-colors"
        style={{
          backgroundColor: hovered ? 'var(--c-bg-hover)' : 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          cursor: 'pointer',
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onClick={handleClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleClick();
          }
        }}
        role="button"
        tabIndex={0}
        aria-label={`Preview ${file.filename}`}
      >
        {/* Type icon */}
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg"
          style={{ backgroundColor: icon.bg }}
        >
          <span className="text-xs font-bold" style={{ color: icon.fg }}>
            {icon.label}
          </span>
        </div>

        {/* File info */}
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-sm font-medium"
            style={{ color: 'var(--c-text-primary)' }}
            title={file.filename}
          >
            {file.filename}
          </div>
          <div className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {formatFileSize(file.size_bytes)}
          </div>
        </div>

        {/* Download button */}
        <button
          type="button"
          onClick={handleDownload}
          className="shrink-0 rounded p-1.5 transition-colors"
          style={{
            color: hovered ? 'var(--c-accent)' : 'var(--c-text-secondary)',
            backgroundColor: hovered ? 'var(--c-bg-surface)' : 'transparent',
          }}
          title="Download"
          aria-label={`Download ${file.filename}`}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>
      </div>
      {downloadError && (
        <p
          role="alert"
          className="px-3 pb-2 text-[11px] leading-snug"
          style={{ color: 'var(--c-danger)' }}
        >
          {downloadError}
        </p>
      )}
      {downloadNotice && (
        <p
          role="status"
          className="px-3 pb-2 text-[11px] leading-snug"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {downloadNotice}
        </p>
      )}
    </div>
  );
}
