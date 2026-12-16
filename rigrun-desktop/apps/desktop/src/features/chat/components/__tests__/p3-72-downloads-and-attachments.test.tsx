// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-72 (3) and (4)
//
// (3) Download buttons silently did nothing in Electron. Four sites set an
//     <a>'s href to an ABSOLUTE backend URL and clicked it. Cross-origin
//     `<a download>` is a NAVIGATION, not a download, so it reached
//     `will-navigate`, which allows `app:` and the dev-server host only; the
//     external fallback requires `https:`, and a packaged backend is
//     `http://localhost:8787`. The click ended as a `log.warn` in the main
//     process. Nothing downloaded and nothing was said.
//
//     The observable property that separates the two implementations: the
//     fixed one FETCHES THE BYTES first. The broken one never issued a
//     request at all -- it just built an anchor. So asserting that a request
//     happens, to the right URL, is what fails on the old code.
//
// (4) The signature-rejection filter matched on FILENAME. Two attachments
//     called screenshot.png, one bad, and both vanished -- including the good
//     one, whose preview URL was revoked out from under it.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

const requested: string[] = [];
let respondWith: () => Response = () =>
  new Response(new Uint8Array([1, 2, 3]), { status: 200 });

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
      requested.push(`${opts?.baseUrl ?? 'http://localhost:8787/api/v1'}${path}`);
      return respondWith();
    }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

import { ContentPanelFile } from '../content-panel-file';
import { useAttachmentStore } from '../../stores/attachmentStore';

const FILE_DATA = {
  fileId: 'f1',
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 1024,
  url: 'http://localhost:8787/v1/files/f1',
};

// FINISH.md P0-3023. A file type NO preview pre-fetches.
//
// The property this block is about is that clicking Download issues a
// REQUEST -- that is what separates the fix from the <a download> that was
// silently a navigation. P0-3023 then made the PDF panel hand its already-
// fetched bytes to the writer, so on a PDF the correct behaviour is now
// ZERO requests at the click, and asserting one there would be asserting
// the double fetch. The guarantee is unchanged for every file the renderer
// does not already hold, which is what this fixture is: the panel renders
// `unsupported` for a zip and fetches nothing on mount.
const UNPREVIEWED_FILE = {
  fileId: 'f2',
  filename: 'archive.zip',
  mimeType: 'application/zip',
  sizeBytes: 1024,
  url: 'http://localhost:8787/v1/files/f2',
};

/** Alerts the DOWNLOAD raised, excluding the preview's own. */
function downloadAlerts() {
  return screen
    .queryAllByRole('alert')
    .filter((el) => el.closest('[data-pdf-preview]') === null);
}

beforeEach(() => {
  requested.length = 0;
  respondWith = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  // jsdom does not implement these; the helper uses both.
  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:stub', writable: true });
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => {}, writable: true });
  }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('P3-72 (3): a download actually fetches the file', () => {
  it('requests the bytes when Download is clicked', async () => {
    // P0-3023: a file the renderer does NOT already hold. See the fixture.
    render(<ContentPanelFile data={UNPREVIEWED_FILE} />);

    // Nothing is fetched on mount for this type, so the log is the click's.
    expect(requested).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    // Pre-fix this array stayed empty: the old handler built an <a> and
    // clicked it, which in Electron was a navigation the main process
    // silently blocked.
    await waitFor(() => {
      expect(requested).toHaveLength(1);
    });
    expect(requested[0]).toBe('http://localhost:8787/v1/files/f2');
  });

  it('says why not when the fetch fails, instead of going quiet', async () => {
    respondWith = () => new Response('nope', { status: 404 });

    render(<ContentPanelFile data={FILE_DATA} />);

    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    // P0-3023: the PREVIEW now also reports the 404 in its own region
    // (before that row it swallowed the status and handed the error body
    // to pdf.js, which complained about PDF structure instead). Two honest
    // alerts, so this one is selected by ancestry rather than by being the
    // only one -- the same filter the success case below uses.
    await waitFor(() => expect(downloadAlerts().length).toBeGreaterThan(0));
    expect(downloadAlerts()[0]?.textContent).toContain('404');
  });

  it('shows no error when the download succeeds', async () => {
    render(<ContentPanelFile data={UNPREVIEWED_FILE} />);

    fireEvent.click(screen.getByRole('button', { name: /download/i }));

    await waitFor(() => expect(requested).toHaveLength(1));
    // P0-271: the preview raises its OWN role="alert" when the bytes are not
    // a readable PDF. That is correct and it is not a download failure, so
    // the DOWNLOAD's alerts are the subject. Filtered by ancestry rather
    // than by text, so a real download error still fails this.
    await waitFor(() => expect(downloadAlerts()).toEqual([]));
  });
});

// ---------------------------------------------------------------------------
// (4) — the rejection filter
// ---------------------------------------------------------------------------

function bytes(header: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(16);
  new Uint8Array(buf).set(header);
  return buf;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MZ = [0x4d, 0x5a, 0x90, 0x00];

describe('P3-72 (4): a rejected attachment does not take its namesake with it', () => {
  beforeEach(() => {
    useAttachmentStore.getState().clearAll();
  });

  it('removes only the file that failed, not everything sharing its name', async () => {
    const good = new File([bytes(PNG)], 'screenshot.png', { type: 'image/png' });
    const bad = new File([bytes(MZ)], 'screenshot.png', { type: 'image/png' });

    await act(async () => {
      useAttachmentStore.getState().addFiles([good, bad]);
    });

    await waitFor(() => {
      const items = useAttachmentStore.getState().attachments;
      // Pre-fix: blockedNames was a Set of FILENAMES, so filtering removed
      // both and this length was 0.
      expect(items).toHaveLength(1);
    });

    const [survivor] = useAttachmentStore.getState().attachments;
    expect(survivor.name).toBe('screenshot.png');
    expect(survivor.file).toBe(good);
    expect(useAttachmentStore.getState().error).toContain('screenshot.png');
  });

  it('still removes the bad file when the names differ', async () => {
    const good = new File([bytes(PNG)], 'ok.png', { type: 'image/png' });
    const bad = new File([bytes(MZ)], 'evil.png', { type: 'image/png' });

    await act(async () => {
      useAttachmentStore.getState().addFiles([good, bad]);
    });

    await waitFor(() => {
      expect(useAttachmentStore.getState().attachments.map((a) => a.name)).toEqual(['ok.png']);
    });
  });

  it('marks the survivors as signature-checked, which is what send waits on', async () => {
    const good = new File([bytes(PNG)], 'ok.png', { type: 'image/png' });

    await act(async () => {
      useAttachmentStore.getState().addFiles([good]);
    });

    await waitFor(() => {
      const [item] = useAttachmentStore.getState().attachments;
      // Pre-fix there was nothing to wait on at all: the check ran detached
      // and left no trace, so Enter could upload a file the gate had not
      // finished reading.
      expect(item.signatureChecked).toBe(true);
    });
  });
});
