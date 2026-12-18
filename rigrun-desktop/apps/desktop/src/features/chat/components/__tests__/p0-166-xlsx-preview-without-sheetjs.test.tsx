// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-166. .XLSX PREVIEW NO LONGER PARSES IN THE RENDERER.
//
// content-panel-file.tsx used to do this when you clicked a spreadsheet chip:
//
//     const XLSX = await import('xlsx');
//     const workbook = XLSX.read(buffer, { type: 'array' });
//
// `xlsx@0.18.5` carries CVE-2023-30533 (prototype pollution reachable from
// parse) and CVE-2024-22363, and npm has no fixed release. So a drag-and-drop
// was enough to run a known-vulnerable parser over attacker-supplied bytes IN
// THE PROCESS THAT DRAWS THE UI.
//
// It now takes the route .pptx already took: GET /v1/files/{id}/text, extracted
// by go-server/internal/files/extract.go on archive/zip + encoding/xml.
//
// WHAT THESE TESTS PIN, AND WHY EACH ONE FAILS IF THE FIX IS REVERTED
//
//   1. The request that goes out. The old branch fetched the RAW FILE and
//      parsed it here; the new one fetches `/text`. The recorded URL is the
//      single observable that separates the two implementations, and it cannot
//      be satisfied by the old code at all.
//   2. Every sheet, named. The old parser read SheetNames[0] and the panel
//      captioned it "Sheet 1" whatever it was, so a three-tab workbook
//      previewed as one tab and said nothing about the other two.
//   3. Empty is stated, not blank. An empty workbook must not render an empty
//      pane with no explanation (39B is fixing a separate instance of exactly
//      that).
//   4. Nothing imports `xlsx` any more, and it is not a dependency.
//
// THE FIXTURE STRINGS ARE REAL OUTPUT. Each one was produced by running the Go
// extractor over a workbook openpyxl wrote, and copied here verbatim --
// `go test ./internal/files/ -run TestZZDump`. The same shape is pinned on the
// Go side by extract_xlsx_test.go, so the two halves cannot drift apart
// without a red test on one of them.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

