// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-167 — the six remaining places that wrote nothing
//
// P0-160 fixed conversation export and left a list of its neighbours. All of
// them used `URL.createObjectURL` + `<a download>` + `click()`, which on the
// packaged renderer's `app://` origin starts no download, fires no
// `will-download`, throws nothing and writes nothing:
//
//   lib/download-file.ts                downloadFromBackend() — 4 call sites
//   stores/artifactStore.ts             exportArtifact() — 3 formats
//   content-panel-code.tsx              code download
//   content-panel-report.tsx            PDF + Office downloads
//   settings-privacy-tab.tsx            "export all my data"
//
// THE TEST THAT CANNOT WORK, AND WHY
// ----------------------------------
// The obvious test — spy on `document.createElement('a')` and assert a click —
// is the one this repo already had, in artifactStore.test.ts. It passed for
// the entire life of the bug, because building an anchor and clicking it is
// exactly what the broken code did. Asserting the broken mechanism ran is not
// asserting a file exists.
//
// So the property asserted here is: THE BYTES REACH THE SHELL'S WRITER. Each
// test installs `rigrun.file.saveFile` — the real bridge name, pinned
// separately against the preload by lib/__tests__/bridge-keys-are-real.test.ts
// — and asserts it was called. Reverting any call site to the anchor leaves
// that recorder empty, and the assertion fails.
//
// The second property is that CANCEL IS ITS OWN ANSWER. `{status:'cancelled'}`
// must reach the screen as text. A call site that renders nothing on cancel is
// indistinguishable, to the person looking at it, from the no-op being fixed.
//
// SAFETY: `fetch` is replaced with a recorder that THROWS. A live backend may
// be listening on :8787 and no test here may touch it. A stub that returned a
// fake success would also hide a call site that still reaches the network by
// the old path, so throwing is both the safe choice and the strict one — the
// download tests assert on the request the recorder captured, not on a reply.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// --- the network, disarmed ---------------------------------------------------

const wire: string[] = [];

/** Records the URL and refuses. Never a fake success. */
function recordAndThrow(input: RequestInfo | URL): never {
  wire.push(String(input instanceof Request ? input.url : input));
  throw new Error('NETWORK BLOCKED IN TEST');
}

const apiRequests: string[] = [];
let apiBytes = new Uint8Array([1, 2, 3]);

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
    apiFetchRaw: vi.fn(async (path: string, opts?: { baseUrl?: string }) => {
      apiRequests.push(`${opts?.baseUrl ?? 'http://localhost:8787/api/v1'}${path}`);
      return new Response(apiBytes, { status: 200 });
    }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

import { ContentPanelFile } from '../content-panel-file';
import { ContentPanelCode } from '../content-panel-code';
import { useArtifactStore } from '@/stores/artifactStore';
import { saveBlob, ExportSaveUnsupportedError } from '@/lib/save-blob';
import { SAVE_CANCELLED_NOTICE } from '@/lib/save-outcome';

// --- the shell's writer, recorded --------------------------------------------

type BridgeCall = { filename: string; bytes: Uint8Array };
let bridgeCalls: BridgeCall[] = [];

/** Install `rigrun.file.saveFile` and choose what it answers. */
function installWriter(answer: 'written' | 'cancelled' | 'failed') {
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: {
      saveFile: (filename: string, bytes: Uint8Array) => {
        bridgeCalls.push({ filename, bytes });
        if (answer === 'written') {
          return Promise.resolve({ status: 'written', path: `C:\\Users\\alice\\Desktop\\${filename}` });
        }
        if (answer === 'cancelled') return Promise.resolve({ status: 'cancelled' });
        return Promise.resolve({ status: 'failed', reason: 'disk is full' });
      },
    },
  };
}

/** The packaged renderer's origin. Where `<a download>` writes nothing. */
function onCustomScheme() {
  Object.defineProperty(globalThis, 'location', {
    value: { protocol: 'app:', href: 'app://localhost/' },
    configurable: true,
    writable: true,
  });
}

let realLocation: PropertyDescriptor | undefined;
let anchorClicks: string[] = [];

