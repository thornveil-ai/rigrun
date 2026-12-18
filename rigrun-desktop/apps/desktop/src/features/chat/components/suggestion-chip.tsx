// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';

// ---------------------------------------------------------------------------
// SuggestionChip
//
// Pill-shaped suggestion button for the empty conversation state.
// Warm neutral background with teal border on hover.
// ---------------------------------------------------------------------------

interface SuggestionChipProps {
  label: string;
  onClick: (label: string) => void;
  fullWidth?: boolean;
}

export const SuggestionChip = React.memo(function SuggestionChip({
  label,
  onClick,
  fullWidth = false,
}: SuggestionChipProps) {
  return (
    <button
      type="button"
      onClick={() => onClick(label)}
      // DUMB-USER F2: fullWidth lets the parent grid sit chips in equal-width
      // cells. Pill rounding stays; width comes from the parent column.
      className={`rounded-full border px-4 py-2 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${fullWidth ? 'w-full text-left' : ''}`}
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        borderColor: 'var(--c-bg-hover)',
        color: 'var(--c-text-primary)',
      }}
      onMouseEnter={(e) => {
        (e.currentTarget.style.borderColor = 'var(--c-accent)');
        (e.currentTarget.style.backgroundColor = 'var(--c-border)');
      }}
      onMouseLeave={(e) => {
        (e.currentTarget.style.borderColor = 'var(--c-bg-hover)');
        (e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)');
      }}
      aria-label={`Suggestion: ${label}`}
    >
      {label}
    </button>
  );
});
