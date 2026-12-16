// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { formatDateSeparator } from './format-timestamp';

// ---------------------------------------------------------------------------
// DateSeparator
//
// Horizontal rule with a centered date pill. Shows "Today", "Yesterday",
// or a formatted calendar date.
// ---------------------------------------------------------------------------

interface DateSeparatorProps {
  /** ISO-8601 timestamp or epoch ms. */
  timestamp: string | number;
}

export const DateSeparator = React.memo(function DateSeparator({
  timestamp,
}: DateSeparatorProps) {
  const label = formatDateSeparator(timestamp);

  // FINISH.md P3-32. An unparseable timestamp used to render the pill reading
  // "undefined, undefined NaN", and -- worse -- put that string in the
  // separator's aria-label, so a screen reader announced it as the heading for
  // every turn beneath it. There is nothing to head a group WITH here, so the
  // separator is simply not drawn.
  if (!label) return null;

  return (
    <div
      className="flex items-center gap-4 px-4 py-3"
      role="separator"
      aria-label={label}
    >
      <div className="h-px flex-1" style={{ backgroundColor: 'var(--c-border)' }} />
      <span
        className="shrink-0 rounded-full px-3 py-1 text-xs font-medium"
        style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-secondary)' }}
      >
        {label}
      </span>
      <div className="h-px flex-1" style={{ backgroundColor: 'var(--c-border)' }} />
    </div>
  );
});
