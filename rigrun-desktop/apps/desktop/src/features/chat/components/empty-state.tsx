// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { SuggestionChip } from './suggestion-chip';

// ---------------------------------------------------------------------------
// EmptyState
//
// Shown when a conversation has no messages. Features a time-of-day greeting,
// categorized suggestion tabs (matching Claude.ai), and staggered fade-in
// animations on suggestions.
// ---------------------------------------------------------------------------

interface EmptyStateProps {
  /** Callback when a suggestion chip is clicked. */
  onSuggestionClick: (text: string) => void;
  /** User's display name for personalized greeting. */
  username?: string;
}

type Category = 'code' | 'learn' | 'strategize' | 'write' | 'life' | null;

interface CategoryTab {
  id: Category;
  label: string;
  icon: React.ReactNode;
}

const CATEGORIES: CategoryTab[] = [
  {
    id: 'code',
    label: 'Code',
    icon: (
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
      </svg>
    ),
  },
  {
    id: 'learn',
    label: 'Learn',
    icon: (
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2zM22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" />
      </svg>
    ),
  },
  {
    id: 'strategize',
    label: 'Strategize',
    icon: (
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <path d="M2 12h20M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z" />
      </svg>
    ),
  },
  {
    id: 'write',
    label: 'Write',
    icon: (
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" />
        <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
      </svg>
    ),
  },
  {
    id: 'life',
    label: 'Life stuff',
    icon: (
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
      </svg>
    ),
  },
];

const SUGGESTIONS: Record<NonNullable<Category>, string[]> = {
  code: [
    'Write a Python function to parse JSON with error handling',
    'Debug this code and explain the issue',
    'Compare REST vs GraphQL for my use case',
    'Generate a TypeScript interface from this JSON',
    'Write unit tests for this function',
  ],
  learn: [
    'Explain quantum computing in simple terms',
    'How does end-to-end encryption work?',
    'Teach me about zero-trust architecture',
    'What are the key concepts in Rust ownership?',
    'Explain the CAP theorem with examples',
  ],
  strategize: [
    'Help me plan a system architecture for a chat app',
    'Create a project timeline for a 3-month sprint',
    'Analyze the pros and cons of microservices vs monolith',
    'Draft a risk assessment for cloud migration',
    'Help me prioritize these feature requests',
  ],
  write: [
    'Draft a project proposal outline',
    'Write a professional email about a deadline extension',
    'Create a technical design document template',
    'Help me write release notes for v2.0',
    'Draft an incident report summary',
  ],
  life: [
    'Plan a weekly meal prep schedule',
    'Help me create a morning routine',
    'Suggest a workout plan for beginners',
    'Help me organize my home office',
    'Create a reading list for leadership skills',
  ],
};

function getGreeting(hasName: boolean): string {
  const now = new Date();
  const hour = now.getHours();

  // When personalized with a name, use shorter/casual form like Claude.ai
  if (hasName) {
    if (hour < 12) return 'Morning';
    if (hour < 17) return 'Afternoon';
    return 'Evening';
  }

  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const day = dayNames[now.getDay()];

  if (hour < 12) return 'Good morning';
  if (hour < 17) return `Happy ${day}`;
  return 'Good evening';
}

