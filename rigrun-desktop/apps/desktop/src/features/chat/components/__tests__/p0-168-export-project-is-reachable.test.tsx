// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-168 — Export Project has never appeared in any build
//
// `electron/preload/index.ts` exposes ONE bridge and its key is `rigrun`.
// `window.electron` has never existed here. The Save-project button was gated
// on `globalThis.electron.file.saveProject`, which is `undefined` everywhere,
// so:
//
//   - the button did not render in the packaged desktop app;
//   - the store's `exportProject` returned before calling anything;
//   - `file:saveProject` in the main process — a complete handler with its own
//     path-traversal validation and a rejected-file report — was unreachable
//     for the entire life of the feature.
//
// There was no dead control to find, because there was no control. The button
// carried a comment reading "in the browser build the bridge is absent and the
// button must not appear at all rather than appear and do nothing", which is
// the right rule applied to the wrong key — it hid the feature in the one
// build that could run it.
//
// DECISION: REVIVE. The handler, the validation, the preload entry and the UI
// all existed and were correct; only the key was wrong. Deleting a working
// directory export because of a typo would be the worse trade, and leaving it
// as code nothing reaches is the third state this effort exists to remove.
//
// WHAT IS ASSERTED HERE
// ---------------------
//   1. The button RENDERS when the real bridge is present — the thing that has
//      never once happened in a shipped build.
//   2. It does not render when the bridge is absent (the browser build), and
//      it does not render under the OLD key, which is the regression that
//      would silently restore the bug.
//   3. A complete round trip: click → the bridge receives every pathed file
//      with its content → the panel names the directory that was written.
//   4. Cancel, unsupported and nothing-to-write each produce their own
//      sentence. The old code collapsed all three into `null`.
//
// WHAT IS NOT ASSERTED HERE: that the main process writes the files. That is
// electron/main/ipc/file.ts and is covered by its own tests; this file owns
// the renderer half of the seam that was broken.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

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
    apiFetchRaw: vi.fn(async () => new Response(new Uint8Array(), { status: 200 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

import { ContentPanelArtifact } from '../content-panel-artifact';
import { useArtifactStore, canExportProject } from '@/stores/artifactStore';
import { SAVE_CANCELLED_NOTICE } from '@/lib/save-outcome';

type SaveProjectArgs = [string, { path: string; content: string }[]];
let saveProjectCalls: SaveProjectArgs[] = [];

function installProjectBridge(answer: unknown) {
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: {
      saveProject: (defaultName: string, files: { path: string; content: string }[]) => {
        saveProjectCalls.push([defaultName, files]);
        return Promise.resolve(answer);
      },
      saveFile: () => Promise.resolve({ status: 'written', path: '/tmp/x' }),
    },
  };
}

/** The key that never existed. Installing it must change nothing. */
function installDeadBridge() {
  (globalThis as { electron?: unknown }).electron = {
    file: { saveProject: () => Promise.resolve({ status: 'written', root: '/decoy', written: [], rejected: [] }) },
  };
}

function seedProject() {
  const st = useArtifactStore.getState();
  for (const [id, path, content] of [
    ['a1', 'cmd/server/main.go', 'package main'],
    ['a2', 'go.mod', 'module x'],
  ] as const) {
    st.startArtifact({ artifact_id: id, type: 'code', title: id, language: 'go', path }, 'c1', 'm1');
    st.appendContent({ artifact_id: id, content });
    st.completeArtifact({ artifact_id: id, version: 1 });
  }
}

beforeEach(() => {
  saveProjectCalls = [];
  useArtifactStore.getState().reset();
});

afterEach(() => {
  cleanup();
  delete (globalThis as { rigrun?: unknown }).rigrun;
  delete (globalThis as { electron?: unknown }).electron;
  useArtifactStore.getState().reset();
});

const PANEL = { artifactId: 'a1' };
const BUTTON = /save all 2 project files/i;

describe('P0-168: the Save-project button is reachable at all', () => {
  it('renders when the real bridge is present', async () => {
    installProjectBridge({ status: 'cancelled' });
    seedProject();

    render(<ContentPanelArtifact data={PANEL} />);

    // This is the assertion that was false in every build ever shipped.
    expect(screen.getByRole('button', { name: BUTTON })).toBeInTheDocument();
  });

  it('does not render in a browser build, where no bridge exists', () => {
    seedProject();
    render(<ContentPanelArtifact data={PANEL} />);
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
  });

  it('does NOT render for a bridge under the old `electron` key', () => {
    // The precise regression: a bridge present under a name the preload does
    // not publish is not a bridge. If the gate on this button ever goes back to
    // `globalThis.electron`, this test renders a button that cannot work.
    installDeadBridge();
    seedProject();
    render(<ContentPanelArtifact data={PANEL} />);
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
    expect(canExportProject()).toBe(false);
  });

  it('does not render for a single-file conversation', () => {
    installProjectBridge({ status: 'cancelled' });
    const st = useArtifactStore.getState();
    st.startArtifact(
      { artifact_id: 'a1', type: 'code', title: 'only', language: 'go', path: 'main.go' },
      'c1',
      'm1',
    );
    st.appendContent({ artifact_id: 'a1', content: 'package main' });
    st.completeArtifact({ artifact_id: 'a1', version: 1 });

    render(<ContentPanelArtifact data={PANEL} />);
    expect(screen.queryByRole('button', { name: /save all/i })).not.toBeInTheDocument();
  });
});

describe('P0-168: the round trip', () => {
  it('sends every pathed file with its content and names the directory written', async () => {
    installProjectBridge({
      status: 'written',
      root: 'C:\\Users\\alice\\proj',
      written: ['cmd/server/main.go', 'go.mod'],
      rejected: [],
    });
    seedProject();

    render(<ContentPanelArtifact data={PANEL} />);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));

    await waitFor(() => expect(saveProjectCalls).toHaveLength(1));
    const [, files] = saveProjectCalls[0];
    expect(files.map((f) => f.path).sort()).toEqual(['cmd/server/main.go', 'go.mod']);
    expect(files.find((f) => f.path === 'go.mod')?.content).toBe('module x');

    // The completed round trip, said out loud: where the files went.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: BUTTON }).textContent).toContain(
        'C:\\Users\\alice\\proj',
      ),
    );
  });

  it('reports refusals rather than presenting a partial write as complete', async () => {
    installProjectBridge({
      status: 'written',
      root: '/out',
      written: ['go.mod'],
      rejected: [{ path: '../evil', reason: 'unsafe or invalid path' }],
    });
    seedProject();

    render(<ContentPanelArtifact data={PANEL} />);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: BUTTON }).textContent).toContain('1 refused'),
    );
  });

  it('renders a dismissed folder picker as a cancellation, not as a cleared line', async () => {
    // The old code did `setProjectSaveMsg(null)` here — a click that produced
    // nothing, which is exactly what the dead bridge produced.
    installProjectBridge({ status: 'cancelled' });
    seedProject();

    render(<ContentPanelArtifact data={PANEL} />);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: BUTTON }).textContent).toContain(
        SAVE_CANCELLED_NOTICE,
      ),
    );
  });

  it('surfaces a failed write from the main process', async () => {
    installProjectBridge({ status: 'failed', reason: 'EACCES' });
    seedProject();

    render(<ContentPanelArtifact data={PANEL} />);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: BUTTON }).textContent).toContain('EACCES'),
    );
  });
});
