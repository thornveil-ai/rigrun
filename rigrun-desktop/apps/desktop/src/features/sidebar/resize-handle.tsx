// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, type KeyboardEvent } from 'react';
import { useSidebarStore, MIN_WIDTH, MAX_WIDTH, DEFAULT_WIDTH } from '@/stores/sidebarStore';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// ResizeHandle
//
// Thin drag handle on the right edge of the sidebar. Drag to resize the
// sidebar width (clamped to MIN_WIDTH..MAX_WIDTH). Double-click resets to
// the default width. Shows a teal accent line on hover.
// ---------------------------------------------------------------------------

export const ResizeHandle = React.memo(function ResizeHandle() {
  const { t } = useTranslation('sidebar');
  const width = useSidebarStore((s) => s.width);
  const setWidth = useSidebarStore((s) => s.setWidth);
  const resetWidth = useSidebarStore((s) => s.resetWidth);
  const isDragging = useRef(false);
  const handleRef = useRef<HTMLDivElement>(null);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      isDragging.current = true;

      const startX = e.clientX;
      const startWidth = useSidebarStore.getState().width;

      function onMouseMove(moveEvent: MouseEvent) {
        if (!isDragging.current) return;
        const delta = moveEvent.clientX - startX;
        const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + delta));
        setWidth(newWidth);
      }

      function onMouseUp() {
        isDragging.current = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }

      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    },
    [setWidth],
  );

  const handleDoubleClick = useCallback(() => {
    resetWidth();
  }, [resetWidth]);

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const currentWidth = useSidebarStore.getState().width;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setWidth(Math.max(MIN_WIDTH, currentWidth - 10));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setWidth(Math.min(MAX_WIDTH, currentWidth + 10));
    }
  }, [setWidth]);

  return (
    <div
      ref={handleRef}
      className="absolute right-0 top-0 bottom-0 z-10 cursor-col-resize group"
      style={{ width: '4px' }}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      tabIndex={0}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('resizeSidebar')}
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
    >
      {/* Visual indicator on hover */}
      <div
        className="h-full w-full transition-colors duration-150"
        style={{ backgroundColor: 'transparent' }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'var(--c-accent)';
        }}
        onMouseLeave={(e) => {
          if (!isDragging.current) {
            e.currentTarget.style.backgroundColor = 'transparent';
          }
        }}
      />
    </div>
  );
});
