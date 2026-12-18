// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-316(1) — a whitelist that turned into a hard IPC failure.
//
// `isAllowedShowPath` built its allow-list with five bare `app.getPath()`
// calls. `getPath` THROWS for a name the platform cannot resolve, and there are
// ordinary profiles where it does: no Downloads folder, a redirected Windows
// shell folder, a roaming or locked-down profile, a headless Linux session with
// no XDG user dirs. One throw took out the whole expression, escaped the
// function, escaped the handler, and made `file:showInFolder` REJECT.
//
// That is the wrong direction for a guard. A whitelist that cannot enumerate
// itself has learned nothing about the path it was asked to judge, so the
// answer is "no" — a decline the caller already handles — not an exception the
// caller does not expect. The renderer's Reveal button should quietly do
// nothing on such a profile, not surface an IPC error that looks like a broken
// app.
//
// The tests below drive `app.getPath` to throw in the two shapes that matter:
// one folder missing (the allow-list narrows, everything else still works) and
// every folder missing (everything is refused, and nothing throws).
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';

/** What `app.getPath(name)` should do this test. Reassigned per case. */
let getPath: (name: string) => string = () => '/tmp';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
  // Indirect through the mutable binding so each test picks its own behaviour.
  app: { getPath: (name: string) => getPath(name) },
}));

const warnings: string[] = [];
vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: (msg: string) => {
      warnings.push(String(msg));
    },
    error: vi.fn(),
  },
}));
vi.mock('../ipc/security', () => ({ assertTrustedSender: vi.fn() }));

import { isAllowedShowPath } from '../ipc/file';

/** A profile where every folder resolves, under one parent for easy assertions. */
const HOME = path.resolve('/home/alice');
const FOLDERS: Record<string, string> = {
  downloads: path.join(HOME, 'Downloads'),
  documents: path.join(HOME, 'Documents'),
  desktop: path.join(HOME, 'Desktop'),
  temp: path.resolve('/tmp'),
  userData: path.join(HOME, '.config/RigRun'),
};

beforeEach(() => {
  warnings.length = 0;
  getPath = (name) => {
    const dir = FOLDERS[name];
    if (!dir) throw new Error(`Unable to resolve "${name}"`);
    return dir;
  };
});

describe('P3-316: isAllowedShowPath refuses rather than throwing', () => {
  it('still admits a file in an allowed folder on a normal profile', () => {
    expect(isAllowedShowPath(path.join(FOLDERS.downloads, 'export.json'))).toBe(true);
    expect(isAllowedShowPath(path.join(FOLDERS.documents, 'a', 'b.md'))).toBe(true);
  });

  it('still refuses a file outside every allowed folder', () => {
    expect(isAllowedShowPath(path.resolve('/etc/shadow'))).toBe(false);
    // Prefix-sharing is not containment: "…/Downloads-evil" is not "…/Downloads".
    expect(isAllowedShowPath(`${FOLDERS.downloads}-evil/x.txt`)).toBe(false);
  });

  it('a profile with no Desktop refuses that path instead of throwing', () => {
    const desktopFile = path.join(FOLDERS.desktop, 'notes.txt');
    getPath = (name) => {
      if (name === 'desktop') throw new Error('Unable to resolve the "desktop" directory');
      const dir = FOLDERS[name];
      if (!dir) throw new Error(`Unable to resolve "${name}"`);
      return dir;
    };

    // FALSIFICATION: with the bare `app.getPath` calls restored, this line
    // THROWS and the test fails on the exception rather than on the value.
    expect(() => isAllowedShowPath(desktopFile)).not.toThrow();
    expect(isAllowedShowPath(desktopFile)).toBe(false);

    // The narrowing is announced, not swallowed — a Reveal button that starts
    // declining has to be explicable from the log.
    expect(warnings.some((w) => /desktop/.test(w))).toBe(true);

    // And the folders that DO resolve still work: one missing entry narrows the
    // allow-list, it does not disable the guard.
    expect(isAllowedShowPath(path.join(FOLDERS.downloads, 'export.json'))).toBe(true);
  });

  it('a profile where NOTHING resolves refuses everything, loudly, without throwing', () => {
    getPath = (name) => {
      throw new Error(`Unable to resolve "${name}"`);
    };

    expect(() => isAllowedShowPath(path.join(FOLDERS.downloads, 'x.json'))).not.toThrow();
    expect(isAllowedShowPath(path.join(FOLDERS.downloads, 'x.json'))).toBe(false);
    expect(isAllowedShowPath(path.resolve('/etc/shadow'))).toBe(false);

    // Refusing everything is correct here and must not be silent.
    expect(warnings.some((w) => /NONE of the user-facing directories/.test(w))).toBe(true);
  });

  it('a path that cannot be resolved at all is refused, not thrown over', () => {
    // Node's path.resolve rejects a non-string; the guard must answer "no".
    expect(() => isAllowedShowPath(undefined as unknown as string)).not.toThrow();
    expect(isAllowedShowPath(undefined as unknown as string)).toBe(false);
  });
});
