// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1201 -- THE SAVE DIALOG OPENED AT THE PROCESS WORKING DIRECTORY,
 * AND THE PROCESS WORKING DIRECTORY WAS `C:\Windows\System32`.
 *
 * `dialog.showSaveDialog` was handed a BARE FILENAME as `defaultPath`. Windows
 * resolves a relative `defaultPath` against the process CWD, and a packaged
 * Electron app started from a shell, a shortcut, or the shell's own
 * `Run` verb inherits whatever CWD that shell had. The wave-57 packaged lane
 * measured the consequence directly: two files -- a 123,865-byte conversation
 * export and an 11-byte probe -- landed in `C:\Windows\System32`, and a second
 * dialog was enumerated as `Save As`, `Enabled: False`, sitting behind a
 * `Location is not available` message box. The handler answered
 * `{status:'written'}` with a System32 path, having shown the user nothing they
 * could act on.
 *
 * THE EXPORT CONTENT WAS CORRECT THROUGHOUT. This item is only about where the
 * dialog starts, which is why it has its own file rather than more cases in
 * save-file-outcome.test.ts: that file's subject is the outcome shape.
 *
 * WHY ONE HELPER AND NOT A PARAMETER PER CALL SITE. There are two save dialogs
 * in this handler module and they had the same defect. Giving each its own
 * directory argument is how the third one gets it wrong again, so both read
 * `defaultSaveDirectory()` and the ladder lives in exactly one place.
 *
 * FALSIFICATION. Passing `suggested` (or `defaultName`) straight through as
 * `defaultPath` -- the shipped code -- fails `opens inside a real user-facing
 * directory` for both channels. Making `defaultSaveDirectory()` return a
 * literal path instead of asking the platform fails `asks the platform, and
 * steps down when the platform refuses`. Dropping the basename reduction fails
 * `a traversal in the suggested name cannot aim the dialog`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Handler = (event: unknown, ...args: never[]) => unknown;

const handlers = new Map<string, Handler>();

/** Every options object either dialog was given. */
let saveDialogOptions: { defaultPath?: string }[] = [];
let openDialogOptions: { defaultPath?: string }[] = [];

/**
 * What `app.getPath(name)` does for each name. A function so a test can make
 * one name throw -- which is not hypothetical: FINISH.md P3-316(1) is the same
 * call throwing on a redirected or locked-down Windows profile, and that is
 * exactly the profile this item's `Location is not available` dialog came from.
 */
let getPathImpl: (name: string) => string = () => '';
const getPathCalls: string[] = [];

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      handlers.set(channel, fn);
    },
  },
  BrowserWindow: {
    fromWebContents: (wc: unknown) => (wc === 'trusted-wc' ? { id: 1 } : null),
  },
  dialog: {
    showSaveDialog: async (_win: unknown, options: { defaultPath?: string }) => {
      saveDialogOptions.push(options);
      return { canceled: true };
    },
    showOpenDialog: async (_win: unknown, options: { defaultPath?: string }) => {
      openDialogOptions.push(options);
      return { canceled: true, filePaths: [] };
    },
  },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  app: {
    getPath: (name: string) => {
      getPathCalls.push(name);
      return getPathImpl(name);
    },
  },
}));

const warnings: string[] = [];
vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    },
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));

import { registerFileHandlers, defaultSaveDirectory } from '../ipc/file';

const EVENT = { sender: 'trusted-wc' };

/** Real directories, so nothing here depends on a path that does not exist. */
const DOWNLOADS = mkdtempSync(path.join(tmpdir(), 'p01201-downloads-'));
const DOCUMENTS = mkdtempSync(path.join(tmpdir(), 'p01201-documents-'));
const HOME = mkdtempSync(path.join(tmpdir(), 'p01201-home-'));

function everyPathResolves(name: string): string {
  if (name === 'downloads') return DOWNLOADS;
  if (name === 'documents') return DOCUMENTS;
  if (name === 'home') return HOME;
  return path.join(tmpdir(), 'p01201-' + name);
}

function callSaveFile(filename: string, data: Uint8Array): Promise<unknown> {
  const handler = handlers.get('file:saveFile');
  if (!handler) throw new Error('file:saveFile was never registered');
  return (handler as (e: unknown, f: string, d: Uint8Array) => Promise<unknown>)(
    EVENT,
    filename,
    data,
  );
}

