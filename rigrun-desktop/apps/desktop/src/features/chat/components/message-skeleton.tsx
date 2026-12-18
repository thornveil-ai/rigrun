// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';

// ---------------------------------------------------------------------------
// MessageSkeleton
//
// Shimmer loading skeletons. 3-5 placeholder bubbles with varying widths.
// Alternates left/right alignment to mimic a real conversation.
// ---------------------------------------------------------------------------

interface MessageSkeletonProps {
  /** Number of placeholder bubbles to show (3-5). */
  count?: number;
}

const SKELETON_ROWS = [
  { align: 'left', widths: ['w-3/4', 'w-1/2', 'w-5/6'] },
  { align: 'right', widths: ['w-2/3', 'w-1/2'] },
  { align: 'left', widths: ['w-5/6', 'w-3/5', 'w-2/3'] },
  { align: 'right', widths: ['w-3/4', 'w-1/3'] },
  { align: 'left', widths: ['w-1/2', 'w-4/5'] },
];

export const MessageSkeleton = React.memo(function MessageSkeleton({
  count = 4,
}: MessageSkeletonProps) {
  const rows = SKELETON_ROWS.slice(0, Math.max(3, Math.min(5, count)));

  return (
    <div className="flex flex-col gap-4 px-4 py-6" aria-busy="true" aria-label="Loading messages">
      <style>{shimmerStyles}</style>

      {rows.map((row, i) => (
        <div
          key={`skel-${i}`}
          className={`flex ${row.align === 'right' ? 'justify-end' : 'justify-start'}`}
        >
          <div
            className={`flex items-end gap-3 ${row.align === 'right' ? 'flex-row-reverse' : ''}`}
            style={{ maxWidth: '75%' }}
          >
            {/* Avatar skeleton */}
            <div
              className="skeleton-shimmer h-10 w-10 shrink-0 rounded-full"
              style={{ backgroundColor: 'var(--c-border)' }}
            />

            {/* Bubble skeleton */}
            <div
              className="flex-1 space-y-2 rounded-[20px] px-4 py-3"
              style={{
                backgroundColor: row.align === 'right' ? 'var(--c-bg-hover)' : 'var(--c-bg-surface)',
                minWidth: '120px',
              }}
            >
              {row.widths.map((w, j) => (
                <div
                  key={`skel-${i}-${j}`}
                  className={`skeleton-shimmer h-3.5 rounded ${w}`}
                  style={{
                    animationDelay: `${(i * 200) + (j * 100)}ms`,
                  }}
                />
              ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
});

const shimmerStyles = `
@keyframes skeleton-shimmer {
  0% { background-position: -200% 0; }
  100% { background-position: 200% 0; }
}
.skeleton-shimmer {
  background: linear-gradient(
    90deg,
    rgba(138, 132, 120, 0.08) 25%,
    rgba(138, 132, 120, 0.16) 50%,
    rgba(138, 132, 120, 0.08) 75%
  );
  background-size: 200% 100%;
  animation: skeleton-shimmer 1.0s ease-in-out infinite;
}
`;
