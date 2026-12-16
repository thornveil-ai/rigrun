// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';

// ---------------------------------------------------------------------------
// StopResponseBanner
//
// Prominent centered pill that appears above the input area during assistant
// streaming. Supplements the small stop button in RichInputContainer with
// a more visible call to action. Fades in/out with a transition.
// ---------------------------------------------------------------------------

interface StopResponseBannerProps {
  /** Whether the assistant is currently streaming. */
  visible: boolean;
  /** Called when the user clicks to stop streaming. */
  onStop?: () => void;
}

export const StopResponseBanner = React.memo(function StopResponseBanner({
  visible,
  onStop,
}: StopResponseBannerProps) {
  if (!visible) return null;

  return (
    <div className="flex justify-center pb-2">
      <button
        type="button"
        onClick={onStop}
        className="flex items-center gap-2 rounded-full px-4 py-1.5 text-xs font-medium shadow-lg transition-all duration-200 hover:scale-105 focus-visible:outline-none focus-visible:ring-2"
        style={{
          backgroundColor: 'var(--c-border)',
          border: '1px solid var(--c-bg-hover)',
          color: 'var(--c-text-primary)',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
          e.currentTarget.style.borderColor = 'var(--c-accent)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = 'var(--c-border)';
          e.currentTarget.style.borderColor = 'var(--c-bg-hover)';
        }}
        aria-label="Stop generating response"
      >
        <svg
          className="h-3.5 w-3.5"
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="6" y="6" width="12" height="12" rx="2" />
        </svg>
        <span>Stop response</span>
      </button>
    </div>
  );
});
