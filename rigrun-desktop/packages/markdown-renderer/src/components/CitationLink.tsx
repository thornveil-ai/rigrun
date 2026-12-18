// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useCitationStrings } from '../citation-strings';
import type { CitationLinkProps } from '../types';
import { CitationChip } from './CitationChip';

/**
 * Inline citation rendered as a superscript number with a hover tooltip,
 * or as a teal domain-name chip when displayMode='chip'.
 * Clicking the citation fires the onCitationClick callback.
 */
export const CitationLink: React.FC<CitationLinkProps> = ({
  citationId,
  tooltipText,
  sourceData,
  onClick,
  displayMode = 'superscript',
}) => {
  // All hooks must be called before any early returns (Rules of Hooks).
  //
  // FINISH.md P4-4. That sentence was already sitting here, three lines above
  // an early return with four more hooks under it — a comment stating the rule
  // directly on top of the code breaking it. `react-hooks/rules-of-hooks` had
  // been installed the whole time and reported all four, and nothing ever ran
  // it: the only CI file that lints is gitignored and dead, and it marked lint
  // `continue-on-error` anyway.
  //
  // Not stylistic. `displayMode` is a PROP, so one mounted CitationLink that
  // switches between 'chip' and 'superscript' renders three hooks and then
  // seven, and React throws "Rendered more hooks than during the previous
  // render" — the same crash class that took the app down from the Agentic tab.
  // Every assistant message carrying a citation mounts this component.
  //
  // The fix is the boring one: all hooks unconditionally, then branch.
  // P3-181: the app's translation when i18next is initialised, this
  // package's own English when it is not. See ../citation-strings.
  const t = useCitationStrings();
  const [showTooltip, setShowTooltip] = useState(false);
  const tooltipTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLSpanElement>(null);

  const handleMouseEnter = useCallback(() => {
    if (tooltipTimeoutRef.current) {
      clearTimeout(tooltipTimeoutRef.current);
    }
    tooltipTimeoutRef.current = setTimeout(() => {
      setShowTooltip(true);
      tooltipTimeoutRef.current = null;
    }, 300);
  }, []);

  const handleMouseLeave = useCallback(() => {
    if (tooltipTimeoutRef.current) {
      clearTimeout(tooltipTimeoutRef.current);
      tooltipTimeoutRef.current = null;
    }
    setShowTooltip(false);
  }, []);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (sourceData?.url) {
        window.open(sourceData.url, '_blank', 'noopener,noreferrer');
      }
      onClick?.(citationId, e);
    },
    [citationId, onClick, sourceData]
  );

  // Cleanup timeout on unmount.
  useEffect(() => {
    return () => {
      if (tooltipTimeoutRef.current) {
        clearTimeout(tooltipTimeoutRef.current);
      }
    };
  }, []);

  const resolvedTooltip =
    sourceData
      ? `${sourceData.title} (${sourceData.domain})`
      : tooltipText ?? `Citation ${citationId}`;

  // Chip mode: delegate to CitationChip component.
  //
  // Moved below the hooks, not deleted — the branch is real and the behaviour
  // is unchanged for both modes. See the note at the top of the component.
  if (displayMode === 'chip') {
    return (
      <CitationChip
        citationId={citationId}
        tooltipText={tooltipText}
        sourceData={sourceData}
        onClick={onClick}
      />
    );
  }

  // FINISH.md P3-107: an unresolved citation rendered as an ordinary clickable
  // superscript with a handler that did nothing. Mark it as unfollowable rather
  // than let it pass for a live reference.
  if (!sourceData?.url) {
    return (
      <span
        ref={containerRef}
        className="rigrun-citation-link"
        data-testid="citation-unresolved"
        aria-label={t('citation.unresolvedLabel', { id: citationId })}
        title={t('citation.unresolvedTitle', { id: citationId })}
        style={{
          verticalAlign: 'super',
          fontSize: '0.75em',
          lineHeight: 1,
          color: '#788A84',
          fontWeight: 600,
          padding: '0 1px',
          cursor: 'default',
          textDecoration: 'underline dotted',
        }}
      >
        [{citationId}?]
      </span>
    );
  }

  return (
    <span
      ref={containerRef}
      className="rigrun-citation-link"
      style={{
        position: 'relative',
        display: 'inline',
      }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <button
        onClick={handleClick}
        aria-label={`Citation ${citationId}`}
        style={{
          all: 'unset',
          cursor: 'pointer',
          verticalAlign: 'super',
          fontSize: '0.75em',
          lineHeight: 1,
          color: '#5C9CE6',
          fontWeight: 600,
          padding: '0 1px',
          borderRadius: '2px',
          transition: 'background 0.1s',
        }}
        onFocus={handleMouseEnter}
        onBlur={handleMouseLeave}
      >
        [{citationId}]
      </button>

      {showTooltip && (
        <span
          role="tooltip"
          style={{
            position: 'absolute',
            bottom: '100%',
            left: '50%',
            transform: 'translateX(-50%)',
            marginBottom: '6px',
            padding: '6px 10px',
            borderRadius: '6px',
            background: '#1A2326',
            border: '1px solid rgba(77,172,176,0.15)',
            color: '#E0EAEB',
            fontSize: '12px',
            lineHeight: '1.4',
            whiteSpace: 'normal',
            maxWidth: '300px',
            zIndex: 1000,
            pointerEvents: 'none',
            boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
          }}
        >
          <span style={{ fontWeight: 500 }}>{resolvedTooltip}</span>
          {sourceData?.url && (
            <span
              style={{
                display: 'block',
                marginTop: '2px',
                fontSize: '10px',
                color: '#788A84',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {sourceData.url}
            </span>
          )}
        </span>
      )}
    </span>
  );
};

export default CitationLink;
