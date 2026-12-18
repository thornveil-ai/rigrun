// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CodeContentData } from '@/stores/contentPanelStore';
import { saveBlob } from '@/lib/save-blob';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';
import { codeFilename } from '@rigrun/shared/lang-extensions';
import { HighlightedCode } from '@rigrun/markdown-renderer';

// ---------------------------------------------------------------------------
// ContentPanelCode
//
// Syntax-highlighted code viewer for the content panel. Shows the code with
// line numbers, a copy button, and optional download. Uses monospace font
// and the steel-teal code styling.
// ---------------------------------------------------------------------------

interface ContentPanelCodeProps {
  data: CodeContentData;
}

export const ContentPanelCode = React.memo(function ContentPanelCode({
  data,
}: ContentPanelCodeProps) {
  const [isCopied, setIsCopied] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Cleanup copy timeout on unmount to prevent setState on unmounted component
  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(data.code);
      setIsCopied(true);
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => setIsCopied(false), 2000);
    } catch { /* ignore */ }
  }, [data.code]);

  // P0-167. This was `createObjectURL` + `<a download>` + `click()`. On the
  // packaged renderer's `app://` origin that starts no download, fires no
  // `will-download`, throws nothing, and writes nothing. (It also never
  // appended the anchor to the document, which several browsers require, so it
  // was on thin ice everywhere.) It now goes through `saveBlob` — the single
  // writer — and says which of the three outcomes happened.
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleDownload = useCallback(() => {
    setSaveNotice(null);
    setSaveError(null);
    const blob = new Blob([data.code], { type: 'text/plain' });
    // P3-316: this was `code.${data.language ?? 'txt'}`, which puts the LANGUAGE
    // where an extension goes and saves `code.python` — a filename no operating
    // system can open with the editor the user expects. The mapping table
    // existed all along, in packages/markdown-renderer/CodeBlock.tsx, in a
    // package this file could not import from (see P0-203). It is now
    // @rigrun/shared/lang-extensions and both code downloads use it.
    const filename = codeFilename(data.language, data.filename);
    saveBlob(blob, filename)
      .then((outcome) => setSaveNotice(saveOutcomeNotice(outcome)))
      .catch((err: unknown) => setSaveError(saveFailureReason(err)));
  }, [data]);

  const lines = data.code.split('\n');

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div
        className="flex items-center justify-between border-b px-4 py-2"
        style={{ borderColor: 'var(--c-border)' }}
      >
        <div className="flex items-center gap-2">
          {data.language && (
            <span
              className="rounded px-2 py-0.5 text-[10px] font-mono font-medium"
              style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
            >
              {data.language}
            </span>
          )}
          {data.filename && (
            <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {data.filename}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <ToolbarButton
            label={isCopied ? 'Copied!' : 'Copy'}
            onClick={handleCopy}
          >
            {isCopied ? (
              <path d="M20 6L9 17l-5-5" />
            ) : (
              <path d="M8 4v12a2 2 0 002 2h8a2 2 0 002-2V7.242a2 2 0 00-.602-1.43l-2.21-2.242A2 2 0 0015.79 3H10a2 2 0 00-2 1zM16 18v2a2 2 0 01-2 2H6a2 2 0 01-2-2V9a2 2 0 012-2h2" />
            )}
          </ToolbarButton>
          <ToolbarButton label="Download" onClick={handleDownload}>
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" />
          </ToolbarButton>
        </div>
      </div>

      {/* Syntax-highlighted code with line numbers (BB9) */}
      <div className="flex-1 overflow-auto">
        <HighlightedCode
          code={data.code}
          language={data.language || 'text'}
          showLineNumbers
          className="h-full overflow-auto p-4 text-xs leading-relaxed"
        />
      </div>

      {/* Footer: line count, and what the last save did. */}
      <div
        className="border-t px-4 py-2 text-[10px]"
        style={{ borderColor: 'var(--c-border)', color: 'var(--c-text-secondary)' }}
      >
        {lines.length} lines · {data.code.length.toLocaleString()} characters
        {saveError && (
          <p role="alert" className="mt-1" style={{ color: 'var(--c-danger)' }}>
            {saveError}
          </p>
        )}
        {saveNotice && (
          <p role="status" className="mt-1">
            {saveNotice}
          </p>
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// ToolbarButton (internal)
// ---------------------------------------------------------------------------

interface ToolbarButtonProps {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}

const ToolbarButton = React.memo(function ToolbarButton({
  label,
  onClick,
  children,
}: ToolbarButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-6 w-6 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
      style={{ color: 'var(--c-text-secondary)' }}
      aria-label={label}
      title={label}
    >
      <svg
        className="h-3.5 w-3.5"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {children}
      </svg>
    </button>
  );
});
