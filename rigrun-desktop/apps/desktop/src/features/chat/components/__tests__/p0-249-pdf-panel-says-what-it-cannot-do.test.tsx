// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-249 — a control that removes a feature says so.
 *
 * ref-absent: audit/V2_ELECTRON.md — named for PROVENANCE, never offered to a
 * reader. 66A: the acceptance this row produced now lives in the tracked
 * `docs/adr/0003-csp-risk-acceptances.md` (anchor p0-249), and that is where
 * `content-panel-file.tsx` sends anyone. 66B (FINISH.md P0-2360): the last case
 * in this file no longer reads the audit's table — it reads the document the
 * PANEL points at, whichever that is, and requires it to resolve and to be
 * publishable.
 *
 * TWO THINGS HAD TO BE TRUE AT ONCE AND NEITHER WAS: the PDF panel was dead
 * under `frame-src 'none'`, and `frame-src 'none'` was recorded in
 * `audit/V2_ELECTRON.md` as a security PASS with no mention of the cost. So a
 * control was being counted as a benefit while silently deleting a feature.
 *
 * WHAT WAS MEASURED, under the byte-exact policy from `buildCspPolicy(false,
 * [])` rather than a retyped one:
 *
 *   real Chromium, shipped header:
 *     "Framing 'blob:http://127.0.0.1:60010/9ede8567-...' violates the
 *      following Content Security Policy directive: frame-src 'none'.
 *      The request has been blocked."
 *   same header, <iframe srcdoc sandbox="allow-scripts">:  LOADS.
 *   header with frame-src blob:, headless Chromium:  frame permitted, no
 *      violation reported, `load` never fires.
 *   header with frame-src blob:, real Electron 40, one hidden BrowserWindow
 *      with this app's webPreferences:  the MAIN PROCESS WEDGES, with
 *      plugins:false and with plugins:true. A control run identical except
 *      that it does not create the PDF frame evaluates and exits 0.
 *
 * The srcdoc result is why this row costs exactly one feature and not four:
 * `content-panel-artifact.tsx` (x2) and `content-panel-html.tsx` all use
 * `srcdoc`, and `frame-src` does not touch them.
 *
 * SO THE DIRECTIVE STAYS. `shell-security-controls.test.ts`'s "keeps the sinks
 * shut" assertion is NOT modified — the row said changing it needs a stated
 * reason, and the measured reason points the other way: relaxing it buys a
 * hang, not a preview.
 *
 * WHAT THIS FILE PINS:
 *   1. the panel no longer ships a frame that cannot load, and says so;
 *   2. the directive it depends on is really still 'none' (read from the real
 *      function, so this claim expires loudly if someone widens it);
 *   3. the audit document states the cost — the second half of the row, which
 *      is a documentation claim and is therefore asserted on the document.
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeAllListeners: vi.fn() },
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
  shell: { openExternal: vi.fn() },
  app: {
    isPackaged: false,
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    whenReady: () => Promise.resolve(),
  },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
}));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) {
      return this.m.has(k) ? this.m.get(k) : d;
    }
    set(k: string, v: unknown) {
      this.m.set(k, v);
    }
    delete(k: string) {
      this.m.delete(k);
    }
  }
  return { default: MockStore };
});

import { ContentPanelFile } from '@/features/chat/components/content-panel-file';

const DESKTOP_ROOT = path.join(__dirname, '..', '..', '..', '..', '..', '..', '..');
const PANEL_REL = 'apps/desktop/src/features/chat/components/content-panel-file.tsx';

