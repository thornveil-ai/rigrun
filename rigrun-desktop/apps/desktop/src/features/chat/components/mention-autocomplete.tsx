// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// MentionAutocomplete
//
// Dropdown that appears when the user types `@` in the textarea. Shows a
// filtered list of system prompt templates with keyboard navigation.
// ---------------------------------------------------------------------------

export interface SystemPromptTemplate {
  id: string;
  name: string;
  description: string;
  content: string;
}

interface MentionAutocompleteProps {
  query: string;
  onSelect: (template: SystemPromptTemplate) => void;
  onDismiss: () => void;
  anchorRect: DOMRect | null;
}

// ---------------------------------------------------------------------------
// Default templates
// ---------------------------------------------------------------------------

const DEFAULT_TEMPLATES: SystemPromptTemplate[] = [
  {
    id: 'helpful-assistant',
    name: 'Helpful Assistant',
    description: 'A general-purpose helpful AI assistant',
    content:
      'You are a helpful, harmless, and honest AI assistant. Answer questions clearly and concisely.',
  },
  {
    id: 'code-expert',
    name: 'Code Expert',
    description: 'Expert programmer and code reviewer',
    content:
      'You are an expert programmer. Write clean, well-documented code. Explain your reasoning and suggest best practices.',
  },
  {
    id: 'creative-writer',
    name: 'Creative Writer',
    description: 'Creative writing and storytelling assistant',
    content:
      'You are a creative writing assistant. Help with stories, poetry, and creative content with vivid, engaging prose.',
  },
  {
    id: 'data-analyst',
    name: 'Data Analyst',
    description: 'Data analysis and visualization expert',
    content:
      'You are a data analyst. Help interpret data, suggest analyses, create visualizations, and draw insights from datasets.',
  },
];

const MAX_VISIBLE = 5;

export const MentionAutocomplete = React.memo(function MentionAutocomplete({
  query,
  onSelect,
  onDismiss,
  anchorRect,
}: MentionAutocompleteProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  // BUG FIX: Memoize filtered list to avoid unnecessary re-renders and ensure
  // stable reference for keyboard handler dependency.
  const filtered = useMemo(() => {
    const lowerQuery = query.toLowerCase();
    return DEFAULT_TEMPLATES.filter(
      (t) =>
        t.name.toLowerCase().includes(lowerQuery) ||
        t.description.toLowerCase().includes(lowerQuery),
    );
  }, [query]);

  // Reset selection when query changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Scroll active item into view
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.children[selectedIndex] as HTMLElement | undefined;
    active?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  // Keyboard navigation
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (filtered.length === 0) return;

      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i + 1) % filtered.length);
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i - 1 + filtered.length) % filtered.length);
          break;
        case 'Enter':
        case 'Tab': {
          e.preventDefault();
          // BUG FIX: Clamp selectedIndex to valid range. The index can be
          // out of bounds if the filtered list shrinks after the user
          // navigated with arrow keys.
          const safeIndex = Math.min(Math.max(0, selectedIndex), filtered.length - 1);
          if (safeIndex >= 0 && safeIndex < filtered.length) {
            onSelect(filtered[safeIndex]);
          }
          break;
        }
        case 'Escape':
          e.preventDefault();
          onDismiss();
          break;
      }
    },
    [filtered, selectedIndex, onSelect, onDismiss],
  );

  // BUG FIX: Only register the capture-phase keydown listener when there
  // are filtered results to navigate. This avoids capturing keys globally
  // when the autocomplete has nothing to show.
  useEffect(() => {
    if (filtered.length === 0) return;
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [handleKeyDown, filtered.length]);

  if (!anchorRect || filtered.length === 0) return null;

  // Position above the anchor
  const style: React.CSSProperties = {
    position: 'fixed',
    left: anchorRect.left,
    bottom: window.innerHeight - anchorRect.top + 4,
    minWidth: 240,
    maxWidth: 360,
    zIndex: 9999,
  };

  return (
    <div
      style={style}
      data-testid="mention-autocomplete"
      role="listbox"
      aria-label="System prompt templates"
    >
      <ul
        ref={listRef}
        className="overflow-y-auto rounded-lg border py-1 shadow-lg"
        style={{
          backgroundColor: 'var(--c-bg-hover)',
          borderColor: 'var(--c-border)',
          maxHeight: MAX_VISIBLE * 48,
        }}
      >
        {filtered.map((template, index) => {
          const isSelected = index === selectedIndex;
          return (
            <li
              key={template.id}
              role="option"
              aria-selected={isSelected}
              className="cursor-pointer px-3 py-2 transition-colors"
              style={{
                backgroundColor: isSelected
                  ? 'color-mix(in srgb, var(--c-accent) 15%, transparent)'
                  : 'transparent',
                borderLeft: isSelected ? '2px solid var(--c-accent)' : '2px solid transparent',
              }}
              onClick={() => onSelect(template)}
              onMouseEnter={() => setSelectedIndex(index)}
            >
              <p
                className="text-sm font-medium"
                style={{
                  color: isSelected ? 'var(--c-accent)' : 'var(--c-text-primary)',
                }}
              >
                {template.name}
              </p>
              <p
                className="text-xs"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                {template.description}
              </p>
            </li>
          );
        })}
      </ul>
    </div>
  );
});
