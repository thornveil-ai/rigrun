// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1028 / P3-1029 / P3-1030 / P3-1031 -- the Artifacts gallery,
// from the 2026-09-15 dumb-user audit.
//
// Four findings, one screen, and they were filed together because they share a
// cause: /artifacts is a full-page route reached by a HARD navigation, so it
// was built without the shell around it and drifted away from the rest of the
// product on every axis at once -- its own type face, its own way back, a
// preview function that had never met an HTML document, and a filter bar sized
// for a gallery nobody has yet.
//
// WHAT EACH CASE BELOW IS FOR:
//
//   P3-1028  "Back to chat" landed on the home empty state, with the
//            conversation the user left still listed and unselected in the
//            sidebar. The back-link lost your place.
//   P3-1029  "Artifacts" was set in a display serif -- the only serif heading
//            anywhere in the product.
//   P3-1030  every HTML artifact previewed `<!DOCTYPE html> <html lang="en">
//            <head> <meta charset="UTF-8">`: four lines identical for every
//            HTML document ever written, so a gallery of ten would have been
//            ten identical cards.
//   P3-1031  six type filters rendered over one artifact; five of them could
//            only ever return zero.
//
// WHAT THIS FILE CANNOT SEE, said plainly because a green result is worth what
// its reach is worth. It renders in jsdom, which computes no layout and loads
// no stylesheet: it can assert that the heading no longer asks for a serif
// face, and it CANNOT assert what font the packaged app actually paints, nor
// the 32 px display size, nor the 800 px of empty space beside a single card
// that P3-1031 also describes. The class is the instrument for the first; the
// second needs the judgement lane with its screenshots.
//
// SAFETY: `apiFetch` is mocked. No request leaves this process -- a real
// backend may be listening on :8787 and this suite must not touch it.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor, screen } from '@testing-library/react';

let galleryRows: unknown[] = [];

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ artifacts: galleryRows, total: galleryRows.length })),
    getBackendUrl: () => 'http://127.0.0.1:1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:1',
    API_BASE: 'http://127.0.0.1:1/api/v1',
    getApiBaseLive: () => 'http://127.0.0.1:1/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const routerPush = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), back: vi.fn() }),
}));

import ArtifactsPage from '../artifacts/page';
import { artifactsPath, returnToConversationFromSearch } from '@/lib/url-utils';

/**
 * A complete HTML document of the shape a model emits, whose first 120
 * characters are boilerplate and whose title and body are not.
 */
const HTML_DOC = [
  '<!DOCTYPE html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="UTF-8">',
  '<title>Dark Mode Toggle Example</title>',
  '<style>body{background:#111}</style>',
  '</head>',
  '<body>',
  '<h1>Toggle the theme</h1>',
  '<script>document.body.className = "dark";</script>',
  '</body>',
  '</html>',
].join('\n');

function row(id: string, type: string, title: string, content: string) {
  return {
    id,
    conversation_id: 'conv_alpha',
    conversation_title: 'A conversation',
    type,
    title,
    classification: 'unclassified',
    current_version: 1,
    versions: [
      { id: `${id}_v1`, version: 1, content, title, created_at: '2026-09-15T00:00:00Z' },
    ],
    created_at: '2026-09-15T00:00:00Z',
    updated_at: '2026-09-15T00:00:00Z',
  };
}