// ---------------------------------------------------------------------------
// THE DOCUMENT IS DERIVED FROM THE CITATION -- FINISH.md P0-2360.
//
// This file used to name `audit/V2_ELECTRON.md` and read it. That path is entry
// 3 of check-private-material.mjs's KEEP-PRIVATE manifest, held there by
// P0-279, and `rigrun-desktop/.gitignore:98` keeps it out of every clone. So
// two of this repository's own gates contradicted each other and NO COMMIT
// COULD SATISFY BOTH: release.yml:264 runs check-fresh-clone --tier=full as a
// hard step that `desktop: needs:`, that gate runs the desktop unit suite in a
// materialised tree, and this file failed there -- while the other gate exists
// to guarantee the file it wanted is never in that tree.
//
// Neither obvious move was available. Publishing the corpus is P0-279, an owner
// decision. Deleting these cases throws away measurements the production CSP
// string depends on.
//
// THE THIRD OPTION: the acceptances were never audit findings. P0-249, P0-269
// and P0-1680 are first-party adjudications this project wrote later, into the
// audit document only because that is where the finding they answer sat. Wave
// 66A moved them to a tracked document beside the control
// (docs/adr/0003-csp-risk-acceptances.md); the audit's own 176 findings did not
// move with them and stay unpublished.
//
// AND THIS FILE STILL DOES NOT NAME IT. Hard-coding the new path would fix
// today's collision and leave the mechanism intact: the next citation to move
// breaks these cases again, and the next one to point at private material
// passes them on a maintainer's desk. So the document is READ OUT OF THE
// CITATION, and every document the citation offers must satisfy both halves of
// what makes a citation worth anything to a reader:
//
//   1. it is PUBLISHABLE -- the path falls under no entry of
//      check-private-material.mjs's KEEP-PRIVATE manifest;
//   2. it RESOLVES -- the path is really in this repository.
//
// (1) IS ASKED FIRST AND IT IS A PATH TEST, NOT A DISK TEST, which is what
// closes the collision for good. A citation into `audit/` is rejected in every
// tree by the same rule and for the same stated reason -- on the maintainer's
// machine where that file exists, and in the clone where it does not -- so
// there is no tree in which this passes and another in which it fails. A gate
// whose verdict depends on whose disk it runs on is the class this wave has
// spent itself removing, and the first cut of this rule asked
// `git check-ignore`, which reintroduced it twice over: the answer differed
// between trees, and importing `node:child_process` put three documentation
// tests into the serialised `system` lane that exists for things which bind
// ports (P0-141, caught by vitest-lanes.test.ts).
//
// Reading the manifest rather than keeping a second copy of it is the whole
// point: it is the same list that gate enforces, so an entry added there
// tightens this rule on the same commit, and a manifest that stops parsing
// fails the control below rather than silently exempting everything.
// ---------------------------------------------------------------------------

/**
 * Paths with a directory in them, so the ledger's own `FINISH.md P0-269` -- a
 * ROW reference, not a document offer -- is not mistaken for one. A bare
 * filename at the repository root is how this project writes ledger rows and
 * only how it writes them.
 */
