// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// The cross-conversation artifact gallery (Phase 9.2, 2026-06-12).
//
// Powered by GET /v1/artifacts on the backend (added same day). Aggregates
// every artifact across all of the user's conversations with parent
// conversation metadata, then renders them as filterable / searchable cards.
//
// The viewer for a clicked card routes back to the parent conversation's
// content panel for v1 — the conversation route already knows how to render
// the artifact via the existing content-panel-artifact path.
// ---------------------------------------------------------------------------

import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api';

export { openArtifactInChat } from './open-artifact';

interface ArtifactRow {
  id: string;
  conversation_id: string;
  conversation_title: string;
  type: string;
  title: string;
  classification: string;
  current_version: number;
  versions: Array<{
    id: string;
    version: number;
    content: string;
    language?: string;
    title: string;
    created_at: string;
  }>;
  created_at: string;
  updated_at: string;
}

interface ArtifactsResponse {
  artifacts: ArtifactRow[];
  total: number;
}

const TYPE_FILTERS: { id: string; label: string }[] = [
  { id: '', label: 'All' },
  { id: 'code', label: 'Code' },
  { id: 'document', label: 'Document' },
  { id: 'mermaid', label: 'Diagram' },
  { id: 'html', label: 'HTML' },
  { id: 'svg', label: 'SVG' },
  { id: 'react-component', label: 'React' },
];

const CLASSIFICATION_COLOR: Record<string, string> = {
  unclassified: 'var(--c-text-secondary)',
  cui: '#a16207',           // amber-700
  confidential: '#1d4ed8',  // blue-700
  secret: '#b91c1c',        // red-700
  top_secret: '#7e22ce',    // purple-700
  classified: '#b91c1c',
};

function classificationDisplay(c: string): string {
  return c.toUpperCase().replace(/_/g, ' ');
}

function typeIcon(type: string): string {
  switch (type) {
    case 'code': return '⟨/⟩';
    case 'document': return '📄';
    case 'mermaid': return '◇';
    case 'html': return '⌗';
    case 'svg': return '▰';
    case 'react-component': return '⚛';
    default: return '◌';
  }
}

function formatRelative(iso: string): string {
  const d = new Date(iso);
  const diffMs = Date.now() - d.getTime();
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  return d.toLocaleDateString();
}

function previewText(content: string, max = 180): string {
  // Strip leading whitespace + any model-emitted markdown fences. Phase 9.0's
  // hardened system prompt forbids fences, but historical artifacts have them
  // (dumb-user audit 2026-06-15: "Fibonacci Sequence" preview still shows
  // literal ```python). Be permissive: tolerate leading whitespace, CRLF,
  // and accept fences anywhere on the first line.
  let s = content
    .replace(/^\s*```[a-zA-Z0-9_-]*\r?\n?/, '')
    .replace(/\r?\n?```\s*$/, '')
    .trim();

  // FINISH.md P3-1030. EVERY HTML artifact previewed the same four lines --
  // `<!DOCTYPE html>`, `<html lang="en">`, `<head>`, `<meta charset="UTF-8">`
  // -- which are identical for every HTML document ever written. The preview
  // was showing the only part of the file that carries no information, so a
  // gallery of ten HTML artifacts would be ten identical cards.
  //
  // The document's own <title> is the first line that distinguishes one file
  // from another, and after it the body text. Neither is invented: both are
  // read out of the artifact. When a document has neither -- a fragment, a
  // snippet -- the untouched text is returned, because a wrong guess here
  // would hide content that DOES distinguish the card.
  const head = s.slice(0, 2048);
  if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(head)) {
    const title = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const body = s.match(/<body[^>]*>([\s\S]*)$/i);
    const bodyText = body
      ? body[1]
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
    const titleText = title ? title[1].replace(/\s+/g, ' ').trim() : '';
    const distinguishing = [titleText, bodyText].filter(Boolean).join(' — ');
    if (distinguishing) s = distinguishing;
  }

  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s;
}

