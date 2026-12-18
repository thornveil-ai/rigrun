// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-271 — OWNER DECISION TAKEN 2026-09-21 (Jesse): ADOPT pdf.js.
 *
 * The refusal at `content-panel-file.tsx` was honest and well built and it was
 * still a visible gap on a core file-handling path. This drives the library
 * the panel now uses, through the exact option set `pdf-preview.tsx` passes,
 * against a PDF whose bytes are built here so they are KNOWN — no fixture
 * file, no generator library, hand-assembled objects with computed xref
 * offsets and a nonce minted at run time.
 *
 * WHAT THIS PROVES AND WHAT IT DOES NOT.
 *
 * Proves: pdfjs-dist is installed and importable; a real PDF parses; the page
 * count, the page geometry and the TEXT come back; and it all works with
 * `isEvalSupported: false`, which is the option that keeps the production CSP
 * free of `'unsafe-eval'`.
 *
 * Does NOT prove: the `<canvas>` rasterisation, which needs a real 2D context
 * (jsdom has none), and the worker load from `/pdfjs/pdf.worker.min.mjs` over
 * Electron's `app:` protocol. Both need a packaged run. Said here rather than
 * left to be assumed — the exit-2 rule.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  PDF_DOCUMENT_OPTIONS,
  PDFJS_WORKER_SRC,
  PDFJS_STANDARD_FONTS,
  PDFJS_CMAPS,
  PDF_PREVIEW_PAGE_LIMIT,
} from '../pdf-preview';

/** `__tests__` -> components -> chat -> features -> src -> desktop -> apps -> rigrun-desktop */
const DESKTOP = join(__dirname, '..', '..', '..', '..', '..', '..', '..');

/**
 * A minimal one-page PDF carrying `text`, assembled byte by byte.
 *
 * The xref offsets are computed from the object bytes actually emitted rather
 * than written down, so the file cannot be subtly invalid in a way that still
 * parses.
 */
function buildPdf(text: string): Uint8Array {
  const enc = new TextEncoder();
  const stream = `BT /F1 18 Tf 20 60 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];

  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(enc.encode(body).length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xrefAt = enc.encode(body).length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return enc.encode(body);
}

describe('P0-271: the PDF panel renders instead of refusing', () => {
  it('parses a PDF minted in this test and reads its text back', async () => {
    const nonce = String(Math.floor(Math.random() * 90000) + 10000);
    const marker = `P0-271 NONCE ${nonce}`;
    const bytes = buildPdf(marker);

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({
      data: bytes,
      ...PDF_DOCUMENT_OPTIONS,
      // The asset URLs above are renderer-relative and there is no server
      // here; the standard-font warning is expected and is not a failure.
      standardFontDataUrl: undefined,
      cMapUrl: undefined,
    }).promise;

    expect(doc.numPages).toBe(1);
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    expect([viewport.width, viewport.height]).toEqual([300, 120]);

    const content = await page.getTextContent();
    const text = content.items
      .map((i) => ('str' in i ? i.str : ''))
      .join('');
    // A nonce minted milliseconds ago. Nothing cached can produce it.
    expect(text).toContain(marker);
    await doc.destroy();
  });

  it('keeps eval off, because the production CSP has no unsafe-eval', () => {
    expect(PDF_DOCUMENT_OPTIONS.isEvalSupported).toBe(false);
  });

  it('needs no CSP change: every pdf.js asset is same-origin', () => {
    for (const url of [PDFJS_WORKER_SRC, PDFJS_STANDARD_FONTS, PDFJS_CMAPS]) {
      expect(url.startsWith('/pdfjs/')).toBe(true);
      expect(url).not.toMatch(/^[a-z]+:/);
    }
    // And the shipped policy still refuses frames, which is the control
    // P0-249 refused to spend. If this string moves, the reason this
    // dependency was called cheap has changed.
    const window = readFileSync(join(DESKTOP, 'electron', 'main', 'window.ts'), 'utf8');
    expect(window).toContain("frame-src 'none'");
    expect(window).not.toContain('worker-src');
  });

  it('stages its runtime assets where the component looks for them', () => {
    // scripts/copy-pdfjs-assets.mjs is wired into the build. If this fails on
    // a fresh clone, run it -- and the failure is the point: a preview whose
    // worker 404s is a blank panel, which is the silent degradation the
    // refusal it replaced was built to avoid.
    const staged = join(DESKTOP, 'public', 'pdfjs');
    expect(existsSync(join(staged, 'pdf.worker.min.mjs'))).toBe(true);
    expect(existsSync(join(staged, 'standard_fonts'))).toBe(true);
    expect(existsSync(join(staged, 'cmaps'))).toBe(true);
  });

  it('stays a BUILD dependency, so it cannot re-inflate the installer', () => {
    // FINISH.md P0-2965. 69A measured app.asar at 137.28 MB against a 100 MB
    // budget with `pdfjs-dist` in `dependencies`; moving it to
    // `devDependencies` took 51.89 MB out of the production closure (itself
    // plus its optional `@napi-rs/canvas`, 36 MB of per-platform native
    // addons for rasterising in NODE, which the renderer never does).
    //
    // Nothing is lost by the move and that is the measurable part: the
    // renderer is a static export, so `next build` emits pdf.js as
    // out/_next/static/chunks/*.js and the runtime assets are staged into
    // public/pdfjs/ by the `prebuild` hook. The package itself is build
    // input. Every workflow installs with `npm ci --legacy-peer-deps` and no
    // `--omit=dev`, so the hook finds it.
    //
    // Asserted on package.json rather than on a size, because a size is a
    // consequence and the placement is the decision.
    const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(
      pkg.dependencies?.['pdfjs-dist'],
      'pdfjs-dist is back in dependencies: electron-builder will walk it and @napi-rs/canvas into app.asar again, 51.89 MB',
    ).toBeUndefined();
    expect(pkg.devDependencies?.['pdfjs-dist']).toBeTruthy();
  });

  it('does not offer to render a 900-page document as a preview', () => {
    expect(PDF_PREVIEW_PAGE_LIMIT).toBeGreaterThan(0);
    expect(PDF_PREVIEW_PAGE_LIMIT).toBeLessThanOrEqual(50);
  });
});