// Every request this component makes is recorded here.
const requested: string[] = [];
let respondWith: (url: string) => Response = () => new Response('', { status: 200 });

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async (p: string, opts?: { baseUrl?: string }) => {
      const url = `${opts?.baseUrl ?? 'http://localhost:8787/api/v1'}${p}`;
      requested.push(url);
      const res = respondWith(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

import {
  ContentPanelFile,
  parseExtractedWorkbook,
  columnLabel,
  MAX_GRID_ROWS,
} from '../content-panel-file';

// Verbatim output of go-server/internal/files/extract.go over real .xlsx files.
const GO_SIMPLE = '--- Sheet: Budget ---\nItem\tCost\tQty\nWidget\t19.99\t3\nGadget\t5.5\t10\n';
const GO_MULTI =
  '--- Sheet: Q1 ---\nJan\t100\nFeb\t200\n\n' +
  '--- Sheet: Q2 ---\nApr\t400\nMay\t500\n\n' +
  '--- Sheet: Notes ---\nONLY-ON-SHEET-THREE\n';
const GO_SPARSE = '--- Sheet: Sparse ---\nA1val\t\tC1val\n\nA3val\n';
const GO_EMPTY = '--- Sheet: Blank ---\n';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const XLSX_FILE = {
  fileId: 'f-book',
  filename: 'quarterly.xlsx',
  mimeType: XLSX_MIME,
  sizeBytes: 4096,
  url: 'http://localhost:8787/v1/files/f-book',
};

// The owner has a live backend on :8787. Nothing in this file may reach it, so
// the global fetch RECORDS and THROWS -- it never fabricates a success, because
// a stub that returns 200 would hide a real request rather than catch it.
const escaped: string[] = [];
let realFetch: typeof globalThis.fetch | undefined;

beforeEach(() => {
  requested.length = 0;
  escaped.length = 0;
  respondWith = () => new Response('', { status: 200 });
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    escaped.push(url);
    throw new Error(`P0-166: a real network call escaped the test harness: ${url}`);
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  cleanup();
  if (realFetch) globalThis.fetch = realFetch;
  vi.clearAllMocks();
  expect(escaped).toEqual([]);
});

// ---------------------------------------------------------------------------

describe('P0-166 (1): the spreadsheet is parsed on the server, not in the window', () => {
  it('fetches the extraction endpoint and never the raw workbook bytes', async () => {
    respondWith = () => new Response(GO_SIMPLE, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    await waitFor(() => {
      expect(requested).toContain('http://localhost:8787/v1/files/f-book/text');
    });
    // The old implementation fetched the file itself and ran XLSX.read() on the
    // ArrayBuffer. That request must not happen.
    expect(requested).not.toContain('http://localhost:8787/v1/files/f-book');
  });

  it('renders the real cell values from the backend text', async () => {
    respondWith = () => new Response(GO_SIMPLE, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    const grid = await screen.findByTestId('xlsx-grid');
    // Exact cell text, scoped to the grid. `getByText` across the whole panel
    // is not usable here: a file-preview pane has the filename, the type label
    // and an extracted-text section, and a loose matcher passes on any of them.
    const cells = Array.from(grid.querySelectorAll('td')).map((c) => c.textContent);
    expect(cells).toEqual([
      'Item', 'Cost', 'Qty',
      'Widget', '19.99', '3',
      'Gadget', '5.5', '10',
    ]);
  });
});

describe('P0-166 (2): every sheet in the workbook, under its own name', () => {
  it('shows a tab per sheet instead of a hard-coded "Sheet 1"', async () => {
    respondWith = () => new Response(GO_MULTI, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    await screen.findByTestId('xlsx-grid');
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toEqual(['Q1', 'Q2', 'Notes']);
  });

  it('switches to the third sheet, whose content was previously unreachable', async () => {
    respondWith = () => new Response(GO_MULTI, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);
    const grid = await screen.findByTestId('xlsx-grid');

    expect(Array.from(grid.querySelectorAll('td')).map((c) => c.textContent)).toEqual([
      'Jan', '100', 'Feb', '200',
    ]);

    fireEvent.click(screen.getByTestId('xlsx-sheet-tab-2'));

    await waitFor(() => {
      expect(
        Array.from(screen.getByTestId('xlsx-grid').querySelectorAll('td')).map((c) => c.textContent),
      ).toEqual(['ONLY-ON-SHEET-THREE']);
    });
  });
});

describe('P0-166 (3): the panel says what it is showing and what it is not', () => {
  it('states that an empty sheet is empty rather than rendering nothing', async () => {
    respondWith = () => new Response(GO_EMPTY, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    expect(await screen.findByTestId('xlsx-empty-sheet')).toHaveTextContent('This sheet is empty.');
    // And the sheet still appears by name, so the user knows the workbook has one.
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Blank']);
  });

  it('says so when the response contains no sheet blocks at all', async () => {
    respondWith = () => new Response('', { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    expect(await screen.findByTestId('xlsx-no-sheets')).toHaveTextContent(
      'No sheet data could be read from this workbook.',
    );
  });

  it('names the limits of the preview instead of implying a full Excel render', async () => {
    respondWith = () => new Response(GO_SIMPLE, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    const note = await screen.findByTestId('xlsx-fidelity-note');
    expect(note.textContent).toContain('Cell values only');
    expect(note.textContent).toContain('Formulas appear as their last saved result');
  });

  it('surfaces a backend failure rather than an empty pane', async () => {
    respondWith = () => new Response('boom', { status: 500 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    expect(await screen.findByText('Failed to load preview')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// P0-166: A PARTIAL READ MUST LOOK PARTIAL.
//
// The Go extractor does not stop when a worksheet part fails mid-parse or runs
// past its size ceiling -- it emits the rows that did parse and then a marker
// line saying it stopped. That is the right shape, and it is only useful if the
// marker reaches the person looking at the grid. Rendered as an ordinary cell
// it would read as data; dropped, the grid would claim to be the whole sheet.
// ---------------------------------------------------------------------------

describe('P0-166: a truncated sheet says it is truncated', () => {
  const GO_TRUNCATED =
    '--- Sheet: Half ---\ngood row\n[sheet truncated: XML syntax error on line 1: unexpected EOF]\n';

  it('keeps the rows that parsed', () => {
    const sheets = parseExtractedWorkbook(GO_TRUNCATED);
    expect(sheets[0].rows).toEqual([['good row']]);
  });

  it('lifts the marker out of the cells so it cannot read as data', () => {
    const sheets = parseExtractedWorkbook(GO_TRUNCATED);
    expect(sheets[0].partial).toBe(
      '[sheet truncated: XML syntax error on line 1: unexpected EOF]',
    );
    expect(sheets[0].rows.flat()).not.toContain(
      '[sheet truncated: XML syntax error on line 1: unexpected EOF]',
    );
  });

  it('shows the reason to the user instead of a grid that looks complete', async () => {
    respondWith = () => new Response(GO_TRUNCATED, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    const alert = await screen.findByTestId('xlsx-partial');
    expect(alert.textContent).toContain('This sheet could not be read in full');
    expect(alert.textContent).toContain('unexpected EOF');
    // And the good row is still there -- a partial read is not a dropped read.
    expect(
      Array.from(screen.getByTestId('xlsx-grid').querySelectorAll('td')).map((c) => c.textContent),
    ).toEqual(['good row']);
  });

  it('shows no such banner for a sheet that read cleanly', async () => {
    respondWith = () => new Response(GO_SIMPLE, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);
    await screen.findByTestId('xlsx-grid');
    expect(screen.queryByTestId('xlsx-partial')).toBeNull();
  });

  it('caps the rows it puts in the DOM and says the count it capped at', async () => {
    const rows = Array.from({ length: MAX_GRID_ROWS + 25 }, (_, i) => `r${i + 1}`).join('\n');
    respondWith = () => new Response(`--- Sheet: Big ---\n${rows}\n`, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);

    const grid = await screen.findByTestId('xlsx-grid');
    expect(grid.querySelectorAll('tbody tr')).toHaveLength(MAX_GRID_ROWS);
    const cap = screen.getByTestId('xlsx-row-cap');
    expect(cap.textContent).toContain(MAX_GRID_ROWS.toLocaleString());
    expect(cap.textContent).toContain((MAX_GRID_ROWS + 25).toLocaleString());
  });
});

describe('P0-166: the wire format the Go extractor emits', () => {
  it('keeps a blank cell blank so columns stay in their columns', () => {
    const sheets = parseExtractedWorkbook(GO_SPARSE);
    expect(sheets).toHaveLength(1);
    expect(sheets[0].name).toBe('Sparse');
    // A1 and C1 filled, B1 empty; then a skipped row 2; then A3.
    expect(sheets[0].rows).toEqual([['A1val', '', 'C1val'], [''], ['A3val']]);
  });

  it('renders the blank cell as a real empty cell in the grid', async () => {
    respondWith = () => new Response(GO_SPARSE, { status: 200 });

    render(<ContentPanelFile data={XLSX_FILE} />);
    const grid = await screen.findByTestId('xlsx-grid');
    const firstRow = grid.querySelectorAll('tbody tr')[0];
    expect(Array.from(firstRow.querySelectorAll('td')).map((c) => c.textContent)).toEqual([
      'A1val',
      '',
      'C1val',
    ]);
  });

  it('drops the block separators without eating interior blank rows', () => {
    const sheets = parseExtractedWorkbook(GO_MULTI);
    expect(sheets.map((s) => s.name)).toEqual(['Q1', 'Q2', 'Notes']);
    expect(sheets[0].rows).toEqual([['Jan', '100'], ['Feb', '200']]);
    expect(sheets[2].rows).toEqual([['ONLY-ON-SHEET-THREE']]);
  });

  it('reports a sheet that exists and is empty, not an absent sheet', () => {
    const sheets = parseExtractedWorkbook(GO_EMPTY);
    expect(sheets).toHaveLength(1);
    expect(sheets[0].rows).toEqual([]);
  });

  it('labels columns the way a spreadsheet does', () => {
    expect([0, 1, 25, 26, 27, 701, 702].map(columnLabel)).toEqual([
      'A', 'B', 'Z', 'AA', 'AB', 'ZZ', 'AAA',
    ]);
  });
});

// ---------------------------------------------------------------------------
// P0-166 (4): the dependency is GONE, not merely unused.
//
// Source-level, because a stale node_modules on a dev box proves nothing about
// what ships. The packaged artefact is covered separately by
// scripts/after-pack.js (verifyNoVulnerableDependencies), which runs on the
// pack itself -- release.yml:372 packages with a bare `npx electron-builder`
// and never executes an npm script, so an npm-script guard would be invisible
// to the lane that builds what users download.
// ---------------------------------------------------------------------------

// Walk up to the package root rather than counting '..' segments. The first
// attempt counted six and landed on rigrun-desktop/apps, where there is no
// package.json and no source tree -- and the importer scan below happily
// returned [] from a directory it never read. That is the vacuous-pass shape
// this whole effort keeps hitting, which is why the third test counts files.
function findDesktopRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg) && fs.existsSync(path.join(dir, 'electron-builder.yml'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`could not locate the rigrun-desktop package root above ${start}`);
}

const REPO_ROOT = findDesktopRoot(__dirname);

// Matches import 'xlsx', import("xlsx"), require('xlsx') and the subpath forms
// ('xlsx/xlsx.mjs'). Comments are removed FIRST: a file that documents the
// import it deleted is not an importer, and this repository's style is to
// record exactly that. Block comments go, then any line that is a // or ' *'
// comment. The word-boundary on the specifier keeps 'xlsx-populate' out.
const XLSX_IMPORT = /(?:\bfrom\b|\bimport\b|\brequire\b)\s*\(?\s*['"]xlsx(?:\/[^'"]*)?['"]/;

export function importsXlsx(source: string): boolean {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const code = withoutBlocks
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trimStart();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*');
    })
    .join('\n');
  return XLSX_IMPORT.test(code);
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, acc);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

describe('P0-166 (4): xlsx@0.18.5 is not in this application', () => {
  it('is absent from package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('xlsx');
    expect(Object.keys(pkg.devDependencies ?? {})).not.toContain('xlsx');
    expect(Object.keys(pkg.optionalDependencies ?? {})).not.toContain('xlsx');
  });

  it('is imported by no source file in the tree', () => {
    const offenders: string[] = [];
    for (const roots of ['apps', 'src', 'electron', 'packages', 'scripts', 'tools']) {
      const dir = path.join(REPO_ROOT, roots);
      if (!fs.existsSync(dir)) continue;
      for (const file of sourceFiles(dir)) {
        if (file.endsWith(path.basename(__filename))) continue;
        if (importsXlsx(fs.readFileSync(file, 'utf8'))) {
          offenders.push(path.relative(REPO_ROOT, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('does not mistake a comment about xlsx for an import of it', () => {
    // The first run of this scan reported content-panel-file.tsx as an
    // offender. It was not one: the fix's own comment quotes the line it
    // deleted. A scan whose first finding is its own bug has to be shown
    // telling the two apart, or its clean runs mean nothing.
    expect(importsXlsx("import * as X from 'xlsx';")).toBe(true);
    expect(importsXlsx("const X = await import('xlsx');")).toBe(true);
    expect(importsXlsx('const X = require("xlsx/xlsx.mjs");')).toBe(true);
    expect(importsXlsx("// this used to be: const XLSX = await import('xlsx');")).toBe(false);
    expect(importsXlsx(" * was `await import('xlsx')` before P0-166")).toBe(false);
    expect(importsXlsx("/* const X = await import('xlsx'); */\nconst y = 1;")).toBe(false);
    expect(importsXlsx("import { read } from 'xlsx-populate';")).toBe(false);
  });

  it('checked a non-trivial number of files, so a green result means something', () => {
    // The scan above returns [] both when nothing imports xlsx and when the
    // walk found no files at all. Exit code 2 must not read as exit code 0.
    const count = ['apps', 'src', 'electron', 'packages']
      .map((r) => path.join(REPO_ROOT, r))
      .filter((d) => fs.existsSync(d))
      .reduce((n, d) => n + sourceFiles(d).length, 0);
    expect(count).toBeGreaterThan(100);
  });
});
