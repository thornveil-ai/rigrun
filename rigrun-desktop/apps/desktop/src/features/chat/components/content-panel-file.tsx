// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { downloadFromBackend } from '@/lib/download-file';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';
import DOMPurify from 'dompurify';
import { MarkdownRenderer } from '@rigrun/markdown-renderer';
import { apiFetchRaw, getFileApiBase } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import type { FileContentData } from '@/stores/contentPanelStore';
import { AuthenticatedImage } from '@/components/authenticated-image';
import { PdfPreview, useAuthenticatedPdfBytes } from './pdf-preview';
import { saveServedBytes } from '@/lib/save-blob';

// ---------------------------------------------------------------------------
// ContentPanelFile
//
// Full document viewer for the content panel. Renders files the way their
// native application would — Word-style pages, Excel grids, PowerPoint
// slide decks, PDF iframes, and syntax-highlighted code.
// ---------------------------------------------------------------------------

interface ContentPanelFileProps {
  data: FileContentData;
}

// MIME type constants for Office formats.
const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const MAX_PREVIEW_SIZE = 10 * 1024 * 1024; // 10MB

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFriendlyType(mimeType: string): string {
  if (mimeType === MIME_DOCX) return 'Word Document';
  if (mimeType === MIME_XLSX) return 'Excel Spreadsheet';
  if (mimeType === MIME_PPTX) return 'PowerPoint Presentation';
  if (mimeType === 'application/pdf') return 'PDF Document';
  if (mimeType === 'application/msword') return 'Word Document (Legacy)';
  if (mimeType === 'application/vnd.ms-excel') return 'Excel Spreadsheet (Legacy)';
  if (mimeType === 'application/vnd.ms-powerpoint') return 'PowerPoint (Legacy)';
  if (mimeType === 'application/json') return 'JSON';
  if (mimeType === 'application/xml' || mimeType === 'text/xml') return 'XML';
  if (mimeType === 'text/plain') return 'Plain Text';
  if (mimeType === 'text/csv') return 'CSV';
  if (mimeType === 'text/markdown') return 'Markdown';
  if (mimeType.startsWith('image/')) return mimeType.replace('image/', '').toUpperCase() + ' Image';
  if (mimeType.startsWith('text/')) return mimeType.replace('text/', '');
  return mimeType;
}

function isTextType(mimeType: string): boolean {
  return mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml';
}

/** Returns true for document types that support server-side text extraction. */
function isExtractableType(mimeType: string): boolean {
  return (
    mimeType === 'application/pdf' ||
    mimeType === MIME_DOCX ||
    mimeType === MIME_PPTX ||
    mimeType === MIME_XLSX ||
    mimeType === 'application/msword' ||
    mimeType === 'application/vnd.ms-excel' ||
    mimeType === 'application/vnd.ms-powerpoint'
  );
}

/**
 * Rewrites a file URL to its server-side text-extraction endpoint.
 * `/v1/files/{id}` -> `/v1/files/{id}/text` (fileapi handleGetFileText).
 */
function toTextUrl(url: string): string {
  return url.replace(/\/v1\/files\/([^/]+)$/, '/v1/files/$1/text');
}

// ---------------------------------------------------------------------------
// Workbook parsing — the wire format the Go extractor emits
//
// FINISH.md P0-166. One block per worksheet, tab-separated rows:
//
//   --- Sheet: Budget ---
//   Item\tCost
//   Widget\t19.99
//
// The marker literal is pinned on BOTH sides: xlsxSheetMarker() in
// go-server/internal/files/extract.go has a test asserting the same string, and
// so does this file. A rename on one side alone shows up as a failing test
// rather than as a preview pane that silently renders nothing.
// ---------------------------------------------------------------------------

const SHEET_MARKER = /^--- Sheet: (.*) ---$/;

/** How many rows are put in the DOM before the grid says it has stopped. */
export const MAX_GRID_ROWS = 2000;

export interface WorkbookSheet {
  name: string;
  rows: string[][];
  /**
   * Set when the extractor said it could not read this sheet in full. The Go
   * side emits a marker line rather than stopping, so the rows above it are
   * real and everything after is missing -- and a partial grid that looks
   * complete is the exact failure this item exists to remove. Lifted out of
   * `rows` so it can never be mistaken for a cell value.
   */
  partial?: string;
}

// go-server/internal/files/extract.go writes one of these when a worksheet part
// fails mid-parse or hits its size ceiling. Pinned on both sides.
const SHEET_PROBLEM = /^(\[sheet (?:truncated|could not be read): .*\]|\.\.\. \[truncated: .*\])$/;

