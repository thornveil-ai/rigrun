// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useState, useCallback, useMemo } from 'react';
import type { ToolResultBlockProps } from '../types';

/**
 * Tool name display mapping for common tools.
 */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  web_search: 'Web Search',
  code_execution: 'Code Execution',
  file_read: 'File Read',
  file_write: 'File Write',
  shell: 'Shell Command',
  database_query: 'Database Query',
  api_call: 'API Call',
};

/**
 * Tool invocation result display component. Shows a tool name badge with
 * the raw result (typically JSON) in a collapsible section.
 */
export const ToolResultBlock: React.FC<ToolResultBlockProps> = ({
  toolName,
  result,
  onToggle,
}) => {
  const [expanded, setExpanded] = useState(false);

  const handleToggle = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    onToggle?.(next);
  }, [expanded, onToggle]);

  const displayName = TOOL_DISPLAY_NAMES[toolName] ?? toolName;

  /**
   * Attempt to pretty-print the result as JSON.
   * Falls back to raw string if parsing fails.
   */
  const formattedResult = useMemo(() => {
    try {
      const parsed = JSON.parse(result);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return result;
    }
  }, [result]);

  return (
    <div
      className="rigrun-tool-result-block"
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
        aria-label={
          expanded
            ? `Collapse ${displayName} result`
            : `Expand ${displayName} result`
        }
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          width: '100%',
          padding: '10px 14px',
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          color: '#E0EAEB',
          fontSize: '13px',
          fontFamily: 'inherit',
          textAlign: 'left',
        }}
      >
        {/* Tool icon */}
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          style={{ flexShrink: 0 }}
        >
          <path
            d="M7.5 1.75L12.25 4.5V9.5L7.5 12.25L2.75 9.5V4.5L7.5 1.75Z"
            stroke="#4DACB0"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          <circle cx="7.5" cy="7" r="1.5" fill="#4DACB0" />
        </svg>

        {/* Tool name badge */}
        <span
          style={{
            display: 'inline-block',
            padding: '2px 8px',
            borderRadius: '4px',
            background: 'rgba(77, 172, 176, 0.15)',
            color: '#4DACB0',
            fontSize: '11px',
            fontWeight: 600,
            fontFamily: 'monospace',
            textTransform: 'uppercase',
            letterSpacing: '0.3px',
          }}
        >
          {displayName}
        </span>

        {/* Chevron */}
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          style={{
            marginLeft: 'auto',
            transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
            transition: 'transform 0.15s ease',
            flexShrink: 0,
          }}
        >
          <path
            d="M4 2L8 6L4 10"
            stroke="#8BADB0"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {expanded && (
        <div
          style={{
            padding: '0 14px 14px',
            overflow: 'auto',
            maxHeight: '400px',
          }}
        >
          <pre
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: '6px',
              background: '#0D1B1C',
              color: '#E0EAEB',
              fontSize: '12px',
              lineHeight: '1.5',
              fontFamily: 'monospace',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {formattedResult}
          </pre>
        </div>
      )}
    </div>
  );
};

export default ToolResultBlock;
