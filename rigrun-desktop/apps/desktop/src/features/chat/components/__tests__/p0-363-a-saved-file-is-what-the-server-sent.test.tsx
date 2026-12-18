// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-363 — `Download PDF` wrote HTML into a `.pdf` and said "Saved."
// ---------------------------------------------------------------------------
//
// WHAT WAS MEASURED, in build 4f99b93: 48,326 bytes of HTML landed on disk
// under a `.pdf` name, beneath a success message. The server had degraded
// HONESTLY — `handleResearchPDF` answers 200 with `Content-Type: text/html;
// charset=utf-8` and a page whose first element is a "PDF Generation
// Unavailable" banner — and `content-panel-report.tsx handleDownload` did
//
//     new Blob([await res.arrayBuffer()], { type: 'application/pdf' })
//
// a literal, with no reader of `res.headers`. FINISH.md P3-494's class in its
// worst form: the measurement that got discarded was the server correctly
// reporting its own failure.
//
// WHAT THESE TESTS PIN, and each one fails if the corresponding line is put
// back:
//
//   1. `contentTypeVerdict` has THREE answers, not two. An absent or
//      unrecognised type is `unverified`, NOT `match` — P3-297's rule that an
//      unknown value is absent rather than assumed. Collapsing it to a boolean
//      is how "we did not check" becomes "we checked and it was fine".
//   2. `saveFromResponse` REFUSES on a contradiction and writes NOTHING. The
//      assertion is on the recorder for `rigrun.file.saveFile`: a refusal that
//      still reached the writer is not a refusal.
//   3. It refuses rather than COERCING. It never renames the file to fit the
//      bytes: a silent `.html` is the same defect wearing a new extension.
//   4. The report panel's label is derived from what the server sent, so the
//      user is told which format they are getting BEFORE pressing the button,
//      and the file that lands is named for what is inside it.
//   5. The Office sibling surfaces the server's own diagnosis instead of the
//      bare string `HTTP 500`.
//   6. `downloadFromBackend` no longer lets a caller's asserted mime type
//      outrank the served one.
//
// SAFETY: `fetch` is a recorder with an explicit route table and NO default
// success; an unrecognised URL throws. Nothing here may touch a live :8787.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// FINISH.md P0-218: spread the real module, replace only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getBearerToken: async () => 'test-token',
    // P0-228's must-name rule: a spread of `@/lib/api` that does not override
    // `apiFetch` inherits the LIVE one, which is a real network leak from a
    // jsdom test. Neither is routed here — the component under test uses the
    // raw `fetch` recorder below — so both refuse rather than answering.
    apiFetch: vi.fn(async () => {
      throw new Error('apiFetch not routed in this test');
    }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw not routed in this test');
    }),
  };
});

import {
  contentTypeVerdict,
  saveFromResponse,
  ExportTypeMismatchError,
} from '@/lib/save-blob';
import { ContentPanelReport } from '../content-panel-report';

// --- the shell's writer, recorded -------------------------------------------

type BridgeCall = { filename: string; bytes: Uint8Array };
let bridgeCalls: BridgeCall[] = [];

function installWriter(answer: 'written' | 'cancelled' = 'written') {
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: {
      saveFile: (filename: string, bytes: Uint8Array) => {
        bridgeCalls.push({ filename, bytes });
        if (answer === 'cancelled') return Promise.resolve({ status: 'cancelled' });
        return Promise.resolve({ status: 'written', path: `C:\\Users\\alice\\Desktop\\${filename}` });
      },
    },
  };
}

// --- the network, with an explicit table and no default success -------------

/** What the fake /research/pdf/{id} answers, per test. */
let pdfRoute: { status: number; contentType: string | null; body: string } = {
  status: 200,
  contentType: 'application/pdf',
  body: '%PDF-1.7 fake',
};
/** What the fake /research/{docx,pptx}/{id} answers, per test. */
let officeRoute: { status: number; contentType: string | null; body: string } = {
  status: 200,
  contentType:
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  body: 'PK fake docx',
};

function reply(route: { status: number; contentType: string | null; body: string }, method: string) {
  const headers = new Headers();
  if (route.contentType) headers.set('Content-Type', route.contentType);
  // A HEAD carries the headers and no body — which is exactly why the poll can
  // learn the type without downloading the document.
  return new Response(method === 'HEAD' ? null : route.body, {
    status: route.status,
    headers,
  });
}

const requests: string[] = [];

function routedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init?.method ?? 'GET').toUpperCase();
  requests.push(`${method} ${url}`);
  if (url.includes('/research/pdf/')) return Promise.resolve(reply(pdfRoute, method));
  if (url.includes('/research/docx/') || url.includes('/research/pptx/')) {
    return Promise.resolve(reply(officeRoute, method));
  }
  throw new Error(`NETWORK BLOCKED IN TEST: ${method} ${url}`);
}

let realLocation: PropertyDescriptor | undefined;

beforeEach(() => {
  bridgeCalls = [];
  requests.length = 0;
  pdfRoute = { status: 200, contentType: 'application/pdf', body: '%PDF-1.7 fake' };
  officeRoute = {
    status: 200,
    contentType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    body: 'PK fake docx',
  };
  realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  vi.stubGlobal('fetch', vi.fn(routedFetch));
  installWriter('written');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { rigrun?: unknown }).rigrun;
  if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
});

const REPORT = {
  title: 'Solar Panel Efficiency Trends 2026 Review',
  markdown: '# Findings\n\nSolar output rose.',
  sources: [],
  pdfUrl: '/research/pdf/abc123',
};

// ---------------------------------------------------------------------------
// (1) The instrument: three answers, and the third is not the first
// ---------------------------------------------------------------------------

describe('P0-363: contentTypeVerdict separates "wrong" from "not checked"', () => {
  it('calls the live defect a contradiction: text/html under a .pdf name', () => {
    expect(contentTypeVerdict('text/html; charset=utf-8', 'report.pdf')).toBe('contradiction');
  });

  it('matches when the served type is one the extension may hold', () => {
    expect(contentTypeVerdict('application/pdf', 'report.pdf')).toBe('match');
    expect(contentTypeVerdict('text/html', 'report.html')).toBe('match');
    // text/plain is a legitimate serving of markdown. It is not a legitimate
    // serving of a PDF, and the case above proves the table can tell.
    expect(contentTypeVerdict('text/plain', 'notes.md')).toBe('match');
  });

  it('an ABSENT content type is unverified, never a match (P3-297)', () => {
    // The whole point. If this returned 'match', "the server said nothing" and
    // "the server agreed" would be the same value, and a future reader would
    // have no way to tell a check from a shrug.
    expect(contentTypeVerdict(null, 'report.pdf')).toBe('unverified');
    expect(contentTypeVerdict(undefined, 'report.pdf')).toBe('unverified');
    expect(contentTypeVerdict('', 'report.pdf')).toBe('unverified');
    expect(contentTypeVerdict('   ', 'report.pdf')).toBe('unverified');
  });

  it('octet-stream and unknown types are unverified, not contradictions', () => {
    // `application/octet-stream` is the wire's own word for "I do not know".
    // Refusing on it would break every terse server's downloads.
    expect(contentTypeVerdict('application/octet-stream', 'report.pdf')).toBe('unverified');
    expect(contentTypeVerdict('application/x-thornveil-blob', 'report.pdf')).toBe('unverified');
    // An extension the table has never heard of is also unverified: a short
    // table that never lies beats a long one that guesses.
    expect(contentTypeVerdict('text/html', 'archive.rigrun-export.enc')).toBe('unverified');
  });
});

// ---------------------------------------------------------------------------
// (2) + (3) saveFromResponse refuses, writes nothing, and does not rename
// ---------------------------------------------------------------------------

