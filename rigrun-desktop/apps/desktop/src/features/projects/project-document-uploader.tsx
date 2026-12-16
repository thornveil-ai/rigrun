// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, useState } from 'react';
import { useProjectStore } from '@/stores/projectStore';

// ---------------------------------------------------------------------------
// ProjectDocumentUploader
//
// Drag-and-drop zone for uploading context documents to a project. Supports
// .txt, .md, .py, .js, .ts, .go, .json, .yaml, .csv files. Reads file
// content as text and creates a ProjectDocument via the store.
// ---------------------------------------------------------------------------

const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.py', '.js', '.ts', '.tsx', '.go', '.json', '.yaml', '.yml', '.csv',
  '.toml', '.xml', '.html', '.css', '.rs', '.java', '.c', '.cpp', '.h', '.hpp',
  '.sh', '.bash', '.zsh', '.sql', '.graphql', '.proto', '.makefile', '.dockerfile',
]);

/** Map file extension to content_type. */
function detectContentType(filename: string): string {
  const ext = filename.substring(filename.lastIndexOf('.')).toLowerCase();
  if (ext === '.md') return 'markdown';
  if (ext === '.txt' || ext === '.csv') return 'text';
  return 'code';
}

/** Max file size: 512KB for context documents. */
const MAX_FILE_SIZE = 512 * 1024;

interface ProjectDocumentUploaderProps {
  projectId: string;
}

export const ProjectDocumentUploader = React.memo(function ProjectDocumentUploader({
  projectId,
}: ProjectDocumentUploaderProps) {
  const addDocument = useProjectStore((s) => s.addDocument);

  const [isDragOver, setIsDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const processFiles = useCallback(
    async (files: FileList | File[]) => {
      setUploadError(null);
      setUploading(true);

      const fileArray = Array.from(files);
      let processed = 0;

      for (const file of fileArray) {
        // Validate extension
        const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
          setUploadError(`Unsupported file type: ${ext}. Allowed: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}`);
          continue;
        }

        // Validate size
        if (file.size > MAX_FILE_SIZE) {
          setUploadError(`File "${file.name}" exceeds 512KB limit (${(file.size / 1024).toFixed(1)}KB).`);
          continue;
        }

        setUploadProgress(`Uploading ${++processed}/${fileArray.length}: ${file.name}`);

        try {
          const content = await file.text();
          const contentType = detectContentType(file.name);
          await addDocument(projectId, {
            name: file.name,
            content,
            content_type: contentType,
          });
        } catch (err) {
          setUploadError(`Failed to upload "${file.name}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      setUploading(false);
      setUploadProgress(null);
    },
    [projectId, addDocument],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      if (e.dataTransfer.files.length > 0) {
        processFiles(e.dataTransfer.files).catch(console.warn);
      }
    },
    [processFiles],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  }, []);

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files && e.target.files.length > 0) {
        processFiles(e.target.files).catch(console.warn);
        // Reset input so the same file can be uploaded again
        e.target.value = '';
      }
    },
    [processFiles],
  );

  return (
    <div className="space-y-2">
      {/* Drop zone */}
      <div
        className="flex flex-col items-center justify-center gap-2 rounded-lg p-6 transition-colors cursor-pointer"
        style={{
          border: isDragOver ? '2px dashed var(--c-accent)' : '2px dashed var(--c-border)',
          backgroundColor: isDragOver ? 'var(--c-bg-hover)' : 'transparent',
        }}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onClick={() => fileInputRef.current?.click()}
        role="button"
        tabIndex={0}
        aria-label="Upload context documents"
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInputRef.current?.click();
          }
        }}
      >
        {uploading ? (
          <>
            <svg
              className="h-5 w-5 animate-spin"
              viewBox="0 0 24 24"
              fill="none"
              style={{ color: 'var(--c-accent)' }}
              aria-hidden="true"
            >
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {uploadProgress ?? 'Uploading...'}
            </span>
          </>
        ) : (
          <>
            <svg
              className="h-6 w-6"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              strokeWidth={1.5}
              style={{ color: isDragOver ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 16.5V9.75m0 0l3 3m-3-3l-3 3M6.75 19.5a4.5 4.5 0 01-1.41-8.775 5.25 5.25 0 0110.233-2.33 3 3 0 013.758 3.848A3.752 3.752 0 0118 19.5H6.75z" />
            </svg>
            <div className="text-center">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                Drop files here
              </span>
              <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                {' '}or click to browse
              </span>
            </div>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              .txt, .md, .py, .js, .ts, .go, .json, .yaml, .csv (max 512KB)
            </span>
          </>
        )}
      </div>

      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={Array.from(ALLOWED_EXTENSIONS).join(',')}
        onChange={handleFileSelect}
        className="hidden"
        aria-hidden="true"
      />

      {/* Error message */}
      {uploadError && (
        <div
          className="rounded-md px-3 py-2 text-xs"
          style={{
            backgroundColor: 'rgba(239, 68, 68, 0.1)',
            color: 'var(--c-error)',
          }}
        >
          {uploadError}
        </div>
      )}
    </div>
  );
});