describe('the artifacts gallery belongs to the same product as the chat', () => {
  beforeEach(() => {
    galleryRows = [];
    routerPush.mockClear();
    window.history.replaceState(null, '', '/artifacts/');
  });
  afterEach(() => cleanup());

  // -------------------------------------------------------------------------
  // P3-1028
  // -------------------------------------------------------------------------

  it('P3-1028: the sidebar hands the gallery the conversation it left', () => {
    // The hop is a hard navigation and nothing in the shell survives it, so
    // the id has to travel IN the URL or not at all.
    expect(artifactsPath('conv_alpha')).toContain('from=conv_alpha');
    expect(returnToConversationFromSearch('?from=conv_alpha')).toBe('conv_alpha');

    // No id, no parameter: a gallery opened from a bookmark is unchanged.
    expect(artifactsPath()).not.toContain('?');
    expect(artifactsPath(null)).not.toContain('?');
    expect(returnToConversationFromSearch('')).toBeNull();
  });

  it('P3-1028: a hostile "from" is refused rather than followed', () => {
    // The value is pasted into our own router. Anything with a slash in it
    // could leave the app entirely, so it degrades to the pre-fix
    // destination -- home -- rather than to a broken one.
    expect(returnToConversationFromSearch('?from=//evil.example')).toBeNull();
    expect(returnToConversationFromSearch('?from=..%2F..%2Fetc')).toBeNull();
    expect(returnToConversationFromSearch(`?from=${'x'.repeat(300)}`)).toBeNull();
  });

  it('P3-1028: with no conversation to return to, the link still goes home', async () => {
    galleryRows = [row('art_a', 'html', 'Dark Mode Toggle', HTML_DOC)];
    render(<ArtifactsPage />);
    const back = await screen.findByLabelText('Back to chat');
    back.click();
    // This is the pre-P3-1028 behaviour, and it must survive: a bookmark, a
    // reload that dropped the query, a deep link from outside the app.
    expect(routerPush).toHaveBeenCalledWith('/');
  });

  // -------------------------------------------------------------------------
  // P3-1029
  // -------------------------------------------------------------------------

  it('P3-1029: the page heading does not ask for a serif face', async () => {
    galleryRows = [row('art_a', 'html', 'Dark Mode Toggle', HTML_DOC)];
    render(<ArtifactsPage />);
    const heading = await screen.findByRole('heading', { name: 'Artifacts', level: 1 });
    // A CLASS is the whole subject here: `font-serif` was the only thing
    // making this heading different from every other heading in the app, and
    // jsdom resolves no stylesheet, so there is nothing else to read.
    expect(heading.className).not.toContain('font-serif');
  });

  // -------------------------------------------------------------------------
  // P3-1030
  // -------------------------------------------------------------------------

  it('P3-1030: an HTML card previews the part of the file that is not boilerplate', async () => {
    galleryRows = [row('art_a', 'html', 'Dark Mode Toggle', HTML_DOC)];
    render(<ArtifactsPage />);

    // The card's preview element, found by the text that must be in it.
    const preview = await screen.findByText(/Dark Mode Toggle Example/);
    const text = preview.textContent ?? '';

    // What used to be the WHOLE preview.
    expect(text).not.toContain('<!DOCTYPE html>');
    expect(text).not.toContain('<meta charset');
    expect(text).not.toContain('<html lang');

    // What distinguishes this document from the next one.
    expect(text).toContain('Dark Mode Toggle Example');
    expect(text).toContain('Toggle the theme');

    // Script and style bodies are not content a reader can use.
    expect(text).not.toContain('document.body.className');
    expect(text).not.toContain('background:#111');
  });

  it('P3-1030: two different HTML artifacts do not preview identically', async () => {
    const other = HTML_DOC
      .replace('Dark Mode Toggle Example', 'Invoice Template')
      .replace('Toggle the theme', 'Amount due');
    galleryRows = [
      row('art_a', 'html', 'Dark Mode Toggle', HTML_DOC),
      row('art_b', 'html', 'Invoice', other),
    ];
    render(<ArtifactsPage />);

    await screen.findByText(/Dark Mode Toggle Example/);
    // This is the finding in one assertion: before the fix both cards read
    // `<!DOCTYPE html> <html lang="en"> <head> <meta charset="UTF-8">`.
    const previews = Array.from(document.querySelectorAll('pre')).map((p) => p.textContent);
    expect(previews).toHaveLength(2);
    expect(previews[0]).not.toEqual(previews[1]);
  });

  it('P3-1030: a non-HTML artifact is left exactly as it was', async () => {
    const python = 'def fib(n):\n    return n if n < 2 else fib(n - 1) + fib(n - 2)';
    galleryRows = [row('art_c', 'code', 'Fibonacci', python)];
    render(<ArtifactsPage />);
    // The boilerplate strip is gated on the document actually being one. A
    // code artifact whose preview changed would be a regression, not a fix.
    const preview = await screen.findByText(/def fib/);
    expect(preview.textContent).toContain('return n if n < 2');
  });

  // -------------------------------------------------------------------------
  // P3-1031
  // -------------------------------------------------------------------------

  it('P3-1031: filters that could only ever return zero are not drawn', async () => {
    galleryRows = [row('art_a', 'html', 'Dark Mode Toggle', HTML_DOC)];
    render(<ArtifactsPage />);
    await screen.findByRole('button', { name: 'All' });

    expect(screen.queryByRole('button', { name: 'HTML' })).not.toBeNull();
    for (const dead of ['Code', 'Document', 'Diagram', 'SVG', 'React']) {
      expect(screen.queryByRole('button', { name: dead })).toBeNull();
    }
  });

  it('P3-1031: every filter that CAN match is still drawn', async () => {
    galleryRows = [
      row('art_a', 'html', 'Dark Mode Toggle', HTML_DOC),
      row('art_c', 'code', 'Fibonacci', 'def fib(n): pass'),
      row('art_d', 'mermaid', 'Flow', 'graph TD; A-->B;'),
    ];
    render(<ArtifactsPage />);
    await screen.findByRole('button', { name: 'All' });

    // The inverse of the case above, and the reason it is here: a fix that
    // hid every filter would pass that one.
    for (const live of ['All', 'HTML', 'Code', 'Diagram']) {
      expect(screen.queryByRole('button', { name: live })).not.toBeNull();
    }
    for (const dead of ['Document', 'SVG', 'React']) {
      expect(screen.queryByRole('button', { name: dead })).toBeNull();
    }
  });
});
