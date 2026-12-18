// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useCallback, useEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { saveBlob } from '@rigrun/shared/save-blob';
import { saveOutcomeNotice, saveFailureReason } from '@rigrun/shared/save-outcome';

/** Debounce delay (ms) to avoid re-rendering on every streaming token. */
const RENDER_DEBOUNCE_MS = 400;

/**
 * DOMPurify config for mermaid SVG output.
 *
 * Mermaid v11+ renders node labels inside <foreignObject> with HTML elements
 * (div, span, p, br). The default SVG profile strips foreignObject entirely,
 * leaving empty boxes. We enable both SVG and HTML profiles and explicitly
 * add foreignObject + common HTML tags mermaid uses for labels.
 */
const MERMAID_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, html: true },
  ADD_TAGS: ['foreignObject'],
  ADD_ATTR: ['requiredFeatures', 'xmlns'],
};

// ---------------------------------------------------------------------------
// MermaidBlock — renders mermaid diagram definitions to SVG
//
// Lazy-loads mermaid on first use. Shows the raw code with a spinner while
// rendering. Falls back to a plain code block if rendering fails.
// Features: theme-aware (dark/light), zoom on click, export as SVG/PNG.
// ---------------------------------------------------------------------------

interface MermaidBlockProps {
  code: string;
}

let mermaidPromise: Promise<typeof import('mermaid')> | null = null;
let mermaidReady = false;

function getMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => {
      const mermaid = mod.default;
      mermaid.initialize({
        startOnLoad: false,
        theme: 'neutral',
        fontFamily: 'Inter, system-ui, sans-serif',
        securityLevel: 'strict',
      });
      mermaidReady = true;
      return mod;
    });
  }
  return mermaidPromise;
}

let renderCounter = 0;