export function parseExtractedWorkbook(text: string): WorkbookSheet[] {
  const sheets: WorkbookSheet[] = [];
  let current: WorkbookSheet | null = null;

  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const marker = SHEET_MARKER.exec(line);
    if (marker) {
      current = { name: marker[1], rows: [] };
      sheets.push(current);
      continue;
    }
    // Anything before the first marker is not sheet data (an error body, an
    // empty response). Dropping it here is what lets the caller distinguish
    // "no sheets" from "a sheet with no rows" and say the right thing.
    if (!current) continue;
    const problem = SHEET_PROBLEM.exec(line);
    if (problem) {
      current.partial = problem[1];
      continue;
    }
    current.rows.push(line.split('\t'));
  }

  // The extractor separates blocks with a blank line and ends the file with a
  // newline, so every sheet picks up trailing empties that are punctuation, not
  // data. Interior blank rows are REAL — they are rows the spreadsheet skipped —
  // so only the trailing ones come off.
  for (const sheet of sheets) {
    while (sheet.rows.length > 0 && sheet.rows[sheet.rows.length - 1].every((c) => c === '')) {
      sheet.rows.pop();
    }
  }
  return sheets;
}

/** 0 -> "A", 25 -> "Z", 26 -> "AA". The column ruler down the top of the grid. */
export function columnLabel(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

// ---------------------------------------------------------------------------
// SpreadsheetGrid — every sheet, named, with its real geometry
//
// The old panel hard-coded the caption "Sheet 1" over whatever the parser
// happened to return, and the parser only ever returned one sheet. A workbook
// with three tabs previewed as one and said nothing about the other two.
// ---------------------------------------------------------------------------

function SpreadsheetGrid({ content }: { content: string }) {
  const { t } = useTranslation('chat');
  const sheets = useMemo(() => parseExtractedWorkbook(content), [content]);
  const [selected, setSelected] = useState(0);
  const active = selected < sheets.length ? selected : 0;

  if (sheets.length === 0) {
    // The panel that renders nothing and does not say why is the defect. This
    // is the one honest thing to show when the backend returned no sheets.
    return (
      <p
        data-testid="xlsx-no-sheets"
        className="py-8 text-center text-xs"
        style={{ color: 'hsl(var(--muted-foreground))' }}
      >
        {t('filePreview.xlsx.noSheets')}
      </p>
    );
  }

  const sheet = sheets[active];
  const shown = sheet.rows.slice(0, MAX_GRID_ROWS);
  const columns = shown.reduce((max, r) => Math.max(max, r.length), 0);

  return (
    <div
      className="excel-grid mx-auto"
      data-testid="xlsx-grid"
      style={{
        maxWidth: '100%',
        backgroundColor: 'hsl(var(--card))',
        boxShadow: '0 2px 12px rgba(0,0,0,0.3), 0 0 0 1px hsl(var(--border))',
      }}
    >
      {/* Sheet tabs — all of them, named, because all of them are in the file. */}
      <div
        className="flex flex-wrap items-center gap-1 px-2 py-1.5"
        style={{ backgroundColor: 'hsl(var(--surface-variant))', borderBottom: '1px solid hsl(var(--border))' }}
        role="tablist"
        aria-label={t('filePreview.xlsx.worksheets')}
      >
        {sheets.map((s, i) => (
          <button
            key={`${s.name}-${i}`}
            type="button"
            role="tab"
            aria-selected={i === active}
            data-testid={`xlsx-sheet-tab-${i}`}
            onClick={() => setSelected(i)}
            className="rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={
              i === active
                ? { backgroundColor: 'hsl(var(--card))', color: 'hsl(var(--primary))' }
                : { backgroundColor: 'transparent', color: 'hsl(var(--muted-foreground))' }
            }
          >
            {s.name}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto">
        {shown.length === 0 ? (
          <p
            data-testid="xlsx-empty-sheet"
            className="px-3 py-6 text-xs italic"
            style={{ color: 'hsl(var(--muted-foreground))' }}
          >
            {t('filePreview.xlsx.emptySheet')}
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th
                  className="excel-corner"
                  scope="col"
                  aria-label={t('filePreview.xlsx.rowNumbers')}
                />
                {Array.from({ length: columns }, (_, c) => (
                  <th key={c} scope="col">
                    {columnLabel(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((row, r) => (
                <tr key={r}>
                  <th className="excel-rownum" scope="row">
                    {r + 1}
                  </th>
                  {Array.from({ length: columns }, (_, c) => (
                    <td key={c}>{row[c] ?? ''}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {sheet.rows.length > shown.length && (
        <p
          data-testid="xlsx-row-cap"
          className="px-3 py-1.5 text-[10px]"
          style={{ color: 'hsl(var(--muted-foreground))', borderTop: '1px solid hsl(var(--border))' }}
        >
          {t('filePreview.xlsx.rowCap', {
            shown: shown.length.toLocaleString(),
            total: sheet.rows.length.toLocaleString(),
          })}
        </p>
      )}

      {sheet.partial && (
        <p
          role="alert"
          data-testid="xlsx-partial"
          className="px-3 py-1.5 text-[10px]"
          style={{ color: 'var(--c-danger)', borderTop: '1px solid hsl(var(--border))' }}
        >
          {t('filePreview.xlsx.partial', { reason: sheet.partial })}
        </p>
      )}

      {/* What this preview is NOT. The old one implied a full Excel render. */}
      <p
        data-testid="xlsx-fidelity-note"
        className="px-3 py-1.5 text-[10px]"
        style={{ color: 'hsl(var(--text-tertiary))', borderTop: '1px solid hsl(var(--border))' }}
      >
        {t('filePreview.xlsx.fidelityNote')}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// useFilePreview — loads format-specific preview content
// ---------------------------------------------------------------------------

interface PreviewState {
  type: 'loading' | 'image' | 'pdf' | 'text' | 'markdown' | 'docx' | 'xlsx' | 'slides' | 'unsupported' | 'too-large' | 'error';
  content?: string;
  error?: string;
}

function useFilePreview(data: FileContentData): PreviewState {
  const [state, setState] = useState<PreviewState>({ type: 'loading' });

  useEffect(() => {
    setState({ type: 'loading' });

    if (!data.url) {
      setState({ type: 'unsupported' });
      return;
    }

    if (data.sizeBytes > MAX_PREVIEW_SIZE) {
      setState({ type: 'too-large' });
      return;
    }

    const abortController = new AbortController();
    const { signal } = abortController;

    if (data.mimeType.startsWith('image/')) {
      setState({ type: 'image' });
      return () => abortController.abort();
    }

    if (data.mimeType === 'application/pdf') {
      setState({ type: 'pdf' });
      return () => abortController.abort();
    }

    const isMarkdown = data.mimeType === 'text/markdown' ||
      data.filename.endsWith('.md') ||
      data.filename.endsWith('.mdx');
    if (isMarkdown) {
      apiFetchRaw(data.url, { baseUrl: '', signal })
        .then((r) => r.text())
        .then((text) => {
          if (!signal.aborted) setState({ type: 'markdown', content: text });
        })
        .catch((e: unknown) => {
          if (!signal.aborted) setState({ type: 'error', error: e instanceof Error ? e.message : String(e) });
        });
      return () => abortController.abort();
    }

    if (isTextType(data.mimeType)) {
      apiFetchRaw(data.url, { baseUrl: '', signal })
        .then((r) => r.text())
        .then((text) => {
          if (!signal.aborted) setState({ type: 'text', content: text });
        })
        .catch((e: unknown) => {
          if (!signal.aborted) setState({ type: 'error', error: e instanceof Error ? e.message : String(e) });
        });
      return () => abortController.abort();
    }

    if (data.mimeType === MIME_DOCX) {
      apiFetchRaw(data.url, { baseUrl: '', signal })
        .then((r) => r.arrayBuffer())
        .then(async (buffer) => {
          const mammoth = await import('mammoth');
          const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
          if (!signal.aborted) {
            setState({ type: 'docx', content: DOMPurify.sanitize(result.value) });
          }
        })
        .catch((e: unknown) => {
          if (!signal.aborted) setState({ type: 'error', error: e instanceof Error ? e.message : String(e) });
        });
      return () => abortController.abort();
    }

    // FINISH.md P0-166. This used to be `await import('xlsx')` followed by
    // XLSX.read(buffer) -- SheetJS 0.18.5, which carries CVE-2023-30533
    // (prototype pollution reachable from parse) and CVE-2024-22363 with no
    // fixed release on npm. It ran here, in the RENDERER, over bytes that
    // arrived as a user attachment. A drag-and-drop was enough to reach it.
    //
    // It now takes the same route .pptx already took: the backend extracts,
    // the renderer draws. go-server/internal/files/extract.go does it on
    // archive/zip + encoding/xml, in a language with no prototype chain to
    // pollute and an XML reader that does not resolve external entities.
    if (data.mimeType === MIME_XLSX) {
      const textUrl = toTextUrl(data.url);
      apiFetchRaw(textUrl, { baseUrl: '', signal })
        .then((r) => r.text())
        .then((text) => {
          if (!signal.aborted) setState({ type: 'xlsx', content: text });
        })
        .catch((e: unknown) => {
          if (!signal.aborted) setState({ type: 'error', error: e instanceof Error ? e.message : String(e) });
        });
      return () => abortController.abort();
    }

    if (data.mimeType === MIME_PPTX) {
      const textUrl = toTextUrl(data.url);
      apiFetchRaw(textUrl, { baseUrl: '', signal })
        .then((r) => r.text())
        .then((text) => {
          if (!signal.aborted) setState({ type: 'slides', content: text });
        })
        .catch((e: unknown) => {
          if (!signal.aborted) setState({ type: 'error', error: e instanceof Error ? e.message : String(e) });
        });
      return () => abortController.abort();
    }

    setState({ type: 'unsupported' });
  }, [data.url, data.mimeType, data.sizeBytes, data.fileId, data.filename]);

  return state;
}

// ---------------------------------------------------------------------------
// Slide renderer — looks like actual PowerPoint slides
// ---------------------------------------------------------------------------

function SlideCards({ content }: { content: string }) {
  const slides = content.split(/^--- Slide \d+ ---$/m).filter((s) => s.trim());
  if (slides.length === 0) {
    return <p style={{ color: 'hsl(var(--muted-foreground))' }} className="text-xs italic">No slide content extracted.</p>;
  }
  return (
    <div className="flex flex-col gap-5 py-2">
      {slides.map((slide, i) => (
        <div key={i} className="mx-auto w-full" style={{ maxWidth: '640px' }}>
          {/* Slide number badge */}
          <div className="mb-1.5 text-[10px] font-medium tabular-nums" style={{ color: 'hsl(var(--text-tertiary))' }}>
            Slide {i + 1} of {slides.length}
          </div>
          {/* Slide frame — 16:9 aspect ratio feel */}
          <div
            className="relative rounded-sm"
            style={{
              backgroundColor: 'hsl(var(--card))',
              boxShadow: '0 2px 12px rgba(0,0,0,0.4), 0 0 0 1px hsl(var(--border))',
              padding: '32px 40px',
              minHeight: '160px',
            }}
          >
            {/* Accent bar at top */}
            <div
              className="absolute left-0 right-0 top-0 rounded-t-sm"
              style={{ height: '3px', backgroundColor: 'hsl(var(--primary))' }}
            />
            <div style={{ color: 'hsl(var(--foreground))', fontSize: '13px', lineHeight: '1.7', fontFamily: 'Calibri, Arial, sans-serif' }}>
              {slide.trim().split('\n').map((line, j) => {
                const trimmed = line.trim();
                if (!trimmed) return <div key={j} style={{ height: '8px' }} />;
                // First non-empty line of each slide = title
                const isFirst = slide.trim().split('\n').findIndex((l) => l.trim()) === j;
                if (isFirst) {
                  return (
                    <div key={j} style={{ fontSize: '18px', fontWeight: 600, color: 'hsl(var(--primary))', marginBottom: '12px' }}>
                      {trimmed}
                    </div>
                  );
                }
                return <div key={j} style={{ marginBottom: '4px' }}>{trimmed}</div>;
              })}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Line-numbered code viewer
// ---------------------------------------------------------------------------

function CodeViewer({ content }: { content: string }) {
  const lines = content.split('\n');
  const gutterWidth = String(lines.length).length;
  return (
    <div
      className="mx-auto overflow-hidden rounded-sm"
      style={{
        maxWidth: '720px',
        boxShadow: '0 2px 12px rgba(0,0,0,0.25), 0 0 0 1px rgba(0,0,0,0.08)',
      }}
    >
      {/* Title bar */}
      <div
        className="flex items-center gap-2 px-4 py-2"
        style={{ backgroundColor: 'hsl(var(--code-background))', borderBottom: '1px solid hsl(var(--border))' }}
      >
        <div className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: '#FF5F57' }} />
        <div className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: '#FEBC2E' }} />
        <div className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: '#28C840' }} />
        <span className="ml-2 text-[11px]" style={{ color: 'hsl(var(--text-tertiary))' }}>
          {/* filename would go here but parent already shows it */}
        </span>
      </div>
      {/* Code area */}
      <pre
        className="overflow-x-auto p-0 text-[12px] leading-[1.6]"
        style={{ backgroundColor: 'hsl(var(--code-background))', color: 'hsl(var(--foreground))', margin: 0, fontFamily: 'Consolas, "Cascadia Code", "Fira Code", monospace' }}
      >
        <code>
          {lines.map((line, i) => (
            <div key={i} className="flex" style={{ minHeight: '19px' }}>
              <span
                className="select-none shrink-0 text-right pr-4 pl-4"
                style={{ width: `${gutterWidth * 8 + 32}px`, color: 'hsl(var(--text-tertiary))', backgroundColor: 'hsl(var(--background))' }}
              >
                {i + 1}
              </span>
              <span className="flex-1 pr-4">{line || ' '}</span>
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ExtractedTextSection — collapsible "View extracted text" for document types
// ---------------------------------------------------------------------------

function ExtractedTextSection({ fileId }: { fileId: string }) {
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleToggle = useCallback(() => {
    if (!expanded && text === null && !loading) {
      // Fetch on first expand
      setLoading(true);
      setError(null);
      // FINISH.md P0-254. Without `baseUrl` this resolved to
      // `/api/v1/files/{id}/text`, and fileapi mounts ONLY the `/v1` spelling
      // (fileapi/service.go:302 uses a bare mux.HandleFunc, so `Server.route`'s
      // /api/v1 alias never applied). Every other fileapi consumer in this tree
      // already passes getFileApiBase(); this one call site did not, so "View
      // extracted text" 404'd and reported the 404 as the file's text.
      apiFetchRaw(`/files/${fileId}/text`, { baseUrl: getFileApiBase() })
        .then((r) => r.text())
        .then((t) => {
          setText(t);
          setLoading(false);
        })
        .catch((e: unknown) => {
          setError(e instanceof Error ? e.message : String(e));
          setLoading(false);
        });
    }
    setExpanded((prev) => !prev);
  }, [expanded, text, loading, fileId]);

  return (
    <div
      className="shrink-0 border-t"
      style={{ borderColor: 'hsl(var(--border))' }}
    >
      <button
        type="button"
        onClick={handleToggle}
        className="flex w-full items-center gap-2 px-4 py-2 text-left text-[11px] font-medium transition-colors"
        style={{ color: 'hsl(var(--muted-foreground))' }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'hsl(var(--surface-hover))';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = 'transparent';
        }}
        aria-expanded={expanded}
      >
        <svg
          className={`h-3 w-3 shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="9 18 15 12 9 6" />
        </svg>
        View extracted text
        {loading && (
          <div
            className="h-3 w-3 animate-spin rounded-full border border-t-transparent"
            style={{ borderColor: 'hsl(var(--primary))', borderTopColor: 'transparent' }}
          />
        )}
      </button>

      {expanded && (
        <div
          className="max-h-[300px] overflow-auto px-4 pb-3"
          style={{ backgroundColor: 'hsl(var(--background))' }}
        >
          {error && (
            <p className="text-xs" style={{ color: 'hsl(var(--destructive))' }}>
              Failed to extract text: {error}
            </p>
          )}
          {text !== null && (
            <pre
              className="whitespace-pre-wrap text-xs leading-relaxed"
              style={{
                color: 'hsl(var(--foreground))',
                fontFamily: 'Consolas, "Cascadia Code", "Fira Code", monospace',
              }}
            >
              {text || '(No text content extracted)'}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const ContentPanelFile = React.memo(function ContentPanelFile({
  data,
}: ContentPanelFileProps) {
  const { t } = useTranslation('chat');
  const fileSize = formatFileSize(data.sizeBytes);
  const preview = useFilePreview(data);

  // FINISH.md P3-72 (3). `data.url` is an ABSOLUTE backend URL (see
  // message-bubble.tsx, which builds it from getBackendUrl()), so this
  // <a download> was a cross-origin navigation in Electron, blocked by
  // will-navigate and logged in the main process where nobody sees it.
  // Clicking Download did nothing and said nothing.
  //
  // P0-167: the blob URL that replaced it wrote nothing in the packaged shell
  // either (see lib/download-file.ts). It now goes through the save bridge and
  // reports THREE outcomes, so there are three renderings and none is silence:
  // a written path, a cancellation, or an error. Cancelled is deliberately not
  // an alert — the user dismissed their own dialog and nothing broke.
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  // FINISH.md P0-3023 -- THE PREVIEW AND THE DOWNLOAD FETCHED THE SAME FILE.
  //
  // `PdfPreview` used to call `useAuthenticatedPdfBytes` itself, so this
  // component never saw the bytes and `downloadFromBackend` fetched the
  // identical url again when Download was pressed: two `/v1/files/<id>`
  // requests for one file, measured in the request log. The fetch lives
  // HERE now -- the one component that owns both the preview and the
  // button -- and the preview is handed what it already paid for.
  //
  // The hook is called unconditionally, as a hook must be; it fetches only
  // when there is a pdf url to fetch, which is what `pdfSrc` decides.
  const pdfSrc = preview.type === 'pdf' && data.url ? data.url : null;
  const pdfBytes = useAuthenticatedPdfBytes(pdfSrc);

  const handleDownload = useCallback(() => {
    if (!data.url) return;
    setDownloadError(null);
    setDownloadNotice(null);

    // The bytes this renderer already holds, when it holds them. Note the
    // served content-type travels WITH them: P0-363's rule is that the
    // measurement outranks `data.mimeType`, and re-deriving the type from
    // the caller's assertion here would quietly undo that row.
    const write =
      pdfBytes.data !== null
        ? saveServedBytes(pdfBytes.data, pdfBytes.contentType, data.filename, {
            fallbackType: data.mimeType,
          })
        : downloadFromBackend({
            path: data.url,
            filename: data.filename,
            mimeType: data.mimeType,
          });

    write
      .then((outcome) => setDownloadNotice(saveOutcomeNotice(outcome)))
      .catch((e: unknown) => {
        // The "or says why not" half. Silence was the defect.
        setDownloadError(saveFailureReason(e));
      });
  }, [data.url, data.filename, data.mimeType, pdfBytes.data, pdfBytes.contentType]);

  return (
    <div className="flex h-full flex-col">
      {/* Compact file bar */}
      <div
        className="flex shrink-0 items-center gap-3 border-b px-4 py-2.5"
        style={{ borderColor: 'hsl(var(--border))' }}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className="truncate text-[13px] font-medium"
              style={{ color: 'hsl(var(--foreground))' }}
              title={data.filename}
            >
              {data.filename}
            </span>
            <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] tabular-nums" style={{ color: 'hsl(var(--muted-foreground))', backgroundColor: 'hsl(var(--card))' }}>
              {fileSize}
            </span>
          </div>
          <div className="text-[10px]" style={{ color: 'hsl(var(--text-tertiary))' }}>
            {getFriendlyType(data.mimeType)}
          </div>
        </div>
        {data.url && (
          <button
            type="button"
            onClick={handleDownload}
            className="flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ backgroundColor: 'hsl(var(--surface-variant))', color: 'hsl(var(--foreground))' }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'hsl(178, 35%, 49%)';
              e.currentTarget.style.color = 'var(--c-bg-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'hsl(var(--surface-variant))';
              e.currentTarget.style.color = 'hsl(var(--foreground))';
            }}
          >
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" />
            </svg>
            Download
          </button>
        )}
        {downloadError && (
          <p role="alert" className="mt-1 text-[10px]" style={{ color: 'var(--c-danger)' }}>
            {downloadError}
          </p>
        )}
        {downloadNotice && (
          <p role="status" className="mt-1 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {downloadNotice}
          </p>
        )}
      </div>

      {/* Preview area — the document viewer */}
      <div
        className="flex-1 overflow-auto"
        style={{ backgroundColor: 'hsl(var(--background))' }}
      >
        {preview.type === 'loading' && (
          <div className="flex h-32 items-center justify-center">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" style={{ borderColor: 'hsl(var(--primary))', borderTopColor: 'transparent' }} />
          </div>
        )}

        {preview.type === 'image' && data.url && (
          <div className="flex min-h-full items-center justify-center p-6">
            {/* P0-241: `data.url` is an ABSOLUTE backend URL behind a bearer
                token, and an <img> tag cannot send one. */}
            <AuthenticatedImage
              src={data.url}
              alt={data.filename}
              className="max-w-full rounded shadow-lg"
              draggable={false}
              style={{ maxHeight: 'calc(100vh - 140px)' }}
            />
          </div>
        )}

        {/* P0-249 — A CONTROL THAT REMOVES A FEATURE SAYS SO.

            There was an <iframe src={data.url}> here. It could never have
            shown a PDF, for two independent reasons, both measured:

            1. `frame-src 'none'`. The shipped production policy, taken by
               calling buildCspPolicy(false, []) rather than reading it off
               the source, ends `... object-src 'none'; frame-src 'none';`.
               Real Chromium under that exact header:
                 "Framing 'blob:http://127.0.0.1:60010/9ede8567-...' violates
                  the following Content Security Policy directive:
                  frame-src 'none'. The request has been blocked."
               So the object-URL repair that fixed every <img> (P0-241,
               P3-403) does NOT reach an <iframe>.

            2. `data.url` is a bearer-token-protected backend URL, and an
               <iframe> can no more send an Authorization header than an
               <img> could. This was P0-241 again, in a tag nobody swept.

            WHY `frame-src blob:` WAS REJECTED RATHER THAN ADOPTED, which is
            what the row proposed. It does not deliver the feature:
              - headless Chromium with `frame-src blob:`: the frame is
                permitted (no violation is reported) and never fires `load`.
              - real Electron 40, one hidden BrowserWindow with THIS app's
                webPreferences: framing a blob: PDF WEDGES THE MAIN PROCESS —
                with `plugins: false` AND with `plugins: true`. An otherwise
                identical control run that skips only the PDF frame evaluates
                and exits 0. Electron does not enable the Chromium PDF viewer
                by default, so the frame becomes a download, and window.ts
                states that this app installs NO `will-download` handler
                (P0-160).
            Widening frame-src would therefore have spent
            shell-security-controls.test.ts's 'keeps the sinks shut'
            assertion and bought a hang.

            SO THE CONTROL STAYS AND THE COST IS STATED — here, and in
            docs/adr/0003-csp-risk-acceptances.md (anchor p0-249), which is
            where that cost now lives for a reader of a clone. The Electron
            audit had recorded `frame-src 'none'` as a PASS with no mention
            that it removes this panel. Both halves are true now, which is
            what the row asked for. Download works and is
            in the header above; the only route to an in-app preview that
            relaxes nothing is rendering the PDF to a <canvas> (pdf.js), and
            that is a dependency decision, not this row. */}
        {/* P0-271, owner decision 2026-09-21: ADOPT pdf.js. The refusal
            above is the history; this is the preview. The `<canvas>` route is
            the one P0-249 itself named as relaxing nothing -- no iframe, no
            `frame-src` change, no Electron `plugins` flag. See
            `pdf-preview.tsx` for the three things it does that the iframe
            could not, and for what it deliberately does not do.

            The refusal is KEPT for the case it was right about: with no
            `data.url` there is nothing to fetch and nothing to point the user
            at, and rendering an empty canvas area there would be the silent
            degradation this panel was built to avoid. */}
        {/* No `!data.url` arm, deliberately. `useFilePreview` sets
            `unsupported` when there is no url, ten lines before it can reach
            `pdf`, so a refusal keyed on `type === 'pdf' && !data.url` is a
            branch with no reachable input -- which is the class this
            repository has filed a dozen times, and it was written into the
            first cut of this very change. The no-url case is the
            `unsupported` panel above and always was. */}
        {preview.type === 'pdf' && data.url && (
          <PdfPreview bytes={pdfBytes} filename={data.filename} />
        )}

        {/* Code/text: VS Code-style dark editor */}
        {preview.type === 'text' && preview.content != null && (
          <div className="p-5">
            <CodeViewer content={preview.content} />
          </div>
        )}

        {/* Markdown: gorgeous rendered document */}
        {preview.type === 'markdown' && preview.content && (
          <div className="px-6 py-8">
            <div
              className="markdown-doc mx-auto"
              style={{
                backgroundColor: 'hsl(var(--card))',
                color: 'hsl(var(--foreground))',
                padding: '48px 56px',
                maxWidth: '760px',
                minHeight: '600px',
                boxShadow: '0 2px 16px rgba(0,0,0,0.3), 0 0 0 1px hsl(var(--border))',
                borderRadius: '2px',
                fontSize: '15px',
                lineHeight: '1.75',
                fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Noto Sans, Helvetica, Arial, sans-serif',
              }}
            >
              <MarkdownRenderer content={preview.content} />
            </div>
          </div>
        )}

        {/* DOCX: Word-style page */}
        {preview.type === 'docx' && preview.content && (
          <div className="px-6 py-8">
            <div
              className="word-page mx-auto"
              style={{
                backgroundColor: 'hsl(var(--card))',
                color: 'hsl(var(--foreground))',
                padding: '72px 72px 72px 72px',
                maxWidth: '720px',
                minHeight: '900px',
                boxShadow: '0 2px 16px rgba(0,0,0,0.3), 0 0 0 1px hsl(var(--border))',
                fontFamily: 'Cambria, Georgia, "Times New Roman", serif',
                fontSize: '13px',
                lineHeight: '1.8',
                position: 'relative',
              }}
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(preview.content) }}
            />
          </div>
        )}

        {/* XLSX: every sheet, drawn from the backend's extracted text.
            preview.content may legitimately be '' (an empty workbook), so this
            checks for null rather than truthiness -- otherwise an empty
            spreadsheet falls through every branch and the pane renders blank
            with no explanation, which is the failure mode this item refuses. */}
        {preview.type === 'xlsx' && preview.content != null && (
          <div className="px-3 py-4">
            <SpreadsheetGrid content={preview.content} />
          </div>
        )}

        {/* PPTX: PowerPoint slide deck */}
        {preview.type === 'slides' && preview.content && (
          <div className="px-4 py-5">
            <SlideCards content={preview.content} />
          </div>
        )}

        {preview.type === 'too-large' && (
          <div className="flex h-32 flex-col items-center justify-center gap-2 text-xs" style={{ color: 'hsl(var(--muted-foreground))' }}>
            <span>File too large to preview ({formatFileSize(data.sizeBytes)})</span>
            <span>Use the download button above to view locally.</span>
          </div>
        )}

        {preview.type === 'unsupported' && (
          <div className="flex h-32 items-center justify-center text-xs" style={{ color: 'hsl(var(--muted-foreground))' }}>
            Preview not available for this file type.
          </div>
        )}

        {preview.type === 'error' && (
          <div className="flex h-32 flex-col items-center justify-center gap-1 text-xs" style={{ color: 'hsl(var(--destructive))' }}>
            <span>Failed to load preview</span>
            {preview.error && <span className="font-mono text-[10px]" style={{ color: 'hsl(var(--muted-foreground))' }}>{preview.error}</span>}
          </div>
        )}
      </div>

      {/* Extracted text section for document types */}
      {isExtractableType(data.mimeType) && data.fileId && (
        <ExtractedTextSection fileId={data.fileId} />
      )}

      {/* ========== Document viewer styles ========== */}
      <style>{`
        /* --- Word Document Page --- */
        .word-page h1 {
          color: hsl(var(--primary));
          font-family: 'Calibri Light', Calibri, Arial, sans-serif;
          font-size: 22px;
          font-weight: 300;
          margin: 28px 0 10px;
          padding-bottom: 6px;
          border-bottom: 2px solid hsl(var(--border));
        }
        .word-page h1:first-child { margin-top: 0; }
        .word-page h2 {
          color: hsl(var(--primary));
          font-family: 'Calibri Light', Calibri, Arial, sans-serif;
          font-size: 17px;
          font-weight: 600;
          margin: 22px 0 6px;
        }
        .word-page h3 {
          color: hsl(var(--primary-hover));
          font-family: 'Calibri Light', Calibri, Arial, sans-serif;
          font-size: 14px;
          font-weight: 600;
          margin: 18px 0 4px;
        }
        .word-page p {
          margin: 8px 0;
          text-align: justify;
        }
        .word-page ul, .word-page ol {
          padding-left: 32px;
          margin: 8px 0;
        }
        .word-page li {
          margin: 5px 0;
          line-height: 1.7;
        }
        .word-page li::marker {
          color: hsl(var(--primary));
        }
        .word-page table {
          width: 100%;
          border-collapse: collapse;
          margin: 12px 0;
          font-family: Calibri, Arial, sans-serif;
          font-size: 12px;
        }
        .word-page th, .word-page td {
          border: 1px solid hsl(var(--border));
          padding: 6px 10px;
        }
        .word-page th {
          background-color: hsl(var(--surface-variant));
          color: hsl(var(--foreground));
          font-weight: 600;
        }
        .word-page a {
          color: hsl(var(--primary));
          text-decoration: underline;
        }
        .word-page strong, .word-page b { font-weight: 700; }
        .word-page em, .word-page i { font-style: italic; }

        /* --- Markdown Document --- */
        .markdown-doc h1 {
          font-size: 28px;
          font-weight: 700;
          color: hsl(var(--foreground));
          margin: 32px 0 16px;
          padding-bottom: 8px;
          border-bottom: 2px solid hsl(var(--border));
          letter-spacing: -0.02em;
        }
        .markdown-doc h1:first-child { margin-top: 0; }
        .markdown-doc h2 {
          font-size: 22px;
          font-weight: 600;
          color: hsl(var(--foreground));
          margin: 28px 0 12px;
          padding-bottom: 6px;
          border-bottom: 1px solid hsl(var(--border));
        }
        .markdown-doc h3 {
          font-size: 18px;
          font-weight: 600;
          color: hsl(var(--foreground));
          margin: 24px 0 8px;
        }
        .markdown-doc h4 {
          font-size: 15px;
          font-weight: 600;
          color: hsl(var(--foreground));
          margin: 20px 0 6px;
        }
        .markdown-doc p {
          margin: 12px 0;
          color: hsl(var(--text-secondary));
        }
        .markdown-doc a {
          color: hsl(var(--primary));
          text-decoration: none;
          font-weight: 500;
        }
        .markdown-doc a:hover {
          text-decoration: underline;
        }
        .markdown-doc strong, .markdown-doc b {
          font-weight: 700;
          color: hsl(var(--foreground));
        }
        .markdown-doc em, .markdown-doc i {
          font-style: italic;
        }
        .markdown-doc ul, .markdown-doc ol {
          padding-left: 28px;
          margin: 12px 0;
        }
        .markdown-doc li {
          margin: 6px 0;
          line-height: 1.7;
        }
        .markdown-doc li::marker {
          color: hsl(var(--primary));
        }
        .markdown-doc blockquote {
          border-left: 4px solid hsl(var(--primary));
          background-color: hsl(var(--background));
          padding: 12px 20px;
          margin: 16px 0;
          color: hsl(var(--muted-foreground));
          border-radius: 0 6px 6px 0;
        }
        .markdown-doc blockquote p {
          margin: 4px 0;
        }
        .markdown-doc pre {
          background-color: hsl(var(--code-background));
          color: hsl(var(--foreground));
          padding: 16px 20px;
          border-radius: 8px;
          overflow-x: auto;
          margin: 16px 0;
          font-family: 'Cascadia Code', 'Fira Code', Consolas, monospace;
          font-size: 13px;
          line-height: 1.6;
          border: 1px solid hsl(var(--border));
        }
        .markdown-doc code {
          font-family: 'Cascadia Code', 'Fira Code', Consolas, monospace;
          font-size: 0.9em;
        }
        .markdown-doc :not(pre) > code {
          background-color: hsl(var(--surface-variant));
          color: hsl(var(--primary));
          padding: 2px 6px;
          border-radius: 4px;
          font-size: 0.88em;
        }
        .markdown-doc hr {
          border: none;
          height: 2px;
          background: linear-gradient(to right, transparent, hsl(var(--border)), transparent);
          margin: 28px 0;
        }
        .markdown-doc table {
          width: 100%;
          border-collapse: collapse;
          margin: 16px 0;
          font-size: 14px;
        }
        .markdown-doc th {
          background-color: hsl(var(--surface-variant));
          font-weight: 600;
          color: hsl(var(--foreground));
          text-align: left;
          padding: 10px 14px;
          border: 1px solid hsl(var(--border));
        }
        .markdown-doc td {
          padding: 8px 14px;
          border: 1px solid hsl(var(--border));
          color: hsl(var(--text-secondary));
        }
        .markdown-doc tr:nth-child(even) td {
          background-color: hsl(var(--background));
        }
        .markdown-doc tr:hover td {
          background-color: hsl(var(--surface-hover));
        }
        .markdown-doc img {
          max-width: 100%;
          border-radius: 8px;
          margin: 16px auto;
          display: block;
          box-shadow: 0 2px 8px rgba(0,0,0,0.15);
        }
        .markdown-doc .task-list-item {
          list-style: none;
          margin-left: -24px;
        }
        .markdown-doc .task-list-item input[type="checkbox"] {
          margin-right: 8px;
          accent-color: hsl(var(--primary));
        }

        /* --- Excel Spreadsheet Grid --- */
        .excel-grid table {
          width: 100%;
          border-collapse: collapse;
          font-family: Calibri, Arial, sans-serif;
          font-size: 12px;
        }
        .excel-grid th,
        .excel-grid td {
          border: 1px solid hsl(var(--border));
          padding: 4px 8px;
          text-align: left;
          white-space: nowrap;
        }
        .excel-grid thead th {
          background-color: hsl(var(--surface-variant));
          font-weight: 600;
          color: hsl(var(--foreground));
          border-bottom: 2px solid hsl(var(--primary));
          text-align: center;
          font-size: 10px;
          letter-spacing: 0.04em;
        }
        .excel-grid th.excel-rownum,
        .excel-grid th.excel-corner {
          background-color: hsl(var(--surface-variant));
          color: hsl(var(--text-tertiary));
          font-weight: 500;
          font-size: 10px;
          text-align: right;
          font-variant-numeric: tabular-nums;
          min-width: 32px;
        }
        .excel-grid tr:hover td {
          background-color: hsl(var(--surface-hover));
        }
        .excel-grid td {
          color: hsl(var(--text-secondary));
        }
      `}</style>
    </div>
  );
});
