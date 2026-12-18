// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// FINISH.md P0-310 — "two gallery defects that only a rendered measurement
// finds", plus a phantom dependency.
//
// 50E found all three by sweeping and could not fix them in its lane. Each one
// is invisible to the tool you would reach for first:
//
//  (i)   PHANTOM DEPENDENCY. `mermaid` is imported by renderer source and was
//        declared ONLY in `packages/markdown-renderer/package.json`. It
//        resolves today because npm hoists it to the workspace root, and it
//        breaks on a different install layout — which is a class that bites a
//        stranger doing a fresh clone and nobody who already has the tree.
//        `tsc` cannot see it and neither can any test that imports the module
//        successfully, because on THIS machine it does import successfully.
//
//  (ii)  A SAVE FAILURE RENDERED SQUEEZED INTO THE CARD. `downloadError` and
//        `downloadNotice` were `<p>` children of a `flex items-center` row, so
//        they laid out as a fourth flex COLUMN beside the icon, the filename
//        and the download button instead of as a line beneath them. The message
//        is technically present and practically unreadable — which is the
//        failure mode P3-494 names: the product knows, and the reader does not.
//        The imagegen twin had already been corrected; this one was missed.
//
//  (iii) A CLICK IN THE FIRST TICK BUILDS A RELATIVE URL. The card held the
//        backend origin in React state, filled by an effect, and `handleClick`
//        read that state. A click before the effect resolves produces
//        `${''}${file.url}` — which under the packaged `app://` origin resolves
//        to the SHELL, not the backend, and the preview opens on nothing.
//        Every render test that clicks after `await waitFor` passes.
// ---------------------------------------------------------------------------

const BACKEND = 'http://127.0.0.1:8787';

// Deliberately NEVER auto-resolved. The whole subject of (iii) is what the card
// does while this promise is still PENDING, and a mock that resolves on the
// first microtask is a mock that cannot see the defect -- every render test
// that clicks after an `await` passes against the broken code.
const pending: Array<(v: string) => void> = [];

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => BACKEND,
    getBackendUrlAsync: vi.fn(
      () => new Promise<string>((res) => { pending.push(res); }),
    ),
    apiFetch: vi.fn(async () => {
      throw new Error('apiFetch is not stubbed in this test; it must not reach the network');
    }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw is not stubbed in this test; it must not reach the network');
    }),
  };
});

const downloadCalls: unknown[] = [];
vi.mock('@/lib/download-file', () => ({
  downloadFromBackend: vi.fn(async (args: unknown) => {
    downloadCalls.push(args);
    throw new Error('the disk is full');
  }),
}));

import { ContentPanelFilesGallery } from '../content-panel-files-gallery';
import { useConversationStore } from '@/stores/conversationStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';

const FILE = {
  file_id: 'file_abc',
  filename: 'quarterly-report.docx',
  mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size_bytes: 40_960,
  url: '/v1/files/file_abc',
};

function seedOneFile() {
  useConversationStore.setState({
    messages: [
      {
        id: 'm1',
        conversation_id: 'c1',
        parent_id: null,
        active_child_id: null,
        role: 'assistant',
        content: { type: 'text', text: 'Here is the report.' },
        created_at: new Date().toISOString(),
        status: 'delivered',
        metadata: { codegen: { files: [FILE] } },
      },
    ] as never,
    activeConversationId: 'c1',
  });
}

const opened: Array<[string, Record<string, unknown>]> = [];

/** Let the origin arrive, but only AFTER the interaction under test. */
async function deliverOrigin() {
  await waitFor(() => expect(pending.length).toBeGreaterThan(0));
  for (const res of pending.splice(0)) res(BACKEND);
}

beforeEach(() => {
  vi.clearAllMocks();
  pending.length = 0;
  downloadCalls.length = 0;
  opened.length = 0;
  seedOneFile();
  useContentPanelStore.setState({
    open: ((kind: string, data: Record<string, unknown>) => {
      opened.push([kind, data]);
    }) as never,
  });
});

afterEach(() => {
  useConversationStore.setState({ messages: [] });
});