export const MermaidBlock = React.memo(function MermaidBlock({
  code,
}: MermaidBlockProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [svgHtml, setSvgHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // Debounce: wait for code to stabilize before rendering.
    // During streaming, code changes on every token — rendering incomplete
    // mermaid syntax produces error SVGs that pollute the DOM.
    timer = setTimeout(() => {
      if (cancelled) return;

      async function render() {
        try {
          setIsLoading(true);
          setError(null);

          await getMermaid();
          if (cancelled) return;

          const mermaid = (await mermaidPromise!).default;
          const id = `mermaid-${++renderCounter}`;
          const { svg } = await mermaid.render(id, code.trim());

          if (!cancelled) {
            setSvgHtml(svg);
            setIsLoading(false);
          }
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Failed to render diagram');
            setIsLoading(false);
          }
        } finally {
          // Clean up orphaned mermaid error elements from the DOM.
          // mermaid.render() creates temporary containers that persist on error.
          document.querySelectorAll('[id^="dmermaid-"]').forEach((el) => el.remove());
        }
      }

      render();
    }, RENDER_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [code]);

  // -------------------------------------------------------------------------
  // Exporting the diagram — FINISH.md P0-203.
  //
  // Both exports below built a `<a download>` over a blob URL and clicked it.
  // On the packaged renderer's `app://` origin that writes nothing, fires no
  // `will-download`, and throws nothing — the same defect P0-160 and P0-167
  // removed from every download in `apps/desktop/src`. They survived because
  // that sweep's roots were a hand-typed array which did not include
  // `packages/`.
  //
  // The PNG path was worse than the SVG one, and instructively so: every
  // failure in it — no `<svg>` in the container, no 2D context, a `toBlob` that
  // hands back null, an `Image` that refuses to decode the serialised SVG —
  // was a bare `return` out of a callback. Five ways to press Export PNG and
  // get nothing at all, with no way to tell them from a write that worked.
  // Each one now SAYS SO. That is the standing rule for this row: a mutation
  // asserts it applied, or it is loud about why it did not.
  // -------------------------------------------------------------------------
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  /** Hand a blob to the single writer and render whichever of the three it is. */
  const writeBlob = useCallback((blob: Blob, filename: string) => {
    setSaveNotice(null);
    setSaveError(null);
    return saveBlob(blob, filename)
      .then((outcome) => setSaveNotice(saveOutcomeNotice(outcome)))
      .catch((err: unknown) => setSaveError(saveFailureReason(err)));
  }, []);

  const handleExportSvg = useCallback(() => {
    if (!svgHtml) {
      setSaveNotice(null);
      setSaveError('There is no rendered diagram to export yet.');
      return;
    }
    void writeBlob(new Blob([svgHtml], { type: 'image/svg+xml' }), 'diagram.svg');
  }, [svgHtml, writeBlob]);

  const handleExportPng = useCallback(async () => {
    setSaveNotice(null);
    setSaveError(null);

    if (!svgHtml || !containerRef.current) {
      setSaveError('There is no rendered diagram to export yet.');
      return;
    }
    const svgEl = containerRef.current.querySelector('svg');
    if (!svgEl) {
      setSaveError('The diagram could not be read back from the page, so no image was produced.');
      return;
    }

    const canvas = document.createElement('canvas');
    const svgData = new XMLSerializer().serializeToString(svgEl);
    const svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    const png = await new Promise<Blob | null>((resolve) => {
      const img = new Image();
      const done = (value: Blob | null) => {
        URL.revokeObjectURL(url);
        img.onload = null;
        img.onerror = null;
        resolve(value);
      };
      img.onload = () => {
        canvas.width = img.width * 2;
        canvas.height = img.height * 2;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          done(null);
          return;
        }
        ctx.scale(2, 2);
        ctx.drawImage(img, 0, 0);
        canvas.toBlob((blob) => done(blob));
      };
      img.onerror = () => done(null);
      img.src = url;
    });

    if (!png) {
      setSaveError('The diagram could not be rasterised to PNG, so nothing was written.');
      return;
    }
    await writeBlob(png, 'diagram.png');
  }, [svgHtml, writeBlob]);

  const toggleZoom = useCallback(() => {
    setIsZoomed((z) => !z);
  }, []);

  // Close zoom overlay on Escape key
  useEffect(() => {
    if (!isZoomed) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsZoomed(false);
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isZoomed]);

  // Loading state
  if (isLoading) {
    return (
      <div
        className="my-2 flex items-center gap-2 rounded-lg px-4 py-6"
        style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
      >
        <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="var(--c-text-secondary)" strokeWidth="2">
          <circle cx="12" cy="12" r="10" strokeDasharray="31.4" strokeDashoffset="10" />
        </svg>
        <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          Rendering diagram...
        </span>
      </div>
    );
  }

  // Error state — show raw code
  if (error) {
    return (
      <div className="my-2 overflow-hidden rounded-lg" style={{ border: '1px solid var(--c-border)' }}>
        <div
          className="flex items-center gap-2 px-3 py-1.5 text-xs"
          style={{ backgroundColor: 'rgba(185, 28, 28, 0.1)', color: '#FCA5A5' }}
        >
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
          Diagram error: {error}
        </div>
        <pre
          className="overflow-x-auto p-3 text-xs"
          style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-secondary)' }}
        >
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  // Success — rendered SVG
  return (
    <>
      <div className="group my-2 overflow-hidden rounded-lg" style={{ border: '1px solid var(--c-border)' }}>
        {/* Header toolbar */}
        <div
          className="flex items-center justify-between px-3 py-1.5"
          style={{ backgroundColor: 'var(--c-bg-surface)', borderBottom: '1px solid var(--c-border)' }}
        >
          <span className="text-[11px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Mermaid Diagram
          </span>
          <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
            <ToolbarButton label="Zoom" onClick={toggleZoom}>
              <path d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0zM10 7v6m3-3H7" />
            </ToolbarButton>
            <ToolbarButton label="Export SVG" onClick={handleExportSvg}>
              <path d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </ToolbarButton>
            <ToolbarButton label="Export PNG" onClick={handleExportPng}>
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <polyline points="21,15 16,10 5,21" />
            </ToolbarButton>
          </div>
        </div>

        {/* Diagram container */}
        <div
          ref={containerRef}
          className="flex items-center justify-center overflow-auto p-4 cursor-pointer"
          style={{ backgroundColor: 'var(--c-bg-primary)', minHeight: 100 }}
          onClick={toggleZoom}
          dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(svgHtml ?? '', MERMAID_SANITIZE_CONFIG) }}
        />

        {/* What the last export did. P0-203: written, cancelled and failed are
            three different sentences, and cancelled is not an error. */}
        {(saveNotice || saveError) && (
          <div
            className="px-3 py-1.5 text-[11px]"
            style={{ borderTop: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
          >
            {saveError && (
              <p role="alert" className="m-0" style={{ color: 'var(--c-danger, #EF5350)' }}>
                {saveError}
              </p>
            )}
            {saveNotice && (
              <p role="status" className="m-0" style={{ color: 'var(--c-text-secondary)' }}>
                {saveNotice}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Zoom overlay */}
      {isZoomed && svgHtml && (
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)' }}
          onClick={toggleZoom}
        >
          <div
            className="max-h-[90vh] max-w-[90vw] overflow-auto rounded-xl p-6"
            style={{ backgroundColor: 'var(--c-bg-surface)' }}
            onClick={(e) => e.stopPropagation()}
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(svgHtml, MERMAID_SANITIZE_CONFIG) }}
          />
        </div>
      )}
    </>
  );
});

// Small toolbar icon button
function ToolbarButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className="btn-press flex h-6 w-6 items-center justify-center rounded transition-colors"
      style={{ color: 'var(--c-text-secondary)' }}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      onMouseEnter={(e) => {
        e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
        e.currentTarget.style.color = 'var(--c-text-primary)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.backgroundColor = 'transparent';
        e.currentTarget.style.color = 'var(--c-text-secondary)';
      }}
      title={label}
      aria-label={label}
    >
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}
