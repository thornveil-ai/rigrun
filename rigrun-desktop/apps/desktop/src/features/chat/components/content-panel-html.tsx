// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo, useState } from 'react';
import type { HtmlContentData } from '@/stores/contentPanelStore';
import { useTranslation } from '@/lib/use-translation';
import {
  usePreviewBlockedResources,
  withPreviewCspReporter,
} from './preview-blocked-resources';

// ---------------------------------------------------------------------------
// ContentPanelHTML — Sandboxed HTML live preview
//
// Renders user-provided HTML in a sandboxed iframe (allow-scripts only).
// Features: viewport toggle (desktop/mobile), dark mode injection, source view.
// ---------------------------------------------------------------------------

type Viewport = 'desktop' | 'tablet' | 'mobile';

const VIEWPORT_WIDTHS: Record<Viewport, string> = {
  desktop: '100%',
  tablet: '768px',
  mobile: '375px',
};

interface ContentPanelHTMLProps {
  data: HtmlContentData;
}

export const ContentPanelHTML = React.memo(function ContentPanelHTML({
  data,
}: ContentPanelHTMLProps) {
  const { t } = useTranslation('chat');
  const [viewport, setViewport] = useState<Viewport>('desktop');
  const [showSource, setShowSource] = useState(false);
  // FINISH.md P0-268 — this panel renders HTML a MODEL wrote, inside a srcdoc
  // frame that inherits the application's CSP. Anything remote in it is
  // refused, the frame fires `load` anyway, and until now the pane simply
  // showed the wrong page. See `preview-blocked-resources.ts` for the
  // measurement and for what this instrument cannot see.
  const { token, blocked, frameRef } = usePreviewBlockedResources(data.html);
  // Default dark mode to match the app theme (always dark in current design)
  const [darkMode, setDarkMode] = useState(true);

  // Build the sandboxed HTML with optional dark mode injection.
  // If the content is already a full HTML document (has <html> or <!DOCTYPE>),
  // use it directly and only inject dark mode styles. Otherwise, wrap in a
  // basic document shell.
  const srcDoc = useMemo(() => {
    const isFullDocument = /^\s*<!doctype\s|^\s*<html[\s>]/i.test(data.html);
    const darkStyles = darkMode
      ? `<style>
:root{color-scheme:dark}
body{background:#1a1a2e!important;color:#e0e0e0!important}
h1,h2,h3,h4,h5,h6{color:#f0f0f0!important}
a{color:#64b5f6!important}
table,th,td{border-color:#444!important}
th{background:#2a2a3e!important}
code,pre{background:#2a2a3e!important;color:#e0e0e0!important}
hr{border-color:#444!important}
</style>`
      : '';

    if (isFullDocument) {
      // Inject dark mode styles into existing document's <head>
      if (darkMode) {
        return data.html.replace(/<\/head>/i, `${darkStyles}</head>`);
      }
      return data.html;
    }

    // Fragment: wrap in a full HTML document for consistent rendering
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${darkStyles}
<style>body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif}</style>
</head>
<body>${data.html}</body>
</html>`;
  }, [data.html, darkMode]);

  // Applied to the finished document rather than inside each branch above:
  // `isFullDocument` content is the model's own markup and may have no <head>
  // at all, and `withPreviewCspReporter` handles all three shapes. It must be
  // first in the document — a violation raised before the listener exists is
  // not observed, and this module says so rather than implying completeness.
  const instrumentedSrcDoc = useMemo(
    () => withPreviewCspReporter(srcDoc, token),
    [srcDoc, token],
  );

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(data.html).catch(() => {});
  }, [data.html]);

  if (showSource) {
    return (
      <div className="flex h-full flex-col">
        {/* Source toolbar */}
        <div
          className="flex items-center justify-between border-b px-3 py-2"
          style={{ borderColor: 'var(--c-border)' }}
        >
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            HTML Source
          </span>
          <div className="flex items-center gap-1">
            <ToolBtn label="Copy" onClick={handleCopy}>
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
            </ToolBtn>
            <ToolBtn label="Preview" onClick={() => setShowSource(false)}>
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
              <circle cx="12" cy="12" r="3" />
            </ToolBtn>
          </div>
        </div>
        <pre
          className="flex-1 overflow-auto p-4 text-xs leading-relaxed"
          style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-primary)', fontFamily: "'JetBrains Mono', monospace" }}
        >
          <code>{data.html}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Preview toolbar */}
      <div
        className="flex items-center justify-between border-b px-3 py-2"
        style={{ borderColor: 'var(--c-border)' }}
      >
        {/* Viewport selector */}
        <div className="flex items-center gap-1">
          {(['desktop', 'tablet', 'mobile'] as Viewport[]).map((vp) => (
            <button
              key={vp}
              type="button"
              className="btn-press rounded px-2 py-0.5 text-[11px] font-medium transition-colors"
              style={{
                backgroundColor: viewport === vp ? 'var(--c-bg-hover)' : 'transparent',
                color: viewport === vp ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
              }}
              onClick={() => setViewport(vp)}
              title={`${vp} viewport (${VIEWPORT_WIDTHS[vp]})`}
              aria-label={`${vp} viewport (${VIEWPORT_WIDTHS[vp]})`}
              aria-pressed={viewport === vp}
            >
              {vp === 'desktop' ? '🖥' : vp === 'tablet' ? '📱' : '📲'}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1">
          {/* Dark mode toggle */}
          <ToolBtn label={darkMode ? 'Light mode' : 'Dark mode'} onClick={() => setDarkMode((d) => !d)}>
            {darkMode ? (
              <><circle cx="12" cy="12" r="5" /><line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" /><line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" /><line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" /><line x1="4.22" y1="19.78" x2="5.64" y2="18.36" /><line x1="18.36" y1="5.64" x2="19.78" y2="4.22" /></>
            ) : (
              <path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" />
            )}
          </ToolBtn>
          {/* View source toggle */}
          <ToolBtn label="View source" onClick={() => setShowSource(true)}>
            <polyline points="16 18 22 12 16 6" />
            <polyline points="8 6 2 12 8 18" />
          </ToolBtn>
        </div>
      </div>

      {/* Sandboxed iframe */}
      <div
        className="flex flex-1 items-start justify-center overflow-auto p-2"
        style={{ backgroundColor: darkMode ? 'var(--c-bg-primary)' : 'var(--c-bg-secondary)' }}
      >
        <iframe
          ref={frameRef}
          srcDoc={instrumentedSrcDoc}
          sandbox="allow-scripts"
          title="HTML Preview"
          className="rounded border"
          style={{
            width: VIEWPORT_WIDTHS[viewport],
            maxWidth: '100%',
            height: '100%',
            border: '1px solid var(--c-border)',
            backgroundColor: darkMode ? '#1a1a2e' : '#fff',
          }}
        />
      </div>
      {blocked.length > 0 && (
        <div
          data-testid="preview-blocked-note"
          className="px-3 py-2 text-xs"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            borderTop: '1px solid var(--c-border)',
            color: 'var(--c-text-secondary)',
          }}
        >
          <span style={{ color: 'var(--c-text-primary)' }}>
            {t('preview.blocked.title', { count: blocked.length })}
          </span>{' '}
          <span>{t('preview.blocked.detail')}</span>
          <ul className="mt-1 space-y-0.5 font-mono text-[10px]">
            {blocked.map((b) => (
              <li key={`${b.directive}|${b.blockedURI}`}>
                {b.directive}
                {b.blockedURI ? ` ← ${b.blockedURI}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
});

// Small toolbar icon button
function ToolBtn({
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
      className="btn-press flex h-6 w-6 items-center justify-center rounded transition-colors rr-hover-bg rr-hover-fg"
      style={{ color: 'var(--c-text-secondary)' }}
      onClick={onClick}
      title={label}
      aria-label={label}
    >
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}
