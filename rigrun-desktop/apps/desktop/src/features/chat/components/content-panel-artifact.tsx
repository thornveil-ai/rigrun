// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import {
  useArtifactStore,
  canExportProject,
  type ArtifactType,
  type ArtifactVersion,
} from '@/stores/artifactStore';
import { saveOutcomeNotice, saveFailureReason, SAVE_CANCELLED_NOTICE } from '@/lib/save-outcome';
import type { ArtifactContentData } from '@/stores/contentPanelStore';
import { MarkdownRenderer, HighlightedCode } from '@rigrun/markdown-renderer';
import { useTranslation } from '@/lib/use-translation';
import {
  previewCspReporterScript,
  usePreviewBlockedResources,
  type BlockedResource,
} from './preview-blocked-resources';

// ---------------------------------------------------------------------------
// ContentPanelArtifact
//
// Full artifact renderer for the right-side content panel. Features
// Preview/Code toggle, live React rendering, Mermaid diagram preview,
// markdown document preview, and polished toolbar.
//
// Artifact types:
//   - code:            Syntax-highlighted source (code-first, preview N/A)
//   - document:        Markdown preview (preview-first) / raw source
//   - mermaid:         Mermaid diagram render (preview-first) / source
//   - html:            Sandboxed iframe (preview-first) / source
//   - svg:             DOMPurify-sanitized SVG (preview-first) / source
//   - react-component: source, plus a stated refusal — see below
// ---------------------------------------------------------------------------

/** Types that offer a Preview toggle at all. */
const PREVIEW_DEFAULT_TYPES: Set<ArtifactType> = new Set([
  'document', 'mermaid', 'html', 'svg', 'react-component',
]);

/**
 * Types whose Preview exists but cannot render, so the panel opens on Code.
 *
 * FINISH.md P0-268. `react-component` is here because its preview was measured
 * to be DEAD under the shipped CSP — two independent kills, either of which is
 * sufficient — and it failed the way P0-268 is about: the `<iframe>` fired
 * `load`, the pane stayed a blank white rectangle, and nothing in the renderer
 * could tell. See `ReactPreviewUnavailable` below for the measurement.
 *
 * The toggle is KEPT rather than removed, because a preview that silently
 * stops being offered is the same defect one size down: the user who asks for
 * it is the user owed the reason.
 */
const PREVIEW_UNAVAILABLE_TYPES: Set<ArtifactType> = new Set(['react-component']);

/** A stable empty list, so a missing artifact does not allocate a new array
 *  on every render and cost the React Compiler its memoization. */
const NO_VERSIONS: ArtifactVersion[] = [];

type ViewMode = 'preview' | 'code';

/** Human-readable type label for header ("Title · Type" format). */
const TYPE_LABELS: Record<ArtifactType, string> = {
  code: 'Code',
  document: 'Document',
  mermaid: 'Mermaid',
  html: 'HTML',
  svg: 'SVG',
  'react-component': 'JSX',
};

interface ContentPanelArtifactProps {
  data: ArtifactContentData;
}

