// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-3023 -- "the PDF panel fetches the same file twice".
//
// P0-271's preview fetches the bytes on mount through `apiFetchRaw`;
// `downloadFromBackend` fetched the SAME url again when Download was clicked.
// Two identical `/v1/files/f1` entries in the request log for one file the
// renderer was already holding, and the whole cost lands on a large PDF over
// a slow backend -- which is precisely the case a preview is for.
//
// WHAT THE FIX MUST NOT COST, and both halves are asserted below.
//
//   1. P0-363. `downloadFromBackend` refuses when the SERVED content-type
//      contradicts the extension, and the served type outranks the caller's
//      `mimeType`. Writing held bytes through `saveBlob` would have thrown
//      that away, because `saveBlob` is for content the renderer CONSTRUCTED
//      and has no served type to compare. The held bytes travel WITH their
//      served type through `saveServedBytes`, so the refusal still fires.
//
//   2. The fallback. A file the renderer does not hold -- anything the panel
//      does not preview -- must still fetch on click. `p3-72-downloads-and-
//      attachments.test.tsx` owns that case; this file asserts the PDF one.

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const requested: string[] = [];
let respondWith: () => Response = () =>
  new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { 'content-type': 'application/pdf' },
  });

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async (path: string, opts?: { baseUrl?: string }) => {
      requested.push(`${opts?.baseUrl ?? 'http://localhost:8787/api/v1'}${path}`);
      return respondWith();
    }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

// THE SHELL WRITE BRIDGE, not the module.
//
// `saveBlob` calls `shellSaveBridge()`, which reads
// `globalThis.rigrun.file.saveFile` -- so installing that key runs the
// REAL `saveServedBytes`, the REAL content-type verdict and the REAL
// `saveBlob` and observes what reached disk. Mocking the module's
// `saveBlob` export would not have worked anyway: `saveServedBytes` calls
// the binding inside its own module, which a mock of the export cannot
// reach. That is worth writing down -- the first cut of this file did it
// and saw an empty array, which reads exactly like the download never
// firing.
const saved: { filename: string; bytes: number[] }[] = [];

import { ContentPanelFile } from '../content-panel-file';

const PDF_FILE = {
  fileId: 'f1',
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 1024,
  url: 'http://localhost:8787/v1/files/f1',
};

beforeEach(() => {
  requested.length = 0;
  saved.length = 0;
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: {
      saveFile: async (filename: string, bytes: Uint8Array) => {
        saved.push({ filename, bytes: [...bytes] });
        return { status: 'written' as const, path: `C:/downloads/${filename}` };
      },
    },
  };
  respondWith = () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });
  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:stub', writable: true });
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => {}, writable: true });
  }
});

afterEach(() => {
  cleanup();
  delete (globalThis as Record<string, unknown>).rigrun;
  vi.clearAllMocks();
});

describe('P0-3023: a file the renderer already holds is not fetched again', () => {
  it('downloads a previewed PDF with NO second request', async () => {
    render(<ContentPanelFile data={PDF_FILE} />);

    // The preview's fetch. One request, for the bytes on screen.
    await waitFor(() => expect(requested).toEqual(['http://localhost:8787/v1/files/f1']));

    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    await waitFor(() => expect(saved).toHaveLength(1));

    // Pre-fix this array held the SAME url twice.
    expect(
      requested,
      'Download re-fetched a file the preview had already put in memory',
    ).toEqual(['http://localhost:8787/v1/files/f1']);
  });

  it('writes the bytes it held, under the served type', async () => {
    render(<ContentPanelFile data={PDF_FILE} />);
    await waitFor(() => expect(requested).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    await waitFor(() => expect(saved).toHaveLength(1));
    // The exact bytes the preview fetched, written under the requested name.
    expect(saved[0]).toEqual({ filename: 'report.pdf', bytes: [1, 2, 3] });
  });

  it('still REFUSES when the served type contradicts the name (P0-363 survives)', async () => {
    // The backend degraded to an HTML error page but answered 200. Pre-P0-363
    // the caller's `application/pdf` would have been written over it; the
    // refusal has to survive the bytes being held rather than fetched.
    respondWith = () =>
      new Response('<html>gateway</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });

    render(<ContentPanelFile data={PDF_FILE} />);
    await waitFor(() => expect(requested).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    const alerts = await waitFor(() => {
      const found = screen
        .queryAllByRole('alert')
        .filter((el) => el.closest('[data-pdf-preview]') === null);
      expect(found.length).toBeGreaterThan(0);
      return found;
    });
    expect(alerts[0]?.textContent?.toLowerCase()).toContain('html');
    expect(saved, 'an HTML error page was written under a .pdf name').toEqual([]);
  });

  it('reports the STATUS when the preview fetch fails, not a PDF parse error', async () => {
    respondWith = () => new Response('not found', { status: 404 });

    render(<ContentPanelFile data={PDF_FILE} />);

    const err = await screen.findByTestId('pdf-preview-error');
    // Pre-fix the hook went straight to `arrayBuffer()`, so the 404 BODY was
    // stored as the document and pdf.js reported "Invalid PDF structure" for
    // a file that was simply absent.
    expect(err.textContent).toContain('404');
  });
});
