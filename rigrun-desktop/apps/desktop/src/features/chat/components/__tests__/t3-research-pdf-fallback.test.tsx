// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { ContentPanelReport } from '../content-panel-report';
import type { ReportContentData } from '@/stores/contentPanelStore';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getBearerToken: async () => 'test-token',
    apiFetch: vi.fn(async () => {
      throw new Error('apiFetch not routed in this test');
    }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw not routed in this test');
    }),
  };
});

const REPORT: ReportContentData = {
  title: 'SQLite vs PostgreSQL for Desktop Apps',
  markdown:
    '# Executive Summary\n\nSQLite embeds directly inside the desktop process[^cite:1], while PostgreSQL runs as a client-server database[^cite:2].\n\n## Key Tradeoffs\n\n- **Deployment:** Zero daemon with SQLite.\n- **Concurrency:** Multi-writer MVCC with PostgreSQL.',
  sources: [
    { id: 1, title: 'SQLite Appropriate Uses', url: 'https://www.sqlite.org/whentouse.html', domain: 'sqlite.org' },
    { id: 2, title: 'PostgreSQL Documentation', url: 'https://www.postgresql.org/docs/', domain: 'postgresql.org' },
  ],
  pdfUrl: '/research/pdf/run-t3-nodocker',
};

describe('T3: Research PDF falls back to Docker-free local PDF writer', () => {
  const savedFiles: Array<{ filename: string; bytes: Uint8Array }> = [];
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    savedFiles.length = 0;
    Object.defineProperty(window, 'rigrun', {
      configurable: true,
      writable: true,
      value: {
        file: {
          saveFile: vi.fn(async (filename: string, data: Uint8Array) => {
            savedFiles.push({ filename, bytes: new Uint8Array(data) });
            return { status: 'written', path: `C:\\Exports\\${filename}` };
          }),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    Reflect.deleteProperty(window, 'rigrun');
  });

  it('offers Download PDF and writes a real %PDF-1.4 file when server returns text/html fallback (no Docker)', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/research/pdf/')) {
        return new Response('<html><h3>PDF Generation Unavailable</h3></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('', { status: 501 });
    }) as typeof fetch;

    render(<ContentPanelReport data={REPORT} />);

    const btn = await screen.findByTestId('report-export-pdf');
    await waitFor(() => expect(btn).not.toBeDisabled());
    expect(btn.textContent).toContain('Download PDF');
    expect(btn.textContent).not.toContain('PDF unavailable');

    fireEvent.click(btn);

    await waitFor(() => expect(savedFiles).toHaveLength(1));
    expect(savedFiles[0].filename).toMatch(/\.pdf$/i);
    const pdfText = new TextDecoder('latin1').decode(savedFiles[0].bytes);
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('SQLite vs PostgreSQL for Desktop Apps');
    expect(pdfText).toContain('Executive Summary');
    expect(pdfText).toContain('https://www.sqlite.org/whentouse.html');
    expect(pdfText).not.toContain('UNCLASSIFIED');
  });

  it('still uses the server PDF bytes verbatim when server serves real application/pdf', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/research/pdf/')) {
        return new Response('%PDF-1.7 server-compiled', {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        });
      }
      return new Response('', { status: 501 });
    }) as typeof fetch;

    render(<ContentPanelReport data={REPORT} />);

    const btn = await screen.findByTestId('report-export-pdf');
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);

    await waitFor(() => expect(savedFiles).toHaveLength(1));
    expect(savedFiles[0].filename).toMatch(/\.pdf$/i);
    expect(new TextDecoder().decode(savedFiles[0].bytes)).toBe('%PDF-1.7 server-compiled');
  });
});