const CITED_MD_PATH = /(?:^|[\s`(\[])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.md)/g;

/**
 * Every markdown document a comment OFFERS, which is not every one it names.
 *
 * `ref-absent:` is this repository's existing marker (check-dangling-refs.mjs)
 * for a path written down deliberately and not offered -- provenance, or the
 * subject of a finding. Scoped to the occurrence's OWN line, never a paragraph:
 * the identifier rule in p0-269 was defeated exactly once by a wide exemption,
 * where a correcting paragraph exempted a live citation eight lines away.
 */
function offeredDocuments(comment: string): string[] {
  const out: string[] = [];
  for (const line of comment.split(/\r?\n/)) {
    if (line.includes('ref-absent:')) continue;
    for (const m of line.matchAll(CITED_MD_PATH)) out.push(m[1]);
  }
  return [...new Set(out)];
}

const PRIVATE_MATERIAL_GATE = path.join(
  DESKTOP_ROOT,
  '..',
  '.github',
  'scripts',
  'check-private-material.mjs',
);

/**
 * The repository's KEEP-PRIVATE manifest, read from the gate that owns it.
 *
 * Parsed rather than copied. A copy goes stale on the commit that adds the
 * eighth entry, and nothing would say so.
 */
function keepPrivatePaths(): string[] {
  const src = fs.readFileSync(PRIVATE_MATERIAL_GATE, 'utf8');
  const start = src.indexOf('const MANIFEST = [');
  expect(
    start,
    `COULD NOT CHECK (exit-2 class, not a code defect): no MANIFEST array in ` +
      `${PRIVATE_MATERIAL_GATE}. The gate that owns the KEEP-PRIVATE list changed shape, ` +
      'so this rule has gone blind and says so rather than exempting everything.',
  ).toBeGreaterThan(-1);
  const end = src.indexOf('\n];', start);
  const block = src.slice(start, end > start ? end : undefined);
  const out = [...block.matchAll(/path:\s*'([^']+)'/g)].map((m) => m[1]);
  expect(
    out.length,
    'the KEEP-PRIVATE manifest parsed to zero entries -- a rule that forbids nothing is ' +
      'not a rule',
  ).toBeGreaterThan(0);
  return out;
}

/** Does repository-relative `rel` sit on, or under, a KEEP-PRIVATE entry? */
function fallsUnderKeepPrivate(rel: string, manifest: string[]): string | null {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const entry of manifest) {
    if (norm === entry || norm.startsWith(`${entry}/`)) return entry;
  }
  return null;
}

interface CitedDoc {
  rel: string;
  abs: string;
  text: string;
}

/**
 * The document `comment` offers that carries `anchor`, after proving that every
 * document it offers resolves and is publishable.
 *
 * `where` names the citation site, so a failure says which comment to fix
 * rather than which test to delete.
 */
function citedDocument(comment: string, where: string, anchor: string): CitedDoc {
  const offered = offeredDocuments(comment);
  expect(
    offered,
    `${where} offers no document. The reasoning behind a security control a reader is ` +
      'about to change has to be somewhere a reader can reach.',
  ).not.toEqual([]);

  const manifest = keepPrivatePaths();
  const docs: CitedDoc[] = [];
  for (const rel of offered) {
    // A citation inside rigrun-desktop/ can mean either spelling, so BOTH are
    // tested against the manifest and either hit rejects it. Resolving only one
    // is FINISH.md P3-2369's defect -- a gate that reached a defensible verdict
    // by a route that would have said the same about a file one directory over.
    const asRepoRel = [`rigrun-desktop/${rel}`, rel];
    for (const candidate of asRepoRel) {
      const entry = fallsUnderKeepPrivate(candidate, manifest);
      expect(
        entry,
        `${where} offers \`${rel}\`, which falls under KEEP-PRIVATE manifest entry ` +
          `\`${String(entry)}\` in check-private-material.mjs -- material this repository ` +
          'has decided must never be published. It is therefore in no clone and no reader ' +
          'outside this machine can obtain it. That is the FINISH.md P0-2360 collision: a ' +
          'tracked, published file pointing at unpublishable material, which is also what ' +
          'made this test unrunnable on the fresh-clone gate release.yml:264 blocks every ' +
          'installer on. Offer a published document, or mark the path `ref-absent:` if it ' +
          'is named for provenance rather than offered.',
      ).toBeNull();
    }

    // Desktop-relative first, which is how a reader of a file inside
    // rigrun-desktop/ resolves it.
    const candidates = [path.join(DESKTOP_ROOT, rel), path.join(DESKTOP_ROOT, '..', rel)];
    const abs = candidates.find((c) => fs.existsSync(c));
    expect(
      abs,
      `COULD NOT CHECK (exit-2 class, not a code defect): ${where} offers \`${rel}\` and no ` +
        `such file is in this repository. Looked in: ${candidates.join(', ')}. Nothing was ` +
        'verified. If the citation is right the document is missing; if the document is ' +
        'right the citation is stale.',
    ).toBeDefined();
    docs.push({ rel, abs: abs as string, text: fs.readFileSync(abs as string, 'utf8') });
  }

  const needle = `<a id="${anchor}"></a>`;
  const hit = docs.find((d) => d.text.includes(needle));
  expect(
    hit,
    `${where} names the anchor \`${anchor}\` and none of the documents it offers ` +
      `(${docs.map((d) => d.rel).join(', ')}) contains ${needle}. A link to a section that ` +
      'is not there is the P0-269 defect one indirection later.',
  ).toBeDefined();
  return hit as CitedDoc;
}

