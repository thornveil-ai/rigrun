// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback } from 'react';
import { useArtifactStore, type ArtifactType } from '@/stores/artifactStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';

// ---------------------------------------------------------------------------
// ArtifactInlineCard
//
// Compact card shown inline in assistant message bubbles. Follows the pattern
// established by ResearchCard and CodegenMessageBlock:
//   - Shows: type icon, title, version badge, click-to-open behavior
//   - When streaming: animated pulsing border
//   - Clicking opens the artifact in the content panel
// ---------------------------------------------------------------------------

/** Friendly label for each artifact type. */
const TYPE_LABELS: Record<ArtifactType, string> = {
  code: 'Code',
  document: 'Document',
  mermaid: 'Diagram',
  html: 'HTML',
  svg: 'SVG',
  'react-component': 'Component',
};

export interface ArtifactInlineCardProps {
  artifact: {
    id: string;
    type: ArtifactType;
    title: string;
    version?: number;
    language?: string;
  };
}

export const ArtifactInlineCard = React.memo(function ArtifactInlineCard({
  artifact,
}: ArtifactInlineCardProps) {
  const streamingArtifactId = useArtifactStore((s) => s.streamingArtifactId);
  const openPanel = useContentPanelStore((s) => s.open);

  const isStreaming = streamingArtifactId === artifact.id;

  const handleClick = useCallback(() => {
    // Set the active artifact and open in content panel
    useArtifactStore.getState().setActiveArtifact(artifact.id);
    openPanel('artifact', { artifactId: artifact.id });
  }, [artifact.id, openPanel]);

  return (
    <>
      {isStreaming && <style>{shimmerCSS}</style>}
      <button
        type="button"
        onClick={handleClick}
        className={`group mb-2 flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition-all duration-200 ${isStreaming ? 'artifact-shimmer-card' : ''}`}
        style={{
          backgroundColor: 'rgba(77, 172, 176, 0.06)',
          border: isStreaming
            ? '1px solid rgba(77, 172, 176, 0.35)'
            : '1px solid rgba(77, 172, 176, 0.15)',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'rgba(77, 172, 176, 0.1)';
          e.currentTarget.style.borderColor = 'rgba(77, 172, 176, 0.3)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = 'rgba(77, 172, 176, 0.06)';
          e.currentTarget.style.borderColor = isStreaming
            ? 'rgba(77, 172, 176, 0.35)'
            : 'rgba(77, 172, 176, 0.15)';
        }}
      >
        {/* Type icon */}
        <ArtifactTypeIcon type={artifact.type} isStreaming={isStreaming} />

        {/* Title */}
        <span
          className="flex-1 truncate text-xs font-medium"
          style={{ color: 'var(--c-text-primary)' }}
        >
          {artifact.title}
        </span>

        {/* Type label + version */}
        <span
          className="shrink-0 text-[10px]"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {TYPE_LABELS[artifact.type]}
          {artifact.version != null && artifact.version > 1 && (
            <span
              className="ml-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: 'rgba(77, 172, 176, 0.12)',
                color: 'var(--c-accent)',
              }}
            >
              v{artifact.version}
            </span>
          )}
        </span>

        {/* Streaming indicator or chevron */}
        {isStreaming ? (
          <svg
            className="h-3.5 w-3.5 shrink-0 animate-spin"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle
              cx="12"
              cy="12"
              r="10"
              stroke="rgba(77, 172, 176, 0.2)"
              strokeWidth="2.5"
            />
            <path
              d="M12 2a10 10 0 0 1 10 10"
              stroke="var(--c-accent)"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg
            className="h-3 w-3 shrink-0 transition-transform group-hover:translate-x-0.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--c-text-secondary)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
        )}
      </button>
    </>
  );
});

// ---------------------------------------------------------------------------
// Type-specific icons
// ---------------------------------------------------------------------------

function ArtifactTypeIcon({
  type,
  isStreaming,
}: {
  type: ArtifactType;
  isStreaming: boolean;
}) {
  const pulseClass = isStreaming ? 'animate-pulse' : '';

  switch (type) {
    case 'code':
    case 'react-component':
      return (
        <svg
          className={`h-4 w-4 shrink-0 ${pulseClass}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      );
    case 'document':
      return (
        <svg
          className={`h-4 w-4 shrink-0 ${pulseClass}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
          <polyline points="14,2 14,8 20,8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
        </svg>
      );
    case 'mermaid':
      return (
        <svg
          className={`h-4 w-4 shrink-0 ${pulseClass}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="7" height="7" />
          <rect x="14" y="3" width="7" height="7" />
          <rect x="8" y="14" width="7" height="7" />
          <line x1="6.5" y1="10" x2="11.5" y2="14" />
          <line x1="17.5" y1="10" x2="11.5" y2="14" />
        </svg>
      );
    case 'html':
      return (
        <svg
          className={`h-4 w-4 shrink-0 ${pulseClass}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case 'svg':
      return (
        <svg
          className={`h-4 w-4 shrink-0 ${pulseClass}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <polyline points="21,15 16,10 5,21" />
        </svg>
      );
    default:
      return (
        <svg
          className={`h-4 w-4 shrink-0 ${pulseClass}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-accent)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
          <polyline points="14,2 14,8 20,8" />
        </svg>
      );
  }
}

// ---------------------------------------------------------------------------
// Shimmer animation for streaming artifacts (matches research-card pattern)
// ---------------------------------------------------------------------------

const shimmerCSS = `
@keyframes artifact-shimmer {
  0% {
    background-position: -200% 0;
  }
  100% {
    background-position: 200% 0;
  }
}
.artifact-shimmer-card {
  background: linear-gradient(
    90deg,
    rgba(77, 172, 176, 0.06) 0%,
    rgba(77, 172, 176, 0.12) 25%,
    rgba(77, 172, 176, 0.18) 50%,
    rgba(77, 172, 176, 0.12) 75%,
    rgba(77, 172, 176, 0.06) 100%
  ) !important;
  background-size: 200% 100%;
  animation: artifact-shimmer 2.5s ease-in-out infinite;
}
`;
