// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useId, useMemo, useState } from 'react';
import { MarkdownRenderer } from '@rigrun/markdown-renderer';

// ---------------------------------------------------------------------------
// ThinkingBlock — Extended thinking display
//
// Renders model thinking/reasoning output:
//   - Header = descriptive summary with chevron toggle
//   - Clock icon next to thinking content, checkmark + "Done" when complete
//   - "Show more / Show less" for long content
//   - Streaming: pulsing header while thinking is in progress
// ---------------------------------------------------------------------------

/** Lines to show before truncation in collapsed mode. */
const COLLAPSED_CHAR_LIMIT = 400;

interface ThinkingBlockProps {
  thinking: string;
  summary?: string;
  durationMs?: number;
  isStreaming?: boolean;
  /**
   * The reply this trace belongs to, so a tail that merely restates it can
   * be dropped. Optional: without it the trace renders exactly as before.
   */
  answer?: string;
}

export const ThinkingBlock = React.memo(function ThinkingBlock({
  thinking,
  summary,
  durationMs,
  answer,
  isStreaming = false,
}: ThinkingBlockProps) {
  const contentId = useId();
  const [isExpanded, setIsExpanded] = useState(false);
  const [showFull, setShowFull] = useState(false);

  const toggleExpand = useCallback(() => {
    setIsExpanded((prev) => !prev);
  }, []);

  const toggleShowFull = useCallback(() => {
    setShowFull((prev) => !prev);
  }, []);

  const thinkingDone = !!summary || !!durationMs;

  // Header text: summary or duration-based label
  const headerText = useMemo(() => {
    if (isStreaming && !thinkingDone) return 'Thinking\u2026';
    if (summary) return summary;
    if (durationMs) {
      const label = durationMs < 1000 ? `${durationMs}ms` : `${Math.round(durationMs / 1000)}s`;
      return `Thought for ${label}`;
    }
    // Fallback: no summary and no duration available. Show a descriptive
    // label rather than the generic "Analyzed the request".
    return 'Thought about the response';
  }, [isStreaming, thinkingDone, summary, durationMs]);

  // Is there anything behind the disclosure?
  //
  // The header used to render as a <button> with a chevron unconditionally,
  // while the body rendered only when `thinking` was non-empty. With no
  // content — which is every request whose backend does not forward reasoning
  // — the control looked interactive, flipped aria-expanded on click, and
  // revealed nothing. A disclosure widget that discloses nothing is worse
  // than a plain label: it makes the user think the app is broken, or that
  // they missed something.
  //
  // When there is no content the same text renders as a static label with no
  // chevron and no click target.
  // The trace, minus a tail that just restates the reply.
  //
  // Owner, 2026-09-23. Local models routinely close their reasoning with
  // the finished answer, which then renders twice: once inside the
  // disclosure and once as the message. Only an exact trailing match is
  // removed -- never a prefix, never the middle -- so a trace that happens
  // to MENTION the answer mid-reasoning keeps it.
  const displayThinking = useMemo(() => {
    const trace = thinking.trimEnd();
    const reply = (answer ?? '').trim();
    if (!reply || !trace.endsWith(reply)) return thinking;
    const head = trace.slice(0, trace.length - reply.length).trimEnd();
    // If the trace was ONLY the answer there is no reasoning to show, and
    // an empty body turns the header into a static label by the rule
    // already documented below.
    return head;
  }, [thinking, answer]);

  const hasThinkingContent = displayThinking.trim().length > 0;

  // Whether thinking content is long enough to need Show more/less
  const isLong = displayThinking.length > COLLAPSED_CHAR_LIMIT;

  // Truncated content for collapsed view
  const truncatedThinking = useMemo(() => {
    if (!isLong || showFull) return displayThinking;
    const cut = displayThinking.slice(0, COLLAPSED_CHAR_LIMIT);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > COLLAPSED_CHAR_LIMIT * 0.6 ? cut.slice(0, lastSpace) : cut) + '\u2026';
  }, [displayThinking, isLong, showFull]);

  return (
    <div className="mb-3">
      {/* Header row — a disclosure control ONLY when there is content behind
          it; otherwise a static label. */}
      {hasThinkingContent ? (
        <button
          type="button"
          className="flex w-full cursor-pointer select-none items-center gap-2 py-1.5 text-xs transition-colors"
          style={{ color: 'var(--c-text-secondary)' }}
          onClick={toggleExpand}
          aria-expanded={isExpanded}
          aria-controls={contentId}
          aria-label={isExpanded ? 'Collapse thinking' : 'Expand thinking'}
        >
          <span
            className="flex-1 text-left font-medium italic"
            style={{
              color: 'var(--c-text-secondary)',
              ...(isStreaming && !thinkingDone
                ? { animation: 'pulse 2s ease-in-out infinite' }
                : {}),
            }}
          >
            {headerText}
          </span>

          {/* Chevron */}
          <svg
            className={`h-3 w-3 shrink-0 transition-transform duration-200 ${
              isExpanded ? 'rotate-180' : ''
            }`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      ) : (
        <div
          className="flex w-full select-none items-center gap-2 py-1.5 text-xs"
          style={{ color: 'var(--c-text-secondary)' }}
          role="status"
          aria-live="polite"
        >
          <span
            className="flex-1 text-left font-medium italic"
            style={{
              color: 'var(--c-text-secondary)',
              ...(isStreaming && !thinkingDone
                ? { animation: 'pulse 2s ease-in-out infinite' }
                : {}),
            }}
          >
            {headerText}
          </span>
        </div>
      )}

      {/* Thinking content body — visible when expanded, animated reveal */}
      {isExpanded && thinking && (
        <div id={contentId} className="thinking-expand pb-2 pl-0.5">
          {/* Clock icon + thinking text */}
          <div className="flex gap-2.5">
            {/* Clock icon */}
            <div className="mt-0.5 shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 6v6l4 2" />
              </svg>
            </div>

            {/* Thinking text content */}
            <div className="min-w-0 flex-1">
              <div
                className="text-xs leading-relaxed"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                {showFull || !isLong ? (
                  <div className="rigrun-bubble-content">
                    <MarkdownRenderer
                      content={displayThinking}
                      isStreaming={isStreaming && !thinkingDone}
                      renderBudgetMs={isStreaming ? 16 : 32}
                    />
                  </div>
                ) : (
                  <div className="rigrun-bubble-content">
                    <MarkdownRenderer
                      content={truncatedThinking}
                      isStreaming={false}
                      renderBudgetMs={32}
                    />
                  </div>
                )}
              </div>

              {/* Show more / Show less toggle */}
              {isLong && (
                <button
                  type="button"
                  className="mt-1 text-[11px] transition-colors hover:underline"
                  style={{ color: 'var(--c-text-secondary)' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleShowFull();
                  }}
                >
                  {showFull ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          </div>

          {/* Done indicator — checkmark + "Done" */}
          {thinkingDone && !isStreaming && (
            <div className="mt-2 flex items-center gap-2" style={{ color: 'var(--c-text-secondary)' }}>
              <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M9 12l2 2 4-4" />
              </svg>
              <span className="text-xs">Done</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