export const ContentPanelArtifact = React.memo(function ContentPanelArtifact({
  data,
}: ContentPanelArtifactProps) {
  const { t } = useTranslation('chat');
  const artifact = useArtifactStore((s) => s.artifacts.get(data.artifactId));
  const streamingArtifactId = useArtifactStore((s) => s.streamingArtifactId);
  const streamingContent = useArtifactStore((s) => s.streamingContent);
  const exportArtifact = useArtifactStore((s) => s.exportArtifact);
  const exportProject = useArtifactStore((s) => s.exportProject);

  // How many files in this conversation carry a real path? Two or more means
  // the model produced a project, not a snippet, so offer a tree export.
  const projectFileCount = useArtifactStore((s) => {
    const convId = s.artifacts.get(data.artifactId)?.conversationId;
    if (!convId) return 0;
    let n = 0;
    for (const a of s.artifacts.values()) {
      if (a.conversationId === convId && a.path && a.versions.length > 0) n++;
    }
    return n;
  });

  const isStreaming = streamingArtifactId === data.artifactId;
  const type = artifact?.type ?? 'code';

  // View mode: Preview or Code
  const [viewMode, setViewMode] = useState<ViewMode>(
    PREVIEW_DEFAULT_TYPES.has(type) && !PREVIEW_UNAVAILABLE_TYPES.has(type)
      ? 'preview'
      : 'code'
  );

  // Refresh key — increment to force re-render of preview
  const [refreshKey, setRefreshKey] = useState(0);

  // Copy feedback state
  const [copied, setCopied] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    return () => { if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current); };
  }, []);

  // WHICH VERSION IS ON SCREEN.
  //
  // The panel used to render `versions[versions.length - 1]` and nothing else,
  // so every earlier version was stored and unreachable -- the store has kept
  // content, title and createdAt for each of them all along, and the only
  // acknowledgement they existed was a `v{n}` badge.
  //
  // null means "the latest", which keeps the default behaviour exactly as it
  // was and means a new version arriving while the panel is open is shown
  // rather than pinning the reader to the one they happened to open on.
  // WHICH artifact the index belongs to is stored alongside it, and the index
  // is read back only when they match. Looking at v1 of one artifact and
  // clicking to another lands on THAT one's latest rather than on its first.
  //
  // An effect calling setState on an id change reaches the same place one
  // render late, having painted the wrong version in between;
  // react-hooks/set-state-in-effect is the rule for exactly that, and the lint
  // gate refused it. Answering during render has no in-between.
  const [viewingArtifactId, setViewingArtifactId] = useState<string | null>(null);
  const [viewingIndexRaw, setViewingIndexRaw] = useState<number | null>(null);
  const viewingIndex =
    viewingArtifactId === (artifact?.id ?? null) ? viewingIndexRaw : null;
  const showVersion = (index: number) => {
    if (!artifact) return;
    setViewingArtifactId(artifact.id);
    setViewingIndexRaw(index);
  };

  const versions = artifact?.versions ?? NO_VERSIONS;
  const shownIndex =
    versions.length === 0
      ? -1
      : viewingIndex === null
        ? versions.length - 1
        : Math.min(Math.max(viewingIndex, 0), versions.length - 1);
  const shownVersion = shownIndex >= 0 ? versions[shownIndex] : null;

  // Determine content: streaming content for in-progress, the selected version
  // (latest by default) for completed.
  const content = isStreaming
    ? streamingContent
    : (shownVersion?.content ?? '');

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback for non-secure contexts
    }
  }, [content]);

  // P0-167: `exportArtifact` used to return void and the panel said nothing
  // after a click — including in the packaged build, where it wrote no file at
  // all. It now resolves to written/cancelled or rejects with a reason, and
  // every one of those reaches the toolbar.
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [exportErr, setExportErr] = useState<string | null>(null);

  const handleExport = useCallback((format?: 'source' | 'svg' | 'png') => {
    setExportMsg(null);
    setExportErr(null);
    exportArtifact(data.artifactId, format)
      .then((outcome) => setExportMsg(saveOutcomeNotice(outcome)))
      .catch((err: unknown) => setExportErr(saveFailureReason(err)));
  }, [exportArtifact, data.artifactId]);

  const handleRefresh = useCallback(() => {
    setRefreshKey((k) => k + 1);
  }, []);

  const [projectSaveMsg, setProjectSaveMsg] = useState<string | null>(null);

  // P0-168: four outcomes, four sentences. The old code collapsed "cancelled"
  // and "nothing had a path" into `setProjectSaveMsg(null)` — a click that
  // cleared the line and said nothing, which is the same non-answer the dead
  // bridge gave.
  const handleSaveProject = useCallback(async () => {
    const convId = useArtifactStore.getState().artifacts.get(data.artifactId)?.conversationId;
    if (!convId) return;
    setProjectSaveMsg('Saving...');
    try {
      const res = await exportProject(convId);
      if (res.status === 'cancelled') {
        setProjectSaveMsg(SAVE_CANCELLED_NOTICE);
        setTimeout(() => setProjectSaveMsg(null), 6000);
        return;
      }
      if (res.status === 'unsupported') {
        setProjectSaveMsg('This build cannot write folders.');
        setTimeout(() => setProjectSaveMsg(null), 6000);
        return;
      }
      if (res.status === 'nothing-to-write') {
        setProjectSaveMsg('No file in this conversation has a path to write to.');
        setTimeout(() => setProjectSaveMsg(null), 6000);
        return;
      }
      const parts = [`Saved ${res.written.length} file${res.written.length === 1 ? '' : 's'} to ${res.root}`];
      // Surface refusals: a partial write that reads as complete is the worst
      // outcome, because the user only finds out when the build fails.
      if (res.rejected.length > 0) parts.push(`${res.rejected.length} refused`);
      if (res.skippedNoPath > 0) parts.push(`${res.skippedNoPath} snippet(s) skipped`);
      setProjectSaveMsg(parts.join(' · '));
      setTimeout(() => setProjectSaveMsg(null), 6000);
    } catch (err) {
      setProjectSaveMsg(saveFailureReason(err));
      setTimeout(() => setProjectSaveMsg(null), 6000);
    }
  }, [exportProject, data.artifactId]);

  // Desktop-only capability; in the browser build the bridge is absent and the
  // button must not appear at all rather than appear and do nothing.
  //
  // P0-168: this read `globalThis.electron.file.saveProject`. The preload's
  // only `exposeInMainWorld` key is `rigrun`, so the expression was `undefined`
  // in EVERY build and this button has never rendered anywhere — the reasoning
  // in the comment above was right and the key was wrong, which made a working
  // main-process handler unreachable for the life of the feature. The capability
  // check now lives in the store next to the call it guards, so the button and
  // the bridge cannot disagree about which key they mean.
  const canSaveProject = projectFileCount > 1 && canExportProject();

  if (!artifact) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <p className="text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          Artifact not found
        </p>
      </div>
    );
  }

  // Determine language label for code artifacts
  const langLabel = artifact.language
    ? artifact.language.charAt(0).toUpperCase() + artifact.language.slice(1)
    : TYPE_LABELS[type];

  // Has preview capability?
  const hasPreview = PREVIEW_DEFAULT_TYPES.has(type);

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div
        className="flex items-center justify-between border-b px-3 py-2"
        style={{ borderColor: 'var(--c-border)' }}
      >
        <div className="flex items-center gap-2 overflow-hidden">
          {/* Preview/Code toggle (only for previewable types) */}
          {hasPreview && (
            <div
              className="flex shrink-0 rounded-md"
              style={{ backgroundColor: 'var(--c-bg-hover)', padding: 2 }}
            >
              <ToggleBtn
                active={viewMode === 'preview'}
                label="Preview"
                onClick={() => setViewMode('preview')}
              >
                {/* Eye icon */}
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </ToggleBtn>
              <ToggleBtn
                active={viewMode === 'code'}
                label="Code"
                onClick={() => setViewMode('code')}
              >
                {/* Code icon */}
                <polyline points="16 18 22 12 16 6" />
                <polyline points="8 6 2 12 8 18" />
              </ToggleBtn>
            </div>
          )}
          {/* Type only.
              The artifact's title is rendered by the enclosing ContentPanel
              header, directly above this toolbar. Printing it here too showed
              it twice, stacked, which is what it looked like — bad. The panel
              chrome owns the title (it is the row with the close button); this
              toolbar owns the type and the controls. */}
          {/* FINISH.md [[P3-87]]. ATTRIBUTION.

              Asked directly: is it obvious this came from a model? It was
              not. The panel sits inside the app's own chrome, under the
              model's chosen title, with no attribution, no output marker and
              no model name -- so the only thing separating model-authored
              content from the product's own surfaces was the reader
              remembering how it got there.

              First element in the toolbar, before the type and the path,
              because attribution that comes after the content has already
              been read is a footnote. */}
          <span
            className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
            style={{
              backgroundColor: 'var(--c-bg-hover)',
              color: 'var(--c-text-secondary)',
            }}
            data-testid="artifact-authorship"
          >
            {t('artifact.authoredByModel')}
          </span>
          <span
            className="shrink-0 text-[10px] font-medium"
            style={{ color: 'var(--c-text-tertiary)' }}
          >
            {langLabel}
          </span>
          {/* The file's real path, when the model declared one. This is what
              distinguishes "a code block" from "a file in a project". */}
          {artifact.path && (
            <span
              className="truncate font-mono text-[10px]"
              style={{ color: 'var(--c-text-tertiary)' }}
              title={artifact.path}
            >
              {artifact.path}
            </span>
          )}
          {/* Version navigator.

              This was a badge reading `v{currentVersion}` and nothing else --
              it told you earlier versions existed and gave you no way to see
              one. The store had them the whole time. */}
          {versions.length > 1 && !isStreaming && (
            <span className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                className="rounded px-1 text-[11px] leading-none disabled:opacity-40"
                style={{ color: 'var(--c-text-secondary)' }}
                disabled={shownIndex <= 0}
                aria-label={t('artifact.previousVersion')}
                onClick={() => showVersion(Math.max(0, shownIndex - 1))}
              >
                ‹
              </button>
              <span
                className="rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
                style={{
                  backgroundColor: 'var(--c-bg-hover)',
                  color: 'var(--c-text-secondary)',
                }}
                data-testid="artifact-version-indicator"
              >
                v{shownVersion?.version ?? artifact.currentVersion}
                {shownIndex < versions.length - 1 && (
                  /* Say so when this is NOT the current one, or a reader who
                     navigated back has no way to tell they are looking at
                     history. */
                  <span style={{ opacity: 0.8 }}>
                    {' '}
                    {t('artifact.ofTotal', { count: versions.length })}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="rounded px-1 text-[11px] leading-none disabled:opacity-40"
                style={{ color: 'var(--c-text-secondary)' }}
                disabled={shownIndex >= versions.length - 1}
                aria-label={t('artifact.nextVersion')}
                onClick={() => showVersion(Math.min(versions.length - 1, shownIndex + 1))}
              >
                ›
              </button>
            </span>
          )}
          {/* Streaming indicator */}
          {isStreaming && (
            <span
              className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: 'rgba(77, 172, 176, 0.12)',
                color: 'var(--c-accent)',
              }}
            >
              Streaming...
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {/* Copy — prominent teal button */}
          <button
            type="button"
            className="btn-press flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
            style={{
              backgroundColor: copied
                ? 'rgba(77, 172, 176, 0.2)'
                : 'rgba(77, 172, 176, 0.12)',
              color: 'var(--c-accent)',
            }}
            onClick={handleCopy}
            title={copied ? 'Copied!' : 'Copy to clipboard'}
            aria-label={copied ? 'Copied!' : 'Copy to clipboard'}
          >
            {copied ? (
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
              </svg>
            )}
            {copied ? 'Copied' : 'Copy'}
          </button>
          {/* Refresh — for preview types */}
          {hasPreview && viewMode === 'preview' && (
            <ToolBtn label="Refresh preview" onClick={handleRefresh}>
              <polyline points="23 4 23 10 17 10" />
              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
            </ToolBtn>
          )}
          {/* Save whole project to a folder — only when this conversation
              actually produced multiple files with paths. */}
          {canSaveProject && (
            <button
              type="button"
              className="btn-press flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
              style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-secondary)' }}
              onClick={handleSaveProject}
              title={`Save all ${projectFileCount} project files to a folder`}
              aria-label={`Save all ${projectFileCount} project files to a folder`}
            >
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
              </svg>
              {projectSaveMsg ?? `Save project (${projectFileCount})`}
            </button>
          )}
          {/* Download — SVG/PNG for mermaid in preview mode, source otherwise */}
          {type === 'mermaid' && viewMode === 'preview' ? (
            <>
              <ToolBtn label="Download SVG" onClick={() => handleExport('svg')}>
                <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </ToolBtn>
              <ToolBtn label="Download PNG" onClick={() => handleExport('png')}>
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </ToolBtn>
            </>
          ) : (
            <ToolBtn label="Download" onClick={() => handleExport()}>
              <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </ToolBtn>
          )}
        </div>
      </div>

      {/* What the last single-file export did. P0-167: never nothing. */}
      {(exportErr || exportMsg) && (
        <div className="border-b px-3 py-1 text-[10px]" style={{ borderColor: 'var(--c-border)' }}>
          {exportErr && (
            <span role="alert" style={{ color: 'var(--c-danger)' }}>
              {exportErr}
            </span>
          )}
          {exportMsg && (
            <span role="status" style={{ color: 'var(--c-text-secondary)' }}>
              {exportMsg}
            </span>
          )}
        </div>
      )}

      {/* Content area */}
      <div className="flex-1 overflow-auto">
        {viewMode === 'code' || !hasPreview ? (
          <CodeRenderer
            content={content}
            language={artifact.language ?? (type === 'mermaid' ? 'mermaid' : 'typescript')}
            isStreaming={isStreaming}
          />
        ) : (
          <PreviewRenderer
            key={refreshKey}
            type={type}
            content={content}
            isStreaming={isStreaming}
          />
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// PreviewRenderer — renders live preview based on artifact type
// ---------------------------------------------------------------------------

interface PreviewRendererProps {
  type: ArtifactType;
  content: string;
  isStreaming: boolean;
}

const PreviewRenderer = React.memo(function PreviewRenderer({
  type,
  content,
  isStreaming,
}: PreviewRendererProps) {
  switch (type) {
    case 'react-component':
      // No streaming branch any more: there is nothing to build up to. The
      // preview cannot run at all under the shipped CSP (P0-268), so a spinner
      // saying "Building component..." would be the same lie the blank frame
      // told, with a nicer animation.
      return <ReactPreviewUnavailable />;
    case 'mermaid':
      return <MermaidPreview content={content} isStreaming={isStreaming} />;
    case 'document':
      return <DocumentPreview content={content} isStreaming={isStreaming} />;
    case 'html':
      return <HtmlRenderer content={content} />;
    case 'svg':
      return <SvgRenderer content={content} />;
    default:
      return <CodeRenderer content={content} language="text" isStreaming={isStreaming} />;
  }
});

// ---------------------------------------------------------------------------
// ReactPreviewUnavailable — a stated refusal, because the preview was measured
// ---------------------------------------------------------------------------
//
// FINISH.md P0-268, and this is the silent failure that row went looking for.
//
// WHAT WAS HERE. `ReactPreview` built an `<iframe srcDoc sandbox="allow-scripts">`
// whose head loaded React, ReactDOM and @babel/standalone from unpkg.com, then
// ran `Babel.transform(...)` and `new Function(...)` on the artifact source.
//
// WHAT WAS MEASURED, in real headless Chromium, against the byte-exact policy
// from `buildCspPolicy(false, [])` rather than a retyped one. TWO independent
// kills, either of which is on its own sufficient:
//
//   1. "Loading the script 'https://unpkg.com/react@18/umd/react.production.min.js'
//       violates the following Content Security Policy directive:
//       "script-src 'self' app: 'unsafe-inline'"."   — and the same for
//      react-dom and @babel/standalone. The frame's first top-level statement
//      was `var useState = React.useState;`, which sits OUTSIDE the file's own
//      try/catch, so it threw `Uncaught ReferenceError: React is not defined`
//      and `#root` was left EMPTY. Read back from the frame: `rootHtml: ""`.
//
//   2. Even with React present, production `script-src` carries no
//      `'unsafe-eval'`, so the `new Function(...)` this preview depends on
//      fails too: "Evaluating a string as JavaScript violates the following
//      Content Security Policy directive". Measured separately, in a frame
//      with no external scripts at all.
//
// srcdoc frames INHERIT the parent's CSP — that was measured here as well, and
// it is why the sandbox does not save this. The frame nonetheless fired `load`
// with `firedError: false`, which is P0-268's whole subject: a blocked
// resource that reports success. The user saw a blank white rectangle.
//
// WHY THIS IS A REFUSAL AND NOT A FIX. Making it work needs all three of:
// bundling React/ReactDOM/@babel/standalone locally (~3 MB, mostly Babel),
// dropping the frame to `allow-scripts allow-same-origin` so that `'self'`
// resolves to something (a sandboxed frame has an OPAQUE origin, so `'self'`
// matches nothing — self-hosting alone does not help), and adding
// `'unsafe-eval'` to the application's script-src. The last of those is a
// security-posture change to the whole shell, and P0-249 settled that such a
// change does not ride along on another row. So the panel says what it cannot
// do and leaves the source, which is the half that works — and the control it
// points at, the Code toggle, is in this panel's own toolbar.
//
// The server still offers `react-component` to the model
// (`go-server/internal/server/server.go:2736`) and `lib/demo-data.ts` ships two
// of them, so this pane is reached on a first run. That is a separate row.

function ReactPreviewUnavailable() {
  const { t } = useTranslation('chat');
  return (
    <div
      data-testid="react-preview-unavailable"
      className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center"
      style={{ color: 'var(--c-text-secondary)' }}
    >
      <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
        {t('artifactPreview.react.notRun')}
      </span>
      <span className="max-w-md text-xs leading-relaxed">
        {t('artifactPreview.react.why')}
      </span>
      <span className="text-xs">{t('artifactPreview.react.useCode')}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MermaidPreview — renders mermaid diagrams using the mermaid library
// ---------------------------------------------------------------------------

const RENDER_DEBOUNCE_MS = 400;

const MERMAID_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, html: true },
  ADD_TAGS: ['foreignObject'],
  ADD_ATTR: ['requiredFeatures', 'xmlns'],
};

let mermaidPromise: Promise<typeof import('mermaid')> | null = null;

/**
 * Which design token supplies each mermaid theme variable.
 *
 * FINISH.md P0-305. These five used to be written as literal `var(--c-accent)`
 * strings handed straight to `mermaid.initialize()`. **Mermaid does not read
 * CSS.** It parses each value with `khroma` and computes derived shades from
 * it, so a `var()` reference is not a colour it can use — and the parse failure
 * is a THROW, not a fallback:
 *
 *     Unsupported color format: "var(--c-accent)"
 *       at Object.parse (khroma)  ->  Theme.updateColors  ->  Theme.calculate
 *       ->  Object.getThemeVariables  ->  Object.initialize
 *
 * Measured in real headless Chromium against the byte-exact production policy
 * from `buildCspPolicy(false, [])`, driving the real `ContentPanelArtifact`:
 * the mermaid pane rendered **"Diagram error: Unsupported color format:
 * \"var(--c-accent)\""** above the raw source, for a diagram as ordinary as
 * `graph TD; A[Start] --> B[Finish];`. Unconditional, on every platform, with
 * or without a CSP — the CSP was measured clean here (zero violations), so
 * this was never the security posture and would not have been fixed by
 * relaxing it. The same config with real hex values initialises and renders
 * 7,653 bytes of SVG carrying `class="node"`.
 *
 * The tokens are therefore read out of the CSSOM, which is where they live —
 * and that also makes the diagram follow the user's theme instead of being
 * pinned dark. **A token that does not resolve is OMITTED, not guessed**:
 * mermaid's own theme default is a real colour, whereas a hex copied into this
 * file is a second source of truth for a value `globals.css` already owns.
 */
const MERMAID_THEME_TOKENS: Record<string, string> = {
  primaryColor: '--c-accent',
  primaryTextColor: '--c-text-primary',
  lineColor: '--c-accent',
  secondaryColor: '--c-bg-hover',
  tertiaryColor: '--c-bg-surface',
};

/**
 * The config `mermaid.initialize()` is called with.
 *
 * Exported for `p0-305-mermaid-preview-renders.test.tsx`, which hands the
 * result to the REAL `mermaid.initialize` — the only assertion that fails when
 * this is reverted, because the defect was inside mermaid's own parser.
 */
export function mermaidThemeConfig(): Record<string, unknown> {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const isDark = root?.getAttribute('data-theme') !== 'light';
  const computed =
    root && typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;

  const themeVariables: Record<string, string | boolean> = { darkMode: isDark };
  for (const [variable, token] of Object.entries(MERMAID_THEME_TOKENS)) {
    const value = computed?.getPropertyValue(token).trim();
    if (value) themeVariables[variable] = value;
  }

  return {
    startOnLoad: false,
    theme: isDark ? 'dark' : 'neutral',
    fontFamily: 'Inter, system-ui, sans-serif',
    securityLevel: 'strict',
    themeVariables,
  };
}

/**
 * Load mermaid once, initialised with the theme above.
 *
 * Exported for `p0-305-mermaid-load-retries.test.tsx`. That is a DELIBERATE
 * test-reachable export, not an accident: the behaviour worth pinning here —
 * that a failed load is not cached — is invisible from the component, because
 * a cached rejection and a fresh failure look identical on screen.
 */
export function getMermaid() {
  if (!mermaidPromise) {
    const pending = import('mermaid').then((mod) => {
      mod.default.initialize(mermaidThemeConfig());
      return mod;
    });
    // A REJECTED promise must never stay in this cache. `initialize()` throws
    // for an unparseable theme value, and the old code left that rejection in
    // `mermaidPromise` for the life of the renderer — so once the first
    // mermaid artifact failed, every later one failed identically and the
    // Refresh button in this panel's own toolbar could not clear it.
    pending.catch(() => {
      if (mermaidPromise === pending) mermaidPromise = null;
    });
    mermaidPromise = pending;
  }
  return mermaidPromise;
}

let mermaidRenderCounter = 0;

function MermaidPreview({ content, isStreaming }: { content: string; isStreaming: boolean }) {
  const [svgHtml, setSvgHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled) return;
      try {
        setIsLoading(true);
        setError(null);
        const mod = await getMermaid();
        if (cancelled) return;
        const mermaid = mod.default;
        const id = `mermaid-panel-${++mermaidRenderCounter}`;
        const { svg } = await mermaid.render(id, content.trim());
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
        document.querySelectorAll('[id^="dmermaid-panel-"]').forEach((el) => el.remove());
      }
    }, isStreaming ? RENDER_DEBOUNCE_MS * 2 : RENDER_DEBOUNCE_MS);

    return () => { cancelled = true; clearTimeout(timer); };
  }, [content, isStreaming]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <svg className="h-5 w-5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="var(--c-accent)" strokeWidth="2" aria-hidden="true">
          <circle cx="12" cy="12" r="10" strokeDasharray="31.4" strokeDashoffset="10" />
        </svg>
        <span className="ml-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          Rendering diagram...
        </span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4">
        <div className="mb-2 flex items-center gap-2 text-xs" style={{ color: '#FCA5A5' }}>
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
          Diagram error: {error}
        </div>
        <pre className="overflow-auto rounded-lg p-3 text-xs" style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-secondary)' }}>
          <code>{content}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      className="flex items-center justify-center overflow-auto p-6"
      style={{ backgroundColor: 'var(--c-bg-primary)', minHeight: 200 }}
      dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(svgHtml ?? '', MERMAID_SANITIZE_CONFIG) }}
    />
  );
}