/** The `<a id="...">` section of `doc`, up to the next anchor or the end. */
function anchoredSection(doc: CitedDoc, anchor: string): string {
  const needle = `<a id="${anchor}"></a>`;
  const start = doc.text.indexOf(needle);
  expect(start, `${doc.rel} has no ${needle}`).toBeGreaterThan(-1);
  const end = doc.text.indexOf('<a id=', start + needle.length);
  return doc.text.slice(start, end > start ? end : undefined);
}

/**
 * The comment in the panel that states the cost of `frame-src 'none'`, and the
 * document it offers. The panel is this file's subject, so the citation it
 * carries is the one a reader of the panel follows.
 */
function panelCostComment(): string {
  const src = fs.readFileSync(path.join(DESKTOP_ROOT, PANEL_REL), 'utf8');
  const start = src.indexOf('SO THE CONTROL STAYS AND THE COST IS STATED');
  expect(
    start,
    'content-panel-file.tsx no longer states what frame-src none costs, which is half of ' +
      'the row this file gates',
  ).toBeGreaterThan(-1);
  const end = src.indexOf('*/}', start);
  return src.slice(start, end > start ? end : start + 2000);
}

function pdfPanel() {
  return render(
    <ContentPanelFile
      data={{
        filename: 'quarterly.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 12345,
        url: 'http://127.0.0.1:8792/v1/files/abc',
        fileId: 'abc',
      }}
    />,
  );
}