beforeEach(() => {
  wire.length = 0;
  apiRequests.length = 0;
  apiBytes = new Uint8Array([1, 2, 3]);
  bridgeCalls = [];
  anchorClicks = [];
  realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  vi.stubGlobal('fetch', vi.fn(recordAndThrow));

  // Record any anchor click, so a call site that quietly went back to the old
  // mechanism is visible rather than merely failing the bridge assertion.
  const origCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = origCreate(tag);
    if (tag === 'a') {
      (el as HTMLAnchorElement).click = () => {
        anchorClicks.push((el as HTMLAnchorElement).download);
      };
    }
    return el;
  }) as typeof document.createElement);

  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:stub', writable: true });
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => {}, writable: true });
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { rigrun?: unknown }).rigrun;
  if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
  useArtifactStore.getState().reset();
});

const FILE_DATA = {
  fileId: 'f1',
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 1024,
  url: 'http://localhost:8787/v1/files/f1',
};

/**
 * Alerts raised by the DOWNLOAD, which is this file's subject.
 *
 * FINISH.md P0-271. The fixture is a PDF and the panel now previews one, so
 * two things it did not used to do happen on mount: it fetches the same bytes
 * (the same URL, so the request log cannot tell them apart) and, when those
 * bytes are not a readable PDF — four junk bytes here, on purpose, because
 * this file is about what reaches the WRITER — pdf.js refuses and the preview
 * renders its own `role="alert"`.
 *
 * That alert is correct product behaviour and it is not a download failure.
 * Filtering it by test id rather than widening the assertion keeps the cases
 * below able to fail: a download error still has to be absent, and a download
 * error still carries no `pdf-preview-error` id.
 */
function downloadAlerts(): HTMLElement[] {
  return screen
    .queryAllByRole('alert')
    .filter((el) => el.closest('[data-pdf-preview]') === null);
}

/**
 * The download's own status line.
 *
 * The preview's "Rendering the PDF..." indicator is also a `role="status"`,
 * correctly, so `findByRole('status')` started resolving to it -- a collision,
 * not a regression, and the repair is to ask for the one this file is about
 * rather than to take whichever element comes first. Harmless on the code and
 * artifact panels, which render no preview and so match everything.
 */
async function downloadStatus(): Promise<HTMLElement> {
  return waitFor(() => {
    const hit = screen
      .queryAllByRole('status')
      .find((el) => el.closest('[data-pdf-preview]') === null);
    if (!hit) throw new Error('no download status yet');
    return hit;
  });
}

// ---------------------------------------------------------------------------
// (1) downloadFromBackend — the four call sites' shared writer
// ---------------------------------------------------------------------------