export const EmptyState = React.memo(function EmptyState({
  onSuggestionClick,
  username,
}: EmptyStateProps) {
  const [activeCategory, setActiveCategory] = useState<Category>('code');

  // Re-compute greeting when the hour changes (morning → afternoon → evening)
  const [hour, setHour] = useState(() => new Date().getHours());
  useEffect(() => {
    const now = new Date();
    // Schedule next check at the top of the next hour
    const msUntilNextHour = ((60 - now.getMinutes()) * 60 - now.getSeconds()) * 1000;
    const timeout = setTimeout(() => {
      setHour(new Date().getHours());
    }, msUntilNextHour);
    return () => clearTimeout(timeout);
  }, [hour]);

  const greeting = useMemo(() => {
    const base = getGreeting(!!username);
    return username ? `${base}, ${username}` : base;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username, hour]);

  const suggestions = activeCategory ? SUGGESTIONS[activeCategory] : [];

  // -------------------------------------------------------------------------
  // FINISH.md P3-3222 -- A TABLIST IS ONE TAB STOP WHEREVER IT APPEARS.
  // -------------------------------------------------------------------------
  //
  // This is a real `role="tablist"` -- the same shape [[P3-120]] fixed in the
  // Settings dialog -- and it had the same two defects: every chip carried the
  // browser's default tabIndex of 0, so reaching the suggestions below meant
  // five Tab presses, and the arrow keys, which are the ONLY thing WAI-ARIA
  // says moves inside a tablist, did nothing at all. It is the first thing a
  // keyboard user meets in an empty conversation.
  //
  // HORIZONTAL, because this list wraps in a row rather than stacking; Settings
  // is vertical and shares the same handler shape with the other orientation.
  // AUTOMATIC ACTIVATION, for the reason P3-120 records: showing a panel is
  // cheap here, and it is what makes the change AUDIBLE to a screen reader.
  //
  // THE ONE THING THAT IS NOT LIKE SETTINGS, and it is why this is not a
  // copy-paste: `activeCategory` can be null, because clicking the selected
  // chip closes the panel. A roving stop keyed only on "is selected" would
  // leave the list with NO tab stop in that state -- the tablist would vanish
  // from the tab order entirely, which is worse than the five stops it
  // replaced. The first chip holds the stop while nothing is selected.
  const tabStopId = activeCategory ?? CATEGORIES[0].id;

  const handleTabsKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') {
      return;
    }
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    if (items.length === 0) return;

    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let target: number;
    if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = items.length - 1;
    else if (current < 0) target = 0;
    else if (e.key === 'ArrowRight') target = (current + 1) % items.length;
    else target = (current - 1 + items.length) % items.length;

    e.preventDefault();
    const el = items[target];
    el.focus();
    const key = el.dataset.categoryId as Exclude<Category, null> | undefined;
    if (key) setActiveCategory(key);
  }, []);

  return (
    <div className="flex flex-col items-center px-6 pb-6">
      <style>{fadeInStyles}</style>

      {/* Greeting with inline sparkle icon */}
      <h2
        className="mb-8 flex items-center gap-3 text-2xl sm:text-4xl font-semibold tracking-tight"
        style={{ color: 'var(--c-text-primary)' }}
      >
        <svg
          className="h-8 w-8 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          style={{ stroke: 'var(--c-accent)' }}
        >
          <path d="M12 3l1.912 5.813a2 2 0 001.275 1.275L21 12l-5.813 1.912a2 2 0 00-1.275 1.275L12 21l-1.912-5.813a2 2 0 00-1.275-1.275L3 12l5.813-1.912a2 2 0 001.275-1.275L12 3z" />
        </svg>
        {greeting}
      </h2>

      {/* Category tabs */}
      <div
        className="mb-6 flex flex-wrap justify-center gap-1.5"
        role="tablist"
        aria-label="Suggestion categories"
        aria-orientation="horizontal"
        onKeyDown={handleTabsKeyDown}
      >
        {CATEGORIES.map((cat) => (
          <button
            key={cat.id}
            type="button"
            role="tab"
            id={`empty-state-tab-${cat.id}`}
            data-category-id={cat.id}
            // P3-3222. The roving tab stop: exactly one chip is in the tab
            // order at any moment, so Tab enters and leaves the list once and
            // the arrows move within it.
            tabIndex={tabStopId === cat.id ? 0 : -1}
            aria-selected={activeCategory === cat.id}
            aria-controls={activeCategory === cat.id ? `empty-state-tabpanel-${cat.id}` : undefined}
            className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: activeCategory === cat.id ? 'var(--c-bg-hover)' : 'transparent',
              color: activeCategory === cat.id ? 'var(--c-accent)' : 'var(--c-text-secondary)',
              border: `1px solid ${activeCategory === cat.id ? 'var(--c-accent)' : 'var(--c-bg-hover)'}`,
            }}
            onClick={() => setActiveCategory(activeCategory === cat.id ? null : cat.id)}
            onMouseEnter={(e) => {
              if (activeCategory !== cat.id) {
                e.currentTarget.style.borderColor = 'var(--c-accent)';
                e.currentTarget.style.color = 'var(--c-text-primary)';
              }
            }}
            onMouseLeave={(e) => {
              if (activeCategory !== cat.id) {
                e.currentTarget.style.borderColor = 'var(--c-bg-hover)';
                e.currentTarget.style.color = 'var(--c-text-secondary)';
              }
            }}
          >
            {cat.icon}
            <span>{cat.label}</span>
          </button>
        ))}
      </div>

      {/* DUMB-USER F2: 2-col grid keeps every chip the same width — was a
          flex-wrap row where each chip sized to its label (363 / 250 / 284px). */}
      {activeCategory && (
        <div
          className="grid w-full max-w-2xl grid-cols-1 gap-2 sm:grid-cols-2"
          role="tabpanel"
          id={`empty-state-tabpanel-${activeCategory}`}
          aria-labelledby={`empty-state-tab-${activeCategory}`}
          key={activeCategory}
        >
          {suggestions.map((text, i) => (
            <div
              key={text}
              className="empty-state-fade-in"
              style={{ animationDelay: `${i * 60}ms` }}
            >
              <SuggestionChip label={text} onClick={onSuggestionClick} fullWidth />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Staggered fade-in animation
// ---------------------------------------------------------------------------

const fadeInStyles = `
@keyframes empty-state-fade-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
.empty-state-fade-in {
  opacity: 0;
  animation: empty-state-fade-in 0.3s ease-out forwards;
}
`;