describe('P0-249 — the PDF panel states what it cannot do', () => {
  it('renders no <iframe> at all', () => {
    // The previous panel rendered `<iframe src={data.url}>`, which the CSP
    // refuses and which could not have carried the bearer token `data.url`
    // requires even if it did not.
    const { container } = pdfPanel();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('renders the preview rather than the refusal, and keeps Download', () => {
    // FINISH.md P0-271, owner decision 2026-09-21: ADOPT pdf.js. This case
    // used to assert the refusal note -- `does not display PDFs` plus a
    // pointer at Download -- and that assertion was correct for as long as
    // the panel had nothing to show.
    //
    // WHAT DID NOT CHANGE, and it is why this file survives the feature
    // landing rather than being deleted with it: the route taken relaxes
    // NOTHING. There is still no iframe, `frame-src` is still `'none'` (the
    // case below reads it from the real function), and the measurements in
    // this file's header are still the reason a frame was never the answer.
    // pdf.js rasterises to a `<canvas>`, which those controls do not govern.
    const { container } = pdfPanel();
    expect(screen.queryByTestId('pdf-preview-unavailable')).toBeNull();
    // `[data-pdf-preview]` rather than one of the component's three inner
    // states: this case is about WHICH COMPONENT the panel chose, and the
    // fixture's url is a foreign origin to this jsdom document, so the
    // preview legitimately renders its refusal-to-fetch rather than a page.
    // Asserting the loading state here would pass for a reason unrelated to
    // the subject.
    expect(container.querySelector('[data-pdf-preview]')).not.toBeNull();
    // Download is still the route to a real reader, and it is still here.
    expect(screen.getByText('Download')).toBeTruthy();
  });

  it('the directive this panel depends on is really still frame-src none', async () => {
    // Cross-layer pin. The refusal text above is only honest while the shell
    // actually refuses frames. If someone widens the directive, this fails and
    // says the panel's copy has to be revisited — rather than leaving the app
    // telling users a limitation it no longer has.
    const { buildCspPolicy } = await import(
      '../../../../../../../electron/main/window'
    );
    const csp: string = buildCspPolicy(false, []);
    const found = csp
      .split(';')
      .map((d) => d.trim())
      .find((d) => d === 'frame-src' || d.startsWith('frame-src '));
    if (found === undefined) {
      throw new Error(`CSP has no frame-src directive; it falls back to default-src.\nCSP: ${csp}`);
    }
    expect(found.slice('frame-src'.length).trim()).toBe("'none'");
  });

  it('the other three iframes in this renderer are srcdoc, not src', () => {
    // Measured: srcdoc frames load fine under `frame-src 'none'`. That is why
    // this directive costs exactly ONE feature. If one of these ever becomes a
    // `src=` frame it is dead on arrival, and this fails instead of shipping it.
    //
    // P0-268 — THIS GATE'S FIRST FALSE POSITIVE, and the fix is in the gate.
    // The scan is a source regex, so it matched the word "<iframe" inside a
    // COMMENT explaining why the React preview was removed, then reported that
    // prose as "renders a src= iframe". A gate that cannot tell code from a
    // sentence about code will keep doing that to whoever writes the next
    // comment, so comments are stripped before the scan rather than the
    // comment being reworded around the gate.
    for (const rel of [
      'apps/desktop/src/features/chat/components/content-panel-artifact.tsx',
      'apps/desktop/src/features/chat/components/content-panel-html.tsx',
    ]) {
      const raw = fs.readFileSync(path.join(DESKTOP_ROOT, rel), 'utf8');
      const src = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments, JSDoc included
        .replace(/^[ 	]*\/\/.*$/gm, '');    // whole-line // comments
      const frames = src.match(/<iframe[\s\S]*?\/>/g) ?? [];
      expect(frames.length, `${rel} has no iframe any more`).toBeGreaterThan(0);
      for (const frame of frames) {
        // P0-268 — the second defect found in this gate. `toContain('srcDoc')`
        // passes for `src={srcDoc}`, the very regression it is written to
        // catch, because the variable name carries the substring. Checked on
        // the attribute now, in both directions.
        expect(frame, `${rel}: iframe has no srcDoc= attribute`).toMatch(/\ssrcDoc\s*=/);
        expect(
          frame,
          `${rel} renders a src= iframe, which frame-src 'none' blocks`,
        ).not.toMatch(/[\s{]src\s*=/);
      }
    }
  });

  it('the document the panel points at records what the control costs', () => {
    // RE-AIMED, FINISH.md P0-2360. This used to read `audit/V2_ELECTRON.md`,
    // entry 3 of check-private-material.mjs's KEEP-PRIVATE manifest (P0-279),
    // which is in no clone — so one gate of this repository required that file
    // to be absent while this case required it present, and the fresh-clone
    // gate release.yml:264 blocks every installer on could pass on no commit.
    //
    // The document is not NAMED here any more: it is read out of the citation
    // the panel itself carries, and asserted to resolve AND to be publishable.
    // A citation into private material now fails on the machine where that file
    // exists, not only on the clone where it does not.
    //
    // WHAT IS NO LONGER GATED: the audit's own PASSED-CHECKS row for
    // `frame-src 'none'`. That is a claim about a private document and belongs
    // to P0-279's disposition of the corpus. The claim it protected — that a
    // control which removes a feature says so — is asked of the published
    // acceptance here, and the panel's own rendered statement is asserted by
    // the cases above.
    const doc = citedDocument(panelCostComment(), "the panel's frame-src comment", 'p0-249');
    expect(doc.text).toContain("### `frame-src 'none'` — what the control costs");
    expect(doc.text).toContain('P0-249');
    expect(doc.text, `${doc.rel} records the control but not its cost`).toMatch(
      /removes a feature/i,
    );
    expect(
      doc.text,
      'the measured bound — exactly one feature, because srcdoc frames are unaffected — is ' +
        'what keeps this a stated cost rather than a blanket one',
    ).toMatch(/Exactly one feature is removed/);
  });
});