describe('P0-363: a contradicting response reaches no disk', () => {
  it('throws ExportTypeMismatchError and the writer is never called', async () => {
    const res = new Response('<html>PDF Generation Unavailable</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });

    await expect(saveFromResponse(res, 'solar-report.pdf')).rejects.toBeInstanceOf(
      ExportTypeMismatchError,
    );

    // FALSIFICATION. Restore `new Blob([...], {type:'application/pdf'})` +
    // saveBlob and this array holds one entry whose filename ends `.pdf` and
    // whose bytes are HTML. A refusal that still reached the writer is not a
    // refusal.
    expect(bridgeCalls).toEqual([]);
  });

  it('the refusal names BOTH sides, so the user is not guessing', async () => {
    const res = new Response('<html>…</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });

    const err = await saveFromResponse(res, 'solar-report.pdf').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExportTypeMismatchError);
    const message = (err as Error).message;
    expect(message).toContain('text/html');
    expect(message).toContain('solar-report.pdf');
    expect((err as ExportTypeMismatchError).servedType).toBe('text/html');
  });

  it('REFUSES rather than COERCING: no .html is written behind the user', async () => {
    const res = new Response('<html>…</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    await saveFromResponse(res, 'solar-report.pdf').catch(() => undefined);

    // Renaming the file to match the bytes would also make the extension
    // "correct" — and would be the same defect wearing a different extension,
    // because the user asked for a PDF and would find an .html with no word
    // said. Nothing at all is written.
    expect(bridgeCalls.map((c) => c.filename)).toEqual([]);
  });

  it('an UNVERIFIED response still writes — unknown is not an accusation', async () => {
    const res = new Response('binary-ish', {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    const outcome = await saveFromResponse(res, 'thing.pdf');
    expect(outcome.status).toBe('written');
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0].filename).toBe('thing.pdf');
  });

  it('the served type wins over a caller-supplied fallback', async () => {
    // `fallbackType` fills a hole; it never papers over a disagreement. That
    // inverted precedence is how a literal 'application/pdf' came to sit on
    // top of text/html in the first place.
    const res = new Response('<html>…</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    await expect(
      saveFromResponse(res, 'report.pdf', { fallbackType: 'application/pdf' }),
    ).rejects.toBeInstanceOf(ExportTypeMismatchError);
    expect(bridgeCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (4) The report panel: the label and the filename follow the server
// ---------------------------------------------------------------------------

describe('P0-363 / T3: the report panel writes a real PDF even when the backend fell back to HTML', () => {
  it('when the server fell back to HTML (no Docker), offers Download PDF via the local PDF writer', async () => {
    pdfRoute = {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<html><h3>PDF Generation Unavailable</h3></html>',
    };

    render(<ContentPanelReport data={REPORT} />);

    const button = await screen.findByRole('button', {
      name: /Download research report as PDF/i,
    });
    expect(button.textContent).toContain('Download PDF');
    expect(button.textContent).not.toContain('PDF unavailable');
  });

  it('and the file that lands is a genuine local %PDF-1.4 document, NEVER raw HTML bytes saved as .pdf', async () => {
    const HTML = '<html><h3>PDF Generation Unavailable</h3></html>';
    pdfRoute = { status: 200, contentType: 'text/html; charset=utf-8', body: HTML };

    render(<ContentPanelReport data={REPORT} />);
    const button = await screen.findByRole('button', { name: /Download research report as PDF/i });
    fireEvent.click(button);

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('Solar-Panel-Efficiency-Trends-2026-report.pdf');
    const written = new TextDecoder('latin1').decode(bridgeCalls[0].bytes);
    expect(written.startsWith('%PDF-1.4')).toBe(true);
    expect(written).not.toContain('<html>');

    expect(await screen.findByText(/Saved to /)).toBeTruthy();
  });

  it('a real PDF is still a PDF: the honest path is not collateral damage', async () => {
    pdfRoute = { status: 200, contentType: 'application/pdf', body: '%PDF-1.7 fake' };

    render(<ContentPanelReport data={REPORT} />);
    const button = await screen.findByRole('button', {
      name: /Download research report as PDF/i,
    });
    expect(button.textContent).toContain('Download PDF');
    fireEvent.click(button);

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('Solar-Panel-Efficiency-Trends-2026-report.pdf');
    expect(new TextDecoder().decode(bridgeCalls[0].bytes)).toBe('%PDF-1.7 fake');
  });

  it('the poll learns the type from a HEAD, without downloading the document', async () => {
    pdfRoute = { status: 200, contentType: 'text/html; charset=utf-8', body: 'x'.repeat(48326) };
    render(<ContentPanelReport data={REPORT} />);
    await screen.findByRole('button', { name: /Download research report as PDF/i });

    // Only HEAD requests so far (PDF poll + Office converter probe); zero GETs.
    expect(requests.filter((r) => r.includes('/research/pdf/'))).toEqual([
      'HEAD http://localhost:8787/research/pdf/abc123',
    ]);
    expect(requests.every((r) => r.startsWith('HEAD '))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (5) The Office sibling: `HTTP 500` was the server's message, thrown away
// ---------------------------------------------------------------------------

describe('P0-363 sibling: Word/Slides surface the server\u2019s reason, not "HTTP 500"', () => {
  it('disables Word and Slides before a click when the converter is absent (501)', async () => {
    officeRoute = {
      status: 501,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'urn:rigrun:error:capability:not_configured',
        title: 'Word export is not available',
        status: 501,
        detail: 'Word export is not set up on this server. The report is unaffected.',
      }),
    };

    const { container } = render(<ContentPanelReport data={REPORT} />);
    const docxBtn = screen.getByTestId('report-export-docx') as HTMLButtonElement;
    const pptxBtn = screen.getByTestId('report-export-pptx') as HTMLButtonElement;

    await waitFor(() => expect(docxBtn.disabled).toBe(true));
    expect(pptxBtn.disabled).toBe(true);
    expect(docxBtn.getAttribute('title')).toBe(
      'Word export is not available on this computer. Copy text still copies the whole report.',
    );
    expect(pptxBtn.getAttribute('title')).toBe(
      'Slides export is not available on this computer. Copy text still copies the whole report.',
    );
    expect(container.textContent ?? '').not.toContain('PATH');
  });

  it('the server diagnosis reaches the screen on a conversion error', async () => {
    // HEAD probe succeeds (converter installed), then GET conversion fails (500).
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/research/docx/') && method === 'GET') {
          calls++;
          return Promise.resolve(
            reply(
              {
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({
                  error: 'docx_export_failed',
                  message: 'malformed LaTeX block at line 14',
                }),
              },
              method,
            ),
          );
        }
        return routedFetch(input, init);
      }),
    );

    render(<ContentPanelReport data={REPORT} />);
    fireEvent.click(await screen.findByTestId('report-export-docx'));

    const alert = await screen.findByRole('alert');
    expect(calls).toBe(1);
    expect(alert.textContent).toContain('malformed LaTeX block at line 14');
    expect(alert.textContent).not.toBe('HTTP 500');
    expect(alert.textContent).toContain('Copy text');
    expect(alert.textContent).not.toMatch(/install|download .* from|visit|terminal/i);
  });

  it('a failure with no body says the server sent no explanation, not nothing', async () => {
    officeRoute = { status: 503, contentType: 'application/json', body: '' };

    render(<ContentPanelReport data={REPORT} />);
    fireEvent.click(await screen.findByRole('button', { name: /word/i }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('503');
    expect(alert.textContent).toContain('no explanation');
  });

  it('a successful Word export writes the .docx', async () => {
    render(<ContentPanelReport data={REPORT} />);
    fireEvent.click(await screen.findByRole('button', { name: /word/i }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('Solar-Panel-Efficiency-Trends-2026-report.docx');
  });
});

// ---------------------------------------------------------------------------
// (6) downloadFromBackend: the measurement outranks the assertion
// ---------------------------------------------------------------------------

describe('P0-363: a caller-supplied mime type no longer overrides the server', () => {
  it('a WEBP served under a .png name is refused, and nothing is written', async () => {
    // Live shape, not hypothetical: content-panel-imagegen-gallery.tsx passes
    // `mimeType: 'image/png'` and `generated-<id>.png` for a store that records
    // image/jpeg and image/webp (comfyui.go derives the real type from the
    // ComfyUI filename and then stores it under a hardcoded `_0.png`).
    const api = await import('@/lib/api');
    vi.spyOn(api, 'apiFetchRaw').mockResolvedValue(
      new Response('RIFFfake', { status: 200, headers: { 'Content-Type': 'image/webp' } }),
    );
    const { downloadFromBackend } = await import('@/lib/download-file');

    await expect(
      downloadFromBackend({
        path: '/v1/files/f1',
        filename: 'generated-f1.png',
        mimeType: 'image/png',
      }),
    ).rejects.toBeInstanceOf(ExportTypeMismatchError);

    // FALSIFICATION: restore
    //   type: mimeType || res.headers.get('Content-Type') || 'application/octet-stream'
    // and a WEBP is written as `generated-f1.png`, here as one bridge call.
    expect(bridgeCalls).toEqual([]);
  });

  it('when the server sends no type, the caller\u2019s mime type still fills the hole', async () => {
    const api = await import('@/lib/api');
    // A Response built from a string gets `text/plain;charset=UTF-8` by
    // default, so a genuinely typeless response has to be built by hand.
    const headers = new Headers();
    headers.delete('Content-Type');
    vi.spyOn(api, 'apiFetchRaw').mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { status: 200, headers }),
    );
    const { downloadFromBackend } = await import('@/lib/download-file');

    const outcome = await downloadFromBackend({
      path: '/v1/files/f1',
      filename: 'generated-f1.png',
      mimeType: 'image/png',
    });
    expect(outcome.status).toBe('written');
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0].filename).toBe('generated-f1.png');
  });
});

// ---------------------------------------------------------------------------
// (7) The gate — the next one cannot ship
//
// P0-167 filed ONE silent download and the sweep found six more. P0-203 then
// found three more that were outside P0-167's scan roots. P3-364's conclusion
// is the doctrine: file the instance, then always sweep the class — and a
// sweep done by hand only covers the day it was done.
//
// So the shape of the defect is banned in source, not just removed from the
// five places it was found. The shape is exact and narrow:
//
//     bytes off a Response  →  new Blob(..., { type: <the renderer's opinion> })
//                           →  saveBlob(blob, name)
//
// Three ingredients in one file: `arrayBuffer()`, `new Blob(`, and `saveBlob(`.
// A file that has all three is building a blob from a server response and
// writing it without consulting what the server said it was — which is P0-363
// exactly. `saveFromResponse` is what such a file should call instead.
//
// The roots are DERIVED from package.json's `workspaces` field via
// tools/source-roots.mjs, not hand-typed. That derivation exists because P0-167
// hand-typed its roots, omitted `packages/`, and reported clean over three
// broken buttons for the whole life of the feature.
// ---------------------------------------------------------------------------

describe('P0-363: no source builds a Blob from a Response and saves it unchecked', () => {
  it('the three-ingredient idiom appears nowhere outside save-blob.ts', async () => {
    const fs = await import('node:fs');
    const nodePath = await import('node:path');
    const { REPO_ROOT: ROOT, rendererSourceRoots, uncoveredWorkspacePackages, workspacePackageDirs } =
      await import('../../../../../../../tools/source-roots.mjs');

    // `saveFromResponse` lives here and does exactly this idiom — AFTER the
    // content-type check that makes it safe. It is the one writer, and the one
    // exemption.
    const ALLOWED = new Set(['packages/shared/src/save-blob.ts']);

    function walk(dir: string, out: string[] = []): string[] {
      if (!fs.existsSync(dir)) return out;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = nodePath.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === 'node_modules' || e.name === '__tests__') continue;
          walk(full, out);
        } else if (/\.tsx?$/.test(e.name) && !/\.(test|spec|stories)\.tsx?$/.test(e.name)) {
          out.push(full);
        }
      }
      return out;
    }

    const roots: string[] = rendererSourceRoots();
    const subjects: string[] = [];
    for (const dir of roots) subjects.push(...walk(nodePath.join(ROOT, dir)));

    // The gate's own blind spot, asserted first. Non-empty means a workspace
    // package is outside every scan root and this test cannot see it — the
    // P0-203 failure, arriving in the gate meant to prevent its repeat.
    const uncovered: string[] = uncoveredWorkspacePackages(roots);
    expect(
      uncovered,
      `these workspace packages are outside every scan root, so this gate cannot see them: ${uncovered.join(', ')}`,
    ).toEqual([]);
    expect(workspacePackageDirs()).toContain('packages/shared');

    // NOT VACUOUS. P0-167's version of this scan once walked ZERO files (one
    // `..` short) and reported clean over every broken call site.
    expect(subjects.length).toBeGreaterThan(100);
    const subjectRel = subjects.map((f) => nodePath.relative(ROOT, f).split(nodePath.sep).join('/'));
    expect(subjectRel).toContain('packages/shared/src/save-blob.ts');
    expect(subjectRel).toContain('apps/desktop/src/lib/download-file.ts');
    expect(subjectRel).toContain('apps/desktop/src/features/chat/components/content-panel-report.tsx');

    const offences: string[] = [];
    for (const file of subjects) {
      const relPath = nodePath.relative(ROOT, file).split(nodePath.sep).join('/');
      if (ALLOWED.has(relPath)) continue;
      // Comments are stripped, so the two files that DOCUMENT the removed
      // idiom in their headers are not reported as committing it.
      const text = fs
        .readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^[ \t]*\/\/.*$/gm, ' ');
      const hasResponseBytes = /\.\s*arrayBuffer\s*\(\s*\)/.test(text);
      const buildsBlob = /new\s+Blob\s*\(/.test(text);
      const writesIt = /\bsaveBlob\s*\(/.test(text);
      if (hasResponseBytes && buildsBlob && writesIt) offences.push(relPath);
    }

    expect(
      offences,
      `these files build a Blob from a Response and write it without reading the served ` +
        `Content-Type — FINISH.md P0-363. Call saveFromResponse() instead, which refuses ` +
        `when the served type contradicts the extension: ${offences.join(', ')}`,
    ).toEqual([]);
  });
});
