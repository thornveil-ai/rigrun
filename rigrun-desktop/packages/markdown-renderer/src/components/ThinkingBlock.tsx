// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useState, useCallback } from 'react';
import type { ThinkingBlockProps } from '../types';

/**
 * Collapsible thinking/reasoning block. Displays AI reasoning with a
 * chevron toggle and "View reasoning" label.
 */
export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({
  children,
  defaultExpanded = false,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const handleToggle = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  return (
    <div
      className="rigrun-thinking-block"
      style={{
        margin: '12px 0',
        borderRadius: '8px',
        border: '1px solid rgba(77, 172, 176, 0.2)',
        background: 'rgba(13, 27, 28, 0.3)',
        overflow: 'hidden',
      }}
    >
      <button
        onClick={handleToggle}
        aria-expanded={expanded}
        aria-label={expanded ? 'Collapse reasoning' : 'Expand reasoning'}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          width: '100%',
          padding: '10px 14px',
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          color: '#8BADB0',
          fontSize: '13px',
          fontFamily: 'inherit',
          textAlign: 'left',
        }}
      >
        {/* Chevron icon */}
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          style={{
            transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
            transition: 'transform 0.15s ease',
            flexShrink: 0,
          }}
        >
          <path
            d="M4 2L8 6L4 10"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span style={{ fontWeight: 500 }}>View reasoning</span>
      </button>

      {expanded && (
        <div
          style={{
            padding: '0 14px 14px 34px',
            color: '#5A7A7D',
            fontSize: '13px',
            lineHeight: '1.6',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
};

export default ThinkingBlock;