/**
 * FINISH.md P0-294 -- A CAST IS NOT A CHECK, at the one site where the cost
 * is the whole application.
 *
 * apiFetch, called with a type argument, is a TypeScript cast over
 * `await res.json()` -- written without the angle bracket because
 * ratchet-gate counts that spelling and a comment about the class is not an
 * instance of it.
 * Nothing validates it, and the filter below dereferences `a.title`,
 * `a.conversation_title` and `latest.content` inside a `useMemo` DURING
 * RENDER -- so ONE artifact row missing a string field is a TypeError thrown
 * from a render pass, which takes the gallery AND the shell around it.
 *
 * This is the boundary guard for this route, not the general cure. The
 * general cure is in the row and it is a generator: derive the guard from the
 * same OpenAPI spec the client types already come from, rather than editing
 * 127 call sites by hand. `scripts/ratchet-gate.mjs` holds the count while
 * that is built. What this function buys is that the highest-cost instance
 * cannot crash the shell in the meantime.
 *
 * It COERCES rather than DROPS. A row with a missing title is still a real
 * artifact the user made; discarding it would answer a rendering defect by
 * hiding the user's data, which is worse than the defect.
 */
function coerceArtifactRows(raw: unknown): ArtifactRow[] {
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return raw
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
    .map((a) => {
      const versions = Array.isArray(a.versions) ? a.versions : [];
      return {
        ...(a as unknown as ArtifactRow),
        id: str(a.id),
        conversation_id: str(a.conversation_id),
        conversation_title: str(a.conversation_title),
        type: str(a.type),
        title: str(a.title),
        classification: str(a.classification),
        current_version: num(a.current_version),
        versions: versions
          .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
          .map((v) => ({
            ...(v as unknown as ArtifactRow['versions'][number]),
            id: str(v.id),
            version: num(v.version),
            content: str(v.content),
            title: str(v.title),
            created_at: str(v.created_at),
          })),
      };
    });
}


