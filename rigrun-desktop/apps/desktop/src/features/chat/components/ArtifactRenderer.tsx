// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo } from 'react';
import { useContentPanelStore, type CodeContentData } from '@/stores/contentPanelStore';

// ---------------------------------------------------------------------------
// ArtifactRenderer
//
// T13-4: Detects artifact tags in assistant message text content and renders
// clickable cards for rich content: code blocks with a language annotation,
// LaTeX \begin{} blocks, and markdown tables. Each detected artifact can be
// opened in the content panel for a richer view.
//
// This component is rendered below the MarkdownRenderer in the message
// bubble. The MarkdownRenderer already handles inline rendering of these
// elements; ArtifactRenderer adds discoverability via clickable cards.
// ---------------------------------------------------------------------------

export interface DetectedArtifact {
  id: string;
  type: 'code' | 'math' | 'table';
  language?: string;
  preview: string;
  content: string;
}

/** Detect artifact patterns in raw markdown text. */
export function detectArtifacts(text: string): DetectedArtifact[] {
  const artifacts: DetectedArtifact[] = [];
  let idx = 0;

  // Detect fenced code blocks with language: ```lang\n...\n```
  const codeBlockRe = /```(\w[\w+#.-]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = codeBlockRe.exec(text)) !== null) {
    const language = match[1];
    const code = match[2].trim();
    if (code.length > 0) {
      artifacts.push({
        id: `code-${idx++}`,
        type: 'code',
        language,
        preview: code.split('\n').slice(0, 3).join('\n'),
        content: code,
      });
    }
  }

  // Detect LaTeX \begin{...}...\end{...} blocks
  const latexRe = /\\begin\{(\w+)\}([\s\S]*?)\\end\{\1\}/g;
  while ((match = latexRe.exec(text)) !== null) {
    const env = match[1];
    const body = match[2].trim();
    artifacts.push({
      id: `math-${idx++}`,
      type: 'math',
      language: env,
      preview: body.slice(0, 80),
      content: match[0],
    });
  }

  // Detect markdown tables (at least 2 rows with | delimiters)
  const tableRe = /(?:^|\n)(\|[^\n]+\|\n\|[-| :]+\|\n(?:\|[^\n]+\|\n?)+)/g;
  while ((match = tableRe.exec(text)) !== null) {
    const table = match[1].trim();
    const rows = table.split('\n').filter((r) => r.trim().length > 0);
    if (rows.length >= 3) {
      artifacts.push({
        id: `table-${idx++}`,
        type: 'table',
        preview: rows[0].slice(0, 60),
        content: table,
      });
    }
  }

  return artifacts;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface ArtifactRendererProps {
  content: string;
}

const TYPE_ICONS: Record<string, { label: string; path: string }> = {
  code: {
    label: 'Code',
    path: 'M16 18L22 12L16 6M8 6L2 12L8 18',
  },
  math: {
    label: 'Math',
    path: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM17 14v8M14 17h6',
  },
  table: {
    label: 'Table',
    path: 'M3 10h18M3 14h18M3 6h18M3 18h18M8 6v12M16 6v12',
  },
};

export const ArtifactRenderer = React.memo(function ArtifactRenderer({
  content,
}: ArtifactRendererProps) {
  const artifacts = useMemo(() => detectArtifacts(content), [content]);
  const openPanel = useContentPanelStore((s) => s.open);

  const handleClick = useCallback(
    (artifact: DetectedArtifact) => {
      if (artifact.type === 'code') {
        openPanel('code', {
          code: artifact.content,
          language: artifact.language,
        } as CodeContentData);
      } else if (artifact.type === 'math' || artifact.type === 'table') {
        openPanel('html', {
          html: artifact.type === 'math'
            ? `<div class="katex-display">${artifact.content}</div>`
            : `<div>${artifact.content}</div>`,
          title: artifact.type === 'math' ? 'Math Block' : 'Table',
        });
      }
    },
    [openPanel],
  );

  if (artifacts.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {artifacts.map((artifact) => {
        const icon = TYPE_ICONS[artifact.type];
        return (
          <button
            key={artifact.id}
            type="button"
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[10px] transition-colors"
            style={{
              backgroundColor: 'rgba(77, 172, 176, 0.06)',
              border: '1px solid rgba(77, 172, 176, 0.15)',
              color: 'var(--c-text-secondary)',
            }}
            onClick={() => handleClick(artifact)}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(77, 172, 176, 0.1)';
              e.currentTarget.style.borderColor = 'rgba(77, 172, 176, 0.3)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(77, 172, 176, 0.06)';
              e.currentTarget.style.borderColor = 'rgba(77, 172, 176, 0.15)';
            }}
            aria-label={`Open ${icon?.label ?? artifact.type} in panel`}
          >
            <svg
              className="h-3 w-3 shrink-0"
              fill="none"
              stroke="var(--c-accent)"
              viewBox="0 0 24 24"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d={icon?.path ?? ''} />
            </svg>
            <span className="font-medium" style={{ color: 'var(--c-accent)' }}>
              {icon?.label ?? artifact.type}
            </span>
            {artifact.language && artifact.type === 'code' && (
              <span style={{ color: 'var(--c-text-tertiary)' }}>
                {artifact.language}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
});