// ---------------------------------------------------------------------------
// DocumentPreview — renders document content as styled markdown
// ---------------------------------------------------------------------------

function DocumentPreview({ content, isStreaming }: { content: string; isStreaming: boolean }) {
  return (
    <div className="p-6" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
      <div className="text-sm leading-relaxed" style={{ color: 'var(--c-text-primary)' }}>
        <MarkdownRenderer
          content={content}
          isStreaming={isStreaming}
          renderBudgetMs={32}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Type-specific renderers (Code view + existing HTML/SVG)
// ---------------------------------------------------------------------------

function CodeRenderer({
  content,
  language,
  isStreaming,
}: {
  content: string;
  language: string;
  isStreaming: boolean;
}) {
  return (
    <div className="relative h-full">
      <HighlightedCode
        code={content}
        language={language}
        showLineNumbers
        isStreaming={isStreaming}
        className="h-full overflow-auto p-4 text-xs leading-relaxed"
        trailing={isStreaming ? <StreamingCursor /> : undefined}
      />
    </div>
  );
}

function HtmlRenderer({ content }: { content: string }) {
  const { t } = useTranslation('chat');
  // P0-268 — the preview reports what the CSP refused it. See
  // `preview-blocked-resources.ts` for what this can and cannot observe.
  const { token, blocked, frameRef } = usePreviewBlockedResources(content);
  // FINISH.md P3-1044. THE PANE PAINTED A 637 px WHITE VOID FOR SECONDS AND
  // NOTHING SAID WHY.
  //
  // The iframe had no `onLoad`, no skeleton and no text, so the intermediate
  // state was indistinguishable from a dead feature -- and this component
  // already documents (P0-268, above) that a dead preview here looks exactly
  // like a blank white rectangle. A user cannot tell "rendering" from "broken"
  // when both are the same pixels.
  //
  // THE OVERLAY CANNOT STRAND, and that is P0-268's own measurement rather
  // than an assumption: a `srcdoc` frame fires `load` even when the CSP has
  // gutted its contents. So the one failure mode a spinner usually has here
  // cannot happen -- whatever the frame ends up showing, `load` arrives and
  // the overlay comes down, leaving PreviewBlockedNote to say what was
  // refused.
  //
  // Keyed on `srcDoc` rather than on mount: re-rendering an artifact with new
  // content starts a new load, and an overlay that only ever came down once
  // would report the second render as instant.
  const [renderedDoc, setRenderedDoc] = useState<string | null>(null);
  const srcDoc = useMemo(() => {
    return `<!DOCTYPE html>
<html>
<head>${previewCspReporterScript(token)}
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif}</style>
</head>
<body>${content}</body>
</html>`;
  }, [content, token]);

  return (
    <div className="relative h-full w-full">
      <iframe
        ref={frameRef}
        srcDoc={srcDoc}
        sandbox="allow-scripts"
        title="Artifact HTML Preview"
        className="h-full w-full border-0"
        style={{ backgroundColor: '#fff' }}
        onLoad={() => setRenderedDoc(srcDoc)}
      />
      {renderedDoc !== srcDoc && (
        <div
          data-testid="artifact-preview-rendering"
          className="absolute inset-0 flex items-center justify-center text-sm"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            color: 'var(--c-text-secondary)',
          }}
        >
          {t('preview.rendering')}
        </div>
      )}
      <PreviewBlockedNote blocked={blocked} />
    </div>
  );
}

