// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useCitationStrings } from '../citation-strings';
import type { CitationLinkProps } from '../types';

/**
 * Inline citation chip — a teal pill showing the source domain name.
 * Used as an alternative to superscript citation numbers for research reports.
 */
export const CitationChip: React.FC<CitationLinkProps> = ({
  citationId,
  sourceData,
  tooltipText,
  onClick,
}) => {
  // FINISH.md P3-169, then P3-181. These strings are user-facing copy that
  // happened to live in a rendering package, so P3-169 reached for
  // `react-i18next` -- correct for the copy, and it made a markdown-to-DOM
  // package unable to render at all unless the consuming app had bootstrapped
  // i18next first. It now asks the app when the app is there and answers in
  // its own English when it is not.
  // P3-181: the app's translation when i18next is initialised, this
  // package's own English when it is not. See ../citation-strings.
  const t = useCitationStrings();
  const [showTooltip, setShowTooltip] = useState(false);
  const tooltipTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleMouseEnter = useCallback(() => {
    if (tooltipTimeoutRef.current) clearTimeout(tooltipTimeoutRef.current);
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
    [citationId, onClick, sourceData],
  );

  useEffect(() => {
    return () => {
      if (tooltipTimeoutRef.current) clearTimeout(tooltipTimeoutRef.current);
    };
  }, []);

  // FINISH.md P3-107: an unresolved citation used to render as `Source 12` in the
  // same teal pill as a live one, wired to a click handler that did nothing —
  // no URL, no error, no visual difference. A citation the reader cannot follow
  // must not be presentable as one they can.
  const resolved = Boolean(sourceData?.url);

  // Short domain label: strip "www." prefix
  const domainLabel = sourceData?.domain
    ? sourceData.domain.replace(/^www\./, '')
    : `Source ${citationId}`;

  const resolvedTooltip = sourceData
    ? `${sourceData.title} (${sourceData.domain})`
    : tooltipText ?? `Citation ${citationId}`;

  if (!resolved) {
    return (
      <span
        data-testid="citation-unresolved"
        aria-label={t('citation.unresolvedLabel', { id: citationId })}
        title={t('citation.unresolvedTitle', { id: citationId })}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: '1px 6px',
          borderRadius: '9999px',
          fontSize: '10px',
          fontWeight: 500,
          lineHeight: '1.4',
          verticalAlign: 'baseline',
          cursor: 'default',
          backgroundColor: 'transparent',
          border: '1px dashed rgba(120, 138, 132, 0.55)',
          color: '#788A84',
          fontStyle: 'italic',
        }}
      >
        {t('citation.unresolvedText')}
      </span>
    );
  }

  return (
    <span
      style={{ position: 'relative', display: 'inline' }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <button
        onClick={handleClick}
        aria-label={`Citation ${citationId}: ${domainLabel}`}
        style={{
          all: 'unset',
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '3px',
          padding: '1px 6px',
          borderRadius: '9999px',
          fontSize: '10px',
          fontWeight: 500,
          lineHeight: '1.4',
          backgroundColor: 'rgba(77, 172, 176, 0.12)',
          color: '#4DACB0',
          verticalAlign: 'baseline',
          transition: 'background 0.15s',
        }}
        onFocus={handleMouseEnter}
        onBlur={handleMouseLeave}
      >
        {domainLabel}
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

export default CitationChip;