describe('P0-310 — the gallery card, measured as rendered', () => {
  // (iii) THE RACE. Click on the very first tick, before the origin resolves.
  it('does not build a relative preview URL when clicked before the origin resolves', async () => {
    render(<ContentPanelFilesGallery />);

    // No await before the click: this is the first tick, which is exactly when
    // a user who already had the panel open clicks. The origin is delivered
    // AFTERWARDS -- the old card had already read '' out of state by then.
    fireEvent.click(screen.getByLabelText(`Preview ${FILE.filename}`));
    await deliverOrigin();

    await waitFor(() => expect(opened.length).toBe(1));
    const [, data] = opened[0];
    expect(
      data.url,
      `the preview opened on '${String(data.url)}'. A relative URL resolves against ` +
        `the SHELL origin under the packaged app:// scheme, not the backend, so the ` +
        `preview opens on nothing. Resolve the origin in the handler, the way the ` +
        `imagegen gallery does, rather than reading it out of React state that may ` +
        `not be filled yet.`,
    ).toBe(`${BACKEND}${FILE.url}`);
  });

  it('still opens the right file once the origin is already known', async () => {
    render(<ContentPanelFilesGallery />);

    fireEvent.click(screen.getByLabelText(`Preview ${FILE.filename}`));
    await deliverOrigin();
    await waitFor(() => expect(opened.length).toBe(1));
    expect(opened[0][0]).toBe('file');
    expect((opened[0][1] as { fileId: string }).fileId).toBe(FILE.file_id);
  });

  // (ii) THE LAYOUT. A save failure must render BENEATH the card row, not as a
  // fourth column inside it.
  it('renders a save failure on its own line, not squeezed into the card row', async () => {
    render(<ContentPanelFilesGallery />);

    fireEvent.click(screen.getByLabelText(`Download ${FILE.filename}`));
    await deliverOrigin();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('full');

    // The defect, stated structurally: the message's parent must not be the
    // `flex items-center` row that lays the icon, the name and the button out
    // side by side.
    const parent = alert.parentElement!;
    const cls = parent.className;
    expect(
      /\bflex\b/.test(cls) && /\bitems-center\b/.test(cls),
      `the save failure is a child of '${cls}'. A 'flex items-center' row lays it ` +
        `out as another COLUMN beside the icon and the download button, which is ` +
        `how an error message ends up technically present and practically ` +
        `unreadable.`,
    ).toBe(false);
  });

  it('does not open the preview when the download button is pressed', async () => {
    render(<ContentPanelFilesGallery />);
    fireEvent.click(screen.getByLabelText(`Download ${FILE.filename}`));
    await deliverOrigin();
    await waitFor(() => expect(downloadCalls.length).toBe(1));
    // stopPropagation is load-bearing and easy to lose in a refactor.
    expect(opened.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// (i) THE PHANTOM DEPENDENCY.
//
// A test that merely imports the module cannot find this: on this machine it
// resolves. The claim is about the MANIFEST — whether a fresh clone with a
// different hoisting layout would find it — so the manifest is what is read.
// ---------------------------------------------------------------------------
describe('P0-310 — a dependency is declared where it is imported', () => {
  // __tests__ -> components -> chat -> features -> src -> desktop -> apps -> rigrun-desktop
  const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', '..');

  it('declares mermaid in the manifest of the package that imports it', () => {
    const appPkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declared = { ...appPkg.dependencies, ...appPkg.devDependencies };

    expect(
      declared.mermaid,
      'apps/desktop imports `mermaid` (content-panel-artifact.tsx, artifactStore.ts) ' +
        'and the renderer manifest does not declare it. It resolves today only because ' +
        'npm hoisted packages/markdown-renderer\'s copy to the workspace root — a ' +
        'different install layout, which is what a stranger cloning this repo gets, ' +
        'does not.',
    ).toBeDefined();

    // And it must not drift from the version the workspace that also uses it
    // pins, because two manifests naming one package is only safe while they
    // agree.
    const mdPkg = JSON.parse(
      readFileSync(path.join(ROOT, 'packages', 'markdown-renderer', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(declared.mermaid).toBe(mdPkg.dependencies?.mermaid);
  });
});
