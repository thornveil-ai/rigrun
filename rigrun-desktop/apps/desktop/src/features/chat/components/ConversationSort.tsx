// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, useState, useEffect } from 'react';

// ---------------------------------------------------------------------------
// ConversationSort
//
// Compact dropdown for sorting the conversation list. Renders as a small
// button that opens a dropdown with sort options.
// ---------------------------------------------------------------------------

export type SortOption = 'updated' | 'created' | 'title' | 'messageCount' | 'cost';

const SORT_LABELS: Record<SortOption, string> = {
  updated: 'Last updated',
  created: 'Date created',
  title: 'Title A-Z',
  messageCount: 'Most messages',
  cost: 'Highest cost',
};

interface ConversationSortProps {
  value: SortOption;
  onChange: (option: SortOption) => void;
}

export const ConversationSort = React.memo(function ConversationSort({
  value,
  onChange,
}: ConversationSortProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [btnHovered, setBtnHovered] = useState(false);
  const [hoveredItem, setHoveredItem] = useState<SortOption | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const handleSelect = useCallback(
    (option: SortOption) => {
      onChange(option);
      setIsOpen(false);
    },
    [onChange],
  );

  // Close when clicking outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const sortOptions = Object.entries(SORT_LABELS) as [SortOption, string][];

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs shadow-subtle transition-colors duration-150"
        style={{
          color: btnHovered
            ? 'var(--c-text-primary)'
            : 'var(--c-text-secondary)',
          backgroundColor: btnHovered
            ? 'var(--c-bg-secondary)'
            : 'var(--c-bg-primary)',
          border: '1px solid var(--c-border)',
          outline: 'none',
        }}
        onMouseEnter={() => setBtnHovered(true)}
        onMouseLeave={() => setBtnHovered(false)}
        onClick={() => setIsOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={`Sort by: ${SORT_LABELS[value]}`}
      >
        {/* Sort icon */}
        <svg
          className="h-3 w-3"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12"
          />
        </svg>
        <span>{SORT_LABELS[value]}</span>
        <svg
          className={`h-3 w-3 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>

      {isOpen && (
        <ul
          className="absolute right-0 z-50 mt-1 min-w-[160px] overflow-hidden rounded-lg py-1 shadow-large"
          style={{
            border: '1px solid var(--c-border)',
            backgroundColor: 'var(--c-bg-surface)',
          }}
          role="listbox"
          aria-label="Sort options"
        >
          {sortOptions.map(([option, label]) => {
            const isActive = option === value;
            const isHovered = hoveredItem === option;

            let itemBg: string;
            let itemColor: string;
            let fontWeight: number | undefined;

            if (isActive) {
              itemBg = 'var(--c-bg-hover)';
              itemColor = 'var(--c-accent)';
              fontWeight = 500;
            } else if (isHovered) {
              itemBg = 'var(--c-bg-secondary)';
              itemColor = 'var(--c-text-primary)';
              fontWeight = undefined;
            } else {
              itemBg = 'transparent';
              itemColor = 'var(--c-text-primary)';
              fontWeight = undefined;
            }

            return (
              <li
                key={option}
                role="option"
                aria-selected={isActive}
                className="cursor-pointer px-3 py-1.5 text-xs transition-colors duration-150"
                style={{
                  backgroundColor: itemBg,
                  color: itemColor,
                  fontWeight,
                }}
                onMouseEnter={() => setHoveredItem(option)}
                onMouseLeave={() => setHoveredItem(null)}
                onClick={() => handleSelect(option)}
              >
                {label}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
