// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-119 -- the five questions a privacy-motivated user asks,
// answered from the UI alone.
//
// The finding was a scorecard, and three of five came back No. The one that
// made the others unanswerable was WHERE: a grep for `.rigrun`, "data dir" and
// "reveal in" across the whole settings tree returned ZERO user-facing hits, on
// a product whose central pitch is that the data stays on your machine. The app
// knew the path throughout -- electron/main/backend-process.ts hands it to the
// server it spawns -- and never showed it to the person who owns it.
//
// These tests are the ones that go red if the section is removed or turned back
// into a hardcoded guess. They render the REAL tab and drive the REAL IPC
// surface; asserting that a string exists in the source would pass for a
// component that never mounts it.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

import { SettingsPrivacyTab } from '../settings-privacy-tab';

type DataDirInfo = { path: string; redirected: boolean; envVar: string };

function installRigrun(overrides: {
  getDataDir?: () => Promise<DataDirInfo>;
  openDataDir?: () => Promise<{ ok: boolean; error: string | null }>;
}) {
  (window as unknown as { rigrun?: unknown }).rigrun = {
    file: {
      getDataDir:
        overrides.getDataDir ??
        (() =>
          Promise.resolve({
            path: 'C:\Users\test\.rigrun',
            redirected: false,
            envVar: 'RIGRUN_DATA_DIR',
          })),
      openDataDir: overrides.openDataDir ?? (() => Promise.resolve({ ok: true, error: null })),
    },
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete (window as unknown as { rigrun?: unknown }).rigrun;
});

describe('P3-119: "where is my data kept?" is answerable from the Privacy tab', () => {
  it('shows the real path the main process resolves, not a path the renderer guessed', async () => {
    installRigrun({
      getDataDir: () =>
        Promise.resolve({ path: '/srv/profiles/alice/.rigrun', redirected: false, envVar: 'RIGRUN_DATA_DIR' }),
    });

    render(<SettingsPrivacyTab />);

    // The exact string the IPC returned. A renderer that computed
    // `join(homedir(), '.rigrun')` for itself would show something else on a
    // profile that was redirected, and would be confidently wrong.
    const path = await screen.findByTestId('data-dir-path');
    expect(path.textContent).toBe('/srv/profiles/alice/.rigrun');
  });

  it('opens the folder through the argument-less IPC when the button is pressed', async () => {
    const openDataDir = vi.fn(() => Promise.resolve({ ok: true, error: null }));
    installRigrun({ openDataDir });

    render(<SettingsPrivacyTab />);
    fireEvent.click(await screen.findByTestId('open-data-dir-button'));

    // No argument. The main process computes the only directory it will open,
    // so there is no path for a compromised renderer to traverse with -- a
    // stronger property than the allow-list `file:showInFolder` needs.
    await waitFor(() => expect(openDataDir).toHaveBeenCalledTimes(1));
    expect(openDataDir.mock.calls[0]).toHaveLength(0);
  });

  it('reports a refused open instead of swallowing it', async () => {
    installRigrun({
      // shell.openPath reports refusal in its RETURN VALUE. A caller that only
      // wrapped this in try/catch would show a click that did nothing and no
      // reason, which on this panel reads as "the app is hiding the folder".
      openDataDir: () => Promise.resolve({ ok: false, error: 'no such directory' }),
    });

    render(<SettingsPrivacyTab />);
    fireEvent.click(await screen.findByTestId('open-data-dir-button'));

    const err = await screen.findByTestId('data-dir-open-error');
    expect(err.textContent).toContain('no such directory');
  });

  it('says a redirected run is a different profile rather than presenting it as the answer', async () => {
    installRigrun({
      getDataDir: () =>
        Promise.resolve({ path: '/tmp/scratch-profile', redirected: true, envVar: 'RIGRUN_DATA_DIR' }),
    });

    render(<SettingsPrivacyTab />);

    const note = await screen.findByTestId('data-dir-redirected');
    expect(note.textContent).toContain('RIGRUN_DATA_DIR');
  });

  it('does not invent a path when there is no desktop shell to ask', async () => {
    // Browser build: window.rigrun is absent. NO FALLBACK -- the panel must not
    // print `~/.rigrun` on the strength of a guess.
    render(<SettingsPrivacyTab />);

    await waitFor(() =>
      expect(screen.queryByTestId('open-data-dir-button')).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId('data-dir-path')).not.toBeInTheDocument();
  });

  it('answers "can I delete it?" on the tab where it is asked', async () => {
    installRigrun({});
    render(<SettingsPrivacyTab />);

    // The CONTROL stays in Account -> Danger Zone; two destructive buttons for
    // one action is worse than a pointer to the one that exists. What the
    // Privacy tab owes the reader is that the pointer is here, and that neither
    // the button nor the app removes the folder itself.
    const rows = await screen.findAllByText(/Danger Zone/);
    expect(rows.length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Nothing in this app deletes the folder above/),
    ).toBeInTheDocument();
  });
});