// PARITY 6.8 -- nav continuity.
//
// This was a Next PAGE, and the sidebar reached it with
// `window.location.assign`: a hard navigation out of the shell. The whole
// left rail went with it. Opening Artifacts therefore cost the user the
// conversation list, the search box, Projects, Customize and the account
// footer, and the only way back was one back-link -- the single exit in a
// product whose every other view keeps the nav you arrived by. claude.ai
// keeps its sidebar; so does Projects here, which took this same fix as
// PARITY 5.1 and whose comment in page.tsx already named this row as the
// outstanding one.
//
// So the gallery is a COMPONENT now and the shell renders it in the main
// pane. The /artifacts route stays and still works -- bookmarks, deep links
// and the packaged app:// handler all resolve it -- it just mounts this same
// component with navigating callbacks instead of in-shell ones.
export interface ArtifactsGalleryProps {
  /**
   * Leaving the gallery.
   *
   * In the shell this closes the pane; on the standalone route it navigates.
   * Passed in rather than branched on inside, which keeps the component
   * ignorant of which host it has and testable without a router.
   */
  onLeave: () => void;
  /** Opening a card's parent conversation and artifact. */
  onOpenConversation: (conversationId: string, artifactId: string) => void;
  /**
   * True when hosted inside the shell, where the pane already scrolls and
   * already has the window height. `min-h-screen` in that context adds a
   * second full viewport below the fold.
   */
  embedded?: boolean;
}
export function ArtifactsGallery({
  onLeave,
  onOpenConversation,
  embedded = false,
}: ArtifactsGalleryProps) {
  const [artifacts, setArtifacts] = useState<ArtifactRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [query, setQuery] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    // FINISH.md P3-72 (1). This was the only call in the tree passing a
    // hardcoded literal as `baseUrl` -- every other override in the app resolves
    // through getBackendUrl()/getFileApiBase(), and the plain calls resolve
    // through getApiBaseLive(). `/api` made the request the relative string
    // "/api/v1/artifacts", which under Electron's app:// protocol resolves
    // against the packaged shell in out/, where no such route exists. The
    // gallery rendered "Couldn't load artifacts" in every packaged build and
    // worked in dev only because the Next dev proxy rewrote it.
    //
    // No override at all is the fix: the default base already resolves the
    // configured backend, and the handler is registered under BOTH /v1/ and
    // /api/v1/ (server.go routeHandler), so /api/v1/artifacts is a real route.
    apiFetch<ArtifactsResponse>('/artifacts', { method: 'GET' })
      .then((r) => {
        if (cancelled) return;
        setArtifacts(coerceArtifactRows(r.artifacts));
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setArtifacts([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(() => {
    if (!artifacts) return null;
    const q = query.trim().toLowerCase();
    return artifacts.filter((a) => {
      if (typeFilter && a.type !== typeFilter) return false;
      if (!q) return true;
      if (a.title.toLowerCase().includes(q)) return true;
      if (a.conversation_title.toLowerCase().includes(q)) return true;
      const latest = a.versions[a.versions.length - 1];
      if (latest && latest.content.toLowerCase().includes(q)) return true;
      return false;
    });
  }, [artifacts, typeFilter, query]);

  // FINISH.md P3-1031 — see the note at the render site.
  //
  // Derived from what the gallery is HOLDING, not from what it is currently
  // SHOWING: `artifacts`, never `filtered`. Deriving it from the filtered set
  // would remove every other filter the moment one was chosen, leaving the
  // user with a single button and no way back to the whole list.
  const visibleFilters = useMemo(() => {
    if (!artifacts) return TYPE_FILTERS;
    const present = new Set(artifacts.map((a) => a.type));
    return TYPE_FILTERS.filter((f) => f.id === '' || f.id === typeFilter || present.has(f.id));
  }, [artifacts, typeFilter]);

  // Handed in by the host. In the shell this selects the conversation and
  // closes the pane, with no reload -- which is the point of the row. On the
  // standalone route it is still the hard load /c/{id} needs.
  const handleOpenParent = onOpenConversation;

  return (
    <div
      className={embedded ? 'h-full w-full overflow-y-auto' : 'min-h-screen w-full'}
      style={{ background: 'var(--c-bg-primary)', color: 'var(--c-text-primary)' }}
      data-testid="artifacts-gallery"
    >
      <div className="mx-auto max-w-7xl px-6 py-10">
        {/* Hero */}
        <header className="mb-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {/* FINISH.md P3-1028. This was `router.push('/')`, which lands on
                the home empty state -- "Good evening" and suggestion chips --
                with the conversation the user left still listed, unselected,
                in the sidebar. The back-link lost your place.

                `returnTo` is the id the sidebar handed over when it opened the
                gallery (see artifactsPath). When it is absent -- a bookmark, a
                deep link, a reload that dropped the query -- the destination
                is home exactly as before, so nothing regressed for the routes
                that never carried one. */}
            <button
              type="button"
              onClick={onLeave}
              className="flex items-center gap-1.5 rounded-md px-2 py-1 text-sm transition-colors rr-hover-bg"
              style={{ color: 'var(--c-text-secondary)' }}
              aria-label="Back to chat"
            >
              ← Chat
            </button>
            {/* FINISH.md P3-1029. `font-serif` made this the ONLY serif
                heading in the product -- Settings, Configuration, Choose your
                AI model and the chat greeting are all Inter. It was the
                abandoned ADR-12 display-face decision surviving on exactly one
                screen, which reads as a different application rather than as a
                deliberate accent. */}
            <h1
              className="text-4xl font-medium tracking-tight"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Artifacts
            </h1>
          </div>
          {artifacts !== null && (
            <span style={{ color: 'var(--c-text-secondary)' }} className="text-sm">
              {artifacts.length} {artifacts.length === 1 ? 'artifact' : 'artifacts'}
            </span>
          )}
        </header>

        {/* Filters + Search */}
        <div className="mb-6 flex flex-wrap items-center gap-2">
          {/* FINISH.md P3-1031. All six type filters rendered unconditionally,
              so a gallery holding one artifact showed five buttons that could
              only ever return zero. A filter that cannot match anything is not
              a narrowing control, it is a promise of content the user does not
              have. `visibleFilters` keeps All plus the types actually present,
              plus whichever one is currently selected so the active control
              never vanishes out from under the click that set it. */}
          {visibleFilters.map((f) => {
            const active = f.id === typeFilter;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setTypeFilter(f.id)}
                // DUMB-USER G2: aria-pressed exposes the active filter to
                // screen readers; visual background was already there.
                aria-pressed={active}
                className="rounded-full border px-3 py-1 text-xs transition-colors"
                style={{
                  borderColor: active ? 'var(--c-accent)' : 'var(--c-border)',
                  background: active ? 'var(--c-accent)' : 'transparent',
                  color: active ? 'var(--c-bg-primary)' : 'var(--c-text-secondary)',
                }}
              >
                {f.label}
              </button>
            );
          })}
          <div className="ml-auto">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title, conversation, or content…"
              className="w-64 rounded-md border bg-transparent px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2"
              style={{
                borderColor: 'var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
              aria-label="Search artifacts"
            />
          </div>
        </div>

        {/* Body */}
        {artifacts === null && (
          <div style={{ color: 'var(--c-text-secondary)' }} className="py-20 text-center text-sm">
            Loading artifacts…
          </div>
        )}

        {error && (
          <div
            className="rounded-md border p-4 text-sm"
            style={{ borderColor: 'var(--c-border)', color: 'var(--c-text-secondary)' }}
          >
            Couldn’t load artifacts: {error}
          </div>
        )}

        {filtered && filtered.length === 0 && !error && (
          <div style={{ color: 'var(--c-text-secondary)' }} className="py-20 text-center text-sm">
            {query || typeFilter
              ? 'No artifacts match the current filter.'
              : 'No artifacts yet. They’ll appear here when the model emits one.'}
          </div>
        )}

        {filtered && filtered.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((a) => {
              const latest = a.versions[a.versions.length - 1];
              return (
                <button
                  key={`${a.conversation_id}:${a.id}`}
                  type="button"
                  onClick={() => handleOpenParent(a.conversation_id, a.id)}
                  className="group flex flex-col gap-2 rounded-lg border p-4 text-left transition-colors"
                  style={{
                    borderColor: 'var(--c-border)',
                    background: 'var(--c-bg-surface)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.borderColor = 'var(--c-accent)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.borderColor = 'var(--c-border)';
                  }}
                  aria-label={`Open artifact ${a.title}`}
                >
                  {/* Title row */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      <span aria-hidden="true" style={{ color: 'var(--c-accent)' }} className="text-lg leading-none">
                        {typeIcon(a.type)}
                      </span>
                      <span
                        className="truncate font-medium text-sm"
                        style={{ color: 'var(--c-text-primary)' }}
                      >
                        {a.title || '(untitled)'}
                      </span>
                    </div>
                    {a.classification && a.classification !== 'unclassified' && (
                      <span
                        className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase"
                        style={{
                          color: CLASSIFICATION_COLOR[a.classification] ?? 'var(--c-text-secondary)',
                          border: `1px solid ${CLASSIFICATION_COLOR[a.classification] ?? 'var(--c-border)'}`,
                        }}
                      >
                        {classificationDisplay(a.classification)}
                      </span>
                    )}
                  </div>

                  {/* Content preview */}
                  {latest && (
                    <pre
                      className="overflow-hidden text-xs leading-snug whitespace-pre-wrap break-words"
                      style={{
                        color: 'var(--c-text-secondary)',
                        maxHeight: '5.5em',
                      }}
                    >
                      {previewText(latest.content)}
                    </pre>
                  )}

                  {/* Footer: language + parent conversation + relative time */}
                  <div
                    className="mt-1 flex items-center justify-between gap-2 border-t pt-2 text-[11px]"
                    style={{ borderColor: 'var(--c-border)', color: 'var(--c-text-secondary)' }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {latest?.language && (
                        <span
                          className="rounded px-1.5 py-0.5 font-mono uppercase"
                          style={{ background: 'var(--c-bg-primary)', color: 'var(--c-text-primary)' }}
                        >
                          {latest.language}
                        </span>
                      )}
                      <span className="truncate">{a.conversation_title || '(untitled conversation)'}</span>
                    </div>
                    <span className="shrink-0">{formatRelative(a.updated_at)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