/**
 * What the security policy refused inside a generated preview.
 *
 * FINISH.md P0-268. A `srcdoc` frame inherits this app's CSP and still fires
 * `load` when its contents were gutted, so without this the pane is simply
 * wrong and says nothing. Renders only when there is something to say.
 */
function PreviewBlockedNote({ blocked }: { blocked: BlockedResource[] }) {
  const { t } = useTranslation('chat');
  if (blocked.length === 0) return null;
  return (
    <div
      data-testid="preview-blocked-note"
      className="absolute inset-x-0 bottom-0 px-3 py-2 text-xs"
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
  );
}

function SvgRenderer({ content }: { content: string }) {
  const sanitized = useMemo(() => {
    return DOMPurify.sanitize(content, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ['use'],
    });
  }, [content]);

  return (
    <div
      className="flex items-center justify-center p-4"
      style={{ backgroundColor: 'var(--c-bg-surface)' }}
      dangerouslySetInnerHTML={{ __html: sanitized }}
    />
  );
}

// ---------------------------------------------------------------------------
// Streaming cursor indicator
// ---------------------------------------------------------------------------

function StreamingCursor() {
  return (
    <>
      <style>{cursorCSS}</style>
      <span
        className="artifact-cursor ml-0.5 inline-block h-[1.1em] w-[2px] align-text-bottom"
        style={{ backgroundColor: 'var(--c-accent)' }}
        aria-hidden="true"
      />
    </>
  );
}

const cursorCSS = `
@keyframes artifact-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0; }
}
.artifact-cursor {
  animation: artifact-blink 1s step-end infinite;
}
`;

// ---------------------------------------------------------------------------
// Toolbar buttons
// ---------------------------------------------------------------------------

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
}

/** Toggle button for Preview/Code view mode. */
function ToggleBtn({
  active,
  label,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className="flex h-6 w-6 items-center justify-center rounded transition-all"
      style={{
        backgroundColor: active ? 'var(--c-bg-surface)' : 'transparent',
        color: active ? 'var(--c-accent)' : 'var(--c-text-tertiary)',
        boxShadow: active ? '0 1px 2px rgba(0,0,0,0.15)' : 'none',
      }}
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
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
}