describe('P0-167: downloadFromBackend hands the bytes to the shell, not to an anchor', () => {
  it('the fetched bytes arrive at rigrun.file.saveFile under the right name', async () => {
    installWriter('written');
    apiBytes = new Uint8Array([9, 8, 7, 6]);

    render(<ContentPanelFile data={FILE_DATA} />);
    // P0-271: the preview fetches the same URL on mount. P0-3023: and that
    // is now the ONLY fetch -- the click hands those bytes to the writer
    // instead of asking the backend for the identical file a second time.
    // So the log is checked rather than cleared, and its content is the
    // subject: exactly one request, before the click and not after it.
    await waitFor(() => expect(apiRequests).toEqual(['http://localhost:8787/v1/files/f1']));
    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('report.pdf');
    // The bytes the backend returned, not a placeholder: a writer called with
    // the wrong content is a different bug wearing the same green tick. This
    // is also what proves the held bytes are the SAME bytes -- a fix that
    // wrote an empty buffer to avoid the second fetch passes every other
    // assertion in this case.
    expect(Array.from(bridgeCalls[0].bytes)).toEqual([9, 8, 7, 6]);

    // FALSIFICATION: restore the `<a download>` and this stays empty.
    expect(anchorClicks).toEqual([]);

    // Still exactly one request, and it went through apiFetchRaw
    // (authenticated), never raw fetch -- nothing in this test may touch a
    // live :8787.
    expect(apiRequests).toEqual(['http://localhost:8787/v1/files/f1']);
    expect(wire).toEqual([]);
  });

  it('a dismissed save dialog is rendered as a cancellation, not as silence', async () => {
    installWriter('cancelled');

    render(<ContentPanelFile data={FILE_DATA} />);
    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    const status = await downloadStatus();
    expect(status.textContent).toBe(SAVE_CANCELLED_NOTICE);
    // Cancel is not an error and must not be announced as one.
    expect(downloadAlerts()).toEqual([]);
  });

  it('a write that failed is an alert carrying the writer’s reason', async () => {
    installWriter('failed');

    render(<ContentPanelFile data={FILE_DATA} />);
    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('disk is full');
  });

  it('a successful save names the path the shell wrote', async () => {
    installWriter('written');

    render(<ContentPanelFile data={FILE_DATA} />);
    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    const status = await downloadStatus();
    expect(status.textContent).toContain('report.pdf');
    expect(downloadAlerts()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (2) content-panel-code
// ---------------------------------------------------------------------------

describe('P0-167: the code panel writes through the shell', () => {
  const CODE = { code: 'package main\n', language: 'go', filename: 'main.go' };

  it('sends the code to rigrun.file.saveFile', async () => {
    installWriter('written');
    render(<ContentPanelCode data={CODE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(bridgeCalls).toHaveLength(1));
    expect(bridgeCalls[0].filename).toBe('main.go');
    expect(new TextDecoder().decode(bridgeCalls[0].bytes)).toBe('package main\n');
    expect(anchorClicks).toEqual([]);
  });

  it('says so when the dialog is dismissed', async () => {
    installWriter('cancelled');
    render(<ContentPanelCode data={CODE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));

    const status = await downloadStatus();
    expect(status.textContent).toBe(SAVE_CANCELLED_NOTICE);
  });
});

// ---------------------------------------------------------------------------
// (3) artifactStore.exportArtifact — the store that had no return value
// ---------------------------------------------------------------------------

describe('P0-167: exportArtifact reports what happened', () => {
  function seed(id: string, content: string, path?: string) {
    const st = useArtifactStore.getState();
    st.startArtifact({ artifact_id: id, type: 'code', title: 'T', language: 'go', path }, 'c1', 'm1');
    st.appendContent({ artifact_id: id, content });
    st.completeArtifact({ artifact_id: id, version: 1 });
  }

  it('writes through the shell instead of clicking an anchor', async () => {
    installWriter('written');
    seed('a1', 'package main', 'cmd/main.go');

    const outcome = await useArtifactStore.getState().exportArtifact('a1');

    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0].filename).toBe('cmd-main.go');
    expect(outcome.status).toBe('written');
    expect(anchorClicks).toEqual([]);
  });

  it('returns "cancelled" rather than a success the caller cannot question', async () => {
    installWriter('cancelled');
    seed('a2', 'x', 'x.go');
    await expect(useArtifactStore.getState().exportArtifact('a2')).resolves.toEqual({
      status: 'cancelled',
      path: null,
    });
  });

  it('rejects when there is nothing to export, instead of returning quietly', async () => {
    installWriter('written');
    // An artifact that was started but never received content.
    useArtifactStore
      .getState()
      .startArtifact({ artifact_id: 'a3', type: 'code', title: 'T' }, 'c1', 'm1');
    await expect(useArtifactStore.getState().exportArtifact('a3')).rejects.toThrow(/nothing to export/i);
    expect(bridgeCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (4) The origin that started all of this
// ---------------------------------------------------------------------------

describe('P0-167: on app:// with no bridge, a save refuses rather than doing nothing', () => {
  it('throws ExportSaveUnsupportedError instead of a silent anchor click', async () => {
    onCustomScheme();
    delete (globalThis as { rigrun?: unknown }).rigrun;

    await expect(saveBlob(new Blob(['x']), 'x.txt')).rejects.toBeInstanceOf(
      ExportSaveUnsupportedError,
    );
    expect(anchorClicks).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (5) The pattern itself is gone — a source gate
//
// A behavioural test covers the sites that exist today. This covers the next
// one somebody writes: the anchor-download idiom must not reappear in the
// renderer at all. It is the same class of gate as bridge-keys-are-real, for
// the same reason — six independent copies of one bug is what happens when the
// idiom is available.
// ---------------------------------------------------------------------------

describe('P0-167: no renderer source builds an <a download> to save a file', () => {
  it('the anchor-download idiom appears nowhere outside save-blob.ts', async () => {
    const fs = await import('node:fs');
    const nodePath = await import('node:path');
    // P0-203. The roots are DERIVED, and the root path is not counted.
    //
    // This used to be `nodePath.resolve(__dirname, '../../../../../../..')`
    // plus `for (const dir of ['apps/desktop/src', 'src'])`. Both halves were
    // defects. The first was written with six `..` where seven were needed, so
    // the scan walked zero files and passed — caught only by the mandatory
    // falsification pass. The second is what P0-203 found: `packages/` was not
    // in the array, so the three download buttons in
    // packages/markdown-renderer kept the broken idiom and this gate reported
    // clean over them. A hand-typed root list is a promise to remember, and it
    // has now been broken twice (the route census had the mirror problem).
    //
    // tools/source-roots.mjs derives the roots from package.json's
    // `workspaces` field and locates the repo by walking up for that field
    // rather than counting `..`. The `uncovered` assertion below is the part
    // the old array could not make about itself.
    const { REPO_ROOT: ROOT, rendererSourceRoots, uncoveredWorkspacePackages, workspacePackageDirs } =
      await import('../../../../../../../tools/source-roots.mjs');

    // save-blob.ts is the ONE place allowed to use it, and only on an http(s)
    // origin where it is the real platform download mechanism. It moved to
    // packages/shared by P0-203 so workspace packages can reach it.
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

    // THE FIX FOR THE GATE ITSELF. Every workspace package must be inside some
    // root. Pre-P0-203 this listed all six packages; today it must be empty,
    // and it goes non-empty the moment somebody adds a package the derivation
    // cannot see — instead of that package silently sitting outside the sweep.
    const uncovered: string[] = uncoveredWorkspacePackages(roots);
    expect(
      uncovered,
      `these workspace packages are outside every scan root, so this gate cannot see them: ` +
        `${uncovered.join(', ')}. That is exactly how packages/markdown-renderer kept three ` +
        `broken download buttons while this test reported clean.`,
    ).toEqual([]);

    // And the derivation actually found packages — an empty package list would
    // make the assertion above vacuously true.
    expect(workspacePackageDirs()).toContain('packages/markdown-renderer');
    expect(workspacePackageDirs()).toContain('packages/shared');

    // NOT VACUOUS. Without this the scan silently walked zero files (see the
    // ROOT note above) and reported clean while every call site was broken.
    expect(subjects.length).toBeGreaterThan(100);
    const subjectRel = subjects.map((f) => nodePath.relative(ROOT, f).split(nodePath.sep).join('/'));
    expect(subjectRel).toContain('packages/shared/src/save-blob.ts');
    expect(subjectRel).toContain('apps/desktop/src/features/sidebar/settings-privacy-tab.tsx');
    expect(subjectRel).toContain('apps/desktop/src/features/chat/components/content-panel-report.tsx');
    // The two files P0-203 converted. Naming them pins that the package tree is
    // genuinely being walked, not merely declared covered.
    expect(subjectRel).toContain('packages/markdown-renderer/src/components/CodeBlock.tsx');
    expect(subjectRel).toContain('packages/markdown-renderer/src/components/MermaidBlock.tsx');

    const offences: string[] = [];
    {
      for (const file of subjects) {
        const relPath = nodePath.relative(ROOT, file).split(nodePath.sep).join('/');
        if (ALLOWED.has(relPath)) continue;
        const text = fs
          .readFileSync(file, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, ' ')
          .replace(/^[ \t]*\/\/.*$/gm, ' ');
        // The idiom: something assigned to `.download` AND a `.click()`. Both
        // halves, so a `download` prop on a component is not a false positive.
        if (/\.\s*download\s*=/.test(text) && /\.\s*click\s*\(\s*\)/.test(text)) {
          offences.push(relPath);
        }
      }
    }

    // Pre-fix: download-file.ts, artifactStore.ts, content-panel-code.tsx,
    // content-panel-report.tsx, settings-privacy-tab.tsx. Pre-P0-203, and
    // invisible to this gate until the roots were derived:
    // packages/markdown-renderer's CodeBlock.tsx and MermaidBlock.tsx.
    expect(offences).toEqual([]);
  });
});
