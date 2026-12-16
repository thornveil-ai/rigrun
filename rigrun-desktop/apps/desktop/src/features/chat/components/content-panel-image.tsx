// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import type { ImageContentData } from '@/stores/contentPanelStore';
import { AuthenticatedImage } from '@/components/authenticated-image';

// ---------------------------------------------------------------------------
// ContentPanelImage
//
// Full-size image viewer for the content panel. Supports zoom in/out and
// fit-to-width toggle. Displays alt text when available.
// ---------------------------------------------------------------------------

interface ContentPanelImageProps {
  data: ImageContentData;
}

const ZOOM_LEVELS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];

export const ContentPanelImage = React.memo(function ContentPanelImage({
  data,
}: ContentPanelImageProps) {
  const [zoomIndex, setZoomIndex] = useState(3); // default 100%
  const [fitWidth, setFitWidth] = useState(true);

  const zoom = ZOOM_LEVELS[zoomIndex];

  const handleZoomIn = useCallback(() => {
    setZoomIndex((i) => Math.min(i + 1, ZOOM_LEVELS.length - 1));
    setFitWidth(false);
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoomIndex((i) => Math.max(i - 1, 0));
    setFitWidth(false);
  }, []);

  const handleFitToggle = useCallback(() => {
    setFitWidth((f) => !f);
    setZoomIndex(3);
  }, []);

  return (
    <div className="flex h-full flex-col">
      {/* Zoom controls */}
      <div
        className="flex items-center justify-between border-b px-4 py-2"
        style={{ borderColor: 'var(--c-border)' }}
      >
        <div className="flex items-center gap-1">
          <ZoomButton label="Zoom out" onClick={handleZoomOut} disabled={zoomIndex === 0 || fitWidth}>
            <path d="M5 12h14" />
          </ZoomButton>
          <span className="min-w-[3rem] text-center text-xs tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
            {fitWidth ? 'Fit' : `${Math.round(zoom * 100)}%`}
          </span>
          <ZoomButton label="Zoom in" onClick={handleZoomIn} disabled={zoomIndex === ZOOM_LEVELS.length - 1 || fitWidth}>
            <path d="M12 5v14M5 12h14" />
          </ZoomButton>
        </div>
        <button
          type="button"
          onClick={handleFitToggle}
          className="rounded-md px-2 py-1 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
          style={{
            backgroundColor: fitWidth ? 'var(--c-bg-hover)' : 'transparent',
            color: fitWidth ? 'var(--c-accent)' : 'var(--c-text-secondary)',
          }}
          aria-label="Fit to width"
        >
          Fit
        </button>
      </div>

      {/* Image */}
      <div className="flex-1 overflow-auto p-4">
        {/* P0-241: `data.url` is an ABSOLUTE backend URL and /v1/files/{id}
            requires a bearer token, which no <img> tag can send. */}
        <AuthenticatedImage
          src={data.url}
          alt={data.alt ?? 'Image preview'}
          className="mx-auto"
          style={{
            width: fitWidth ? '100%' : 'auto',
            transform: fitWidth ? 'none' : `scale(${zoom})`,
            transformOrigin: 'top left',
          }}
          draggable={false}
        />
      </div>

      {/* Alt text */}
      {data.alt && (
        <div
          className="border-t px-4 py-2 text-xs"
          style={{ borderColor: 'var(--c-border)', color: 'var(--c-text-secondary)' }}
        >
          {data.alt}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// ZoomButton (internal)
// ---------------------------------------------------------------------------

interface ZoomButtonProps {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}

const ZoomButton = React.memo(function ZoomButton({
  label,
  onClick,
  disabled = false,
  children,
}: ZoomButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex h-6 w-6 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:opacity-30"
      style={{ color: 'var(--c-text-secondary)' }}
      aria-label={label}
    >
      <svg
        className="h-3.5 w-3.5"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {children}
      </svg>
    </button>
  );
});