function callSaveProject(name: string): Promise<unknown> {
  const handler = handlers.get('file:saveProject');
  if (!handler) throw new Error('file:saveProject was never registered');
  return (handler as (e: unknown, n: string, f: unknown[]) => Promise<unknown>)(EVENT, name, [
    { path: 'a.txt', content: 'x' },
  ]);
}

beforeEach(() => {
  handlers.clear();
  saveDialogOptions = [];
  openDialogOptions = [];
  getPathCalls.length = 0;
  warnings.length = 0;
  getPathImpl = everyPathResolves;
  registerFileHandlers();
});

describe('P0-1201: a save dialog opens somewhere a person would look', () => {
  it('opens inside a real user-facing directory, not at the process CWD', async () => {
    await callSaveFile('rigrun-export-2026-09-19.json', new Uint8Array([1, 2, 3]));

    expect(saveDialogOptions).toHaveLength(1);
    const shown = saveDialogOptions[0].defaultPath ?? '';
    expect(
      path.isAbsolute(shown),
      'defaultPath is still relative, so Windows resolves it against the process ' +
        'working directory -- which is how two files landed in C:\\Windows\\System32.',
    ).toBe(true);
    expect(shown).toBe(path.join(DOWNLOADS, 'rigrun-export-2026-09-19.json'));
  });

  it('the project picker gets the same directory, from the same place', async () => {
    await callSaveProject('my-project');

    expect(openDialogOptions).toHaveLength(1);
    const shown = openDialogOptions[0].defaultPath ?? '';
    expect(
      path.isAbsolute(shown),
      'the second dialog in this module had the identical defect and is the one ' +
        'the packaged lane enumerated as Save As / Enabled: False behind ' +
        '"Location is not available".',
    ).toBe(true);
    expect(shown).toBe(path.join(DOWNLOADS, 'my-project'));
  });

  it('a traversal in the suggested name cannot aim the dialog out of that directory', async () => {
    await callSaveFile('../../../evil.json', new Uint8Array([1]));
    expect(saveDialogOptions[0].defaultPath).toBe(path.join(DOWNLOADS, 'evil.json'));
    expect(saveDialogOptions[0].defaultPath).not.toContain('..');

    await callSaveProject('../../../etc');
    expect(openDialogOptions[0].defaultPath).toBe(path.join(DOWNLOADS, 'etc'));
    expect(openDialogOptions[0].defaultPath).not.toContain('..');
  });

  it('asks the platform, and steps down when the platform refuses', () => {
    // P3-316(1): app.getPath THROWS on a profile that cannot resolve a shell
    // folder. A ladder that assumes Downloads exists is the same class of bug
    // one rung up.
    getPathImpl = (name: string) => {
      if (name === 'downloads') throw new Error('Failed to get downloads path');
      return everyPathResolves(name);
    };
    expect(defaultSaveDirectory()).toBe(DOCUMENTS);

    getPathImpl = (name: string) => {
      if (name === 'downloads' || name === 'documents') throw new Error('no such folder');
      return everyPathResolves(name);
    };
    expect(defaultSaveDirectory()).toBe(HOME);
  });

  it('when NOTHING resolves it says so and declines, rather than inventing a path', async () => {
    getPathImpl = () => {
      throw new Error('this profile resolves no shell folders');
    };
    expect(
      defaultSaveDirectory(),
      'a literal fallback path here would be a guess presented as a destination; ' +
        'the honest answer is to let the OS choose and to log that we could not.',
    ).toBeNull();

    // ...and the handler still works. A dialog with no directory is the old
    // behaviour, which is worse but not broken; a handler that refused to open
    // one at all would be.
    await callSaveFile('report.json', new Uint8Array([1]));
    expect(saveDialogOptions[0].defaultPath).toBe('report.json');
    expect(warnings.join('\n')).toMatch(/could not resolve/i);
  });

  it('reads the platform every call, so a profile that mounts later is picked up', async () => {
    await callSaveFile('a.json', new Uint8Array([1]));
    const first = getPathCalls.length;
    await callSaveFile('b.json', new Uint8Array([1]));
    expect(
      getPathCalls.length,
      'the directory was resolved once at module load. A roaming profile whose ' +
        'shell folders appear after launch would then never be seen.',
    ).toBeGreaterThan(first);
  });
});
