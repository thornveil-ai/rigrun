// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from 'vitest';
import path from 'node:path';

// The module imports electron at load time; only the pure path resolver is
// under test here, so electron is stubbed to whatever shape import needs.
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
  app: { getPath: vi.fn(() => '/tmp') },
}));
vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../ipc/security', () => ({ assertTrustedSender: vi.fn() }));

import { resolveProjectFilePath } from '../ipc/file';

// resolveProjectFilePath decides where model-generated content lands on the
// user's filesystem. It is the last check before a write, so it is tested as a
// security boundary rather than as a formatting helper.
describe('resolveProjectFilePath', () => {
  const root = path.resolve('/projects/app');

  it('keeps legitimate project-relative paths inside the root', () => {
    const cases = ['main.go', 'cmd/server/main.go', 'web/src/App.tsx', 'go.mod', '.gitignore'];
    for (const rel of cases) {
      const got = resolveProjectFilePath(root, rel);
      expect(got, rel).not.toBeNull();
      expect(got!.startsWith(root + path.sep), `${rel} escaped the root`).toBe(true);
    }
  });

  it('preserves the directory structure rather than flattening it', () => {
    const got = resolveProjectFilePath(root, 'cmd/server/main.go');
    expect(got).toBe(path.join(root, 'cmd', 'server', 'main.go'));
  });

  it('normalizes Windows separators, since models emit both', () => {
    expect(resolveProjectFilePath(root, 'cmd\\server\\main.go')).toBe(
      path.join(root, 'cmd', 'server', 'main.go'),
    );
  });

  it('refuses traversal, absolute paths, and drive letters', () => {
    const hostile = [
      '../etc/passwd',
      '../../../../etc/shadow',
      'cmd/../../outside.go',
      '..\\..\\windows\\system32\\evil.dll',
      '/etc/passwd',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      'C:/Windows/win.ini',
      'D:relative.txt',
    ];
    for (const rel of hostile) {
      expect(resolveProjectFilePath(root, rel), `ACCEPTED HOSTILE PATH: ${rel}`).toBeNull();
    }
  });

  it('refuses NUL and control characters', () => {
    expect(resolveProjectFilePath(root, 'with\x00null.go')).toBeNull();
    expect(resolveProjectFilePath(root, 'bell\x07.go')).toBeNull();
    expect(resolveProjectFilePath(root, 'newline\n.go')).toBeNull();
  });

  it('refuses empty, whitespace-only, and over-long paths', () => {
    expect(resolveProjectFilePath(root, '')).toBeNull();
    expect(resolveProjectFilePath(root, '   ')).toBeNull();
    expect(resolveProjectFilePath(root, './')).toBeNull();
    expect(resolveProjectFilePath(root, 'a'.repeat(300))).toBeNull();
  });

  it('refuses a path that resolves to the root directory itself', () => {
    expect(resolveProjectFilePath(root, '.')).toBeNull();
  });

  it('does not admit a sibling directory that merely shares the root prefix', () => {
    // "/projects/app-evil" starts with "/projects/app" as a string but is a
    // different directory. A prefix-only check would let this through.
    const got = resolveProjectFilePath(root, '../app-evil/payload.sh');
    expect(got).toBeNull();
  });

  it('rejects non-string input instead of coercing it', () => {
    expect(resolveProjectFilePath(root, undefined as unknown as string)).toBeNull();
    expect(resolveProjectFilePath(root, 42 as unknown as string)).toBeNull();
  });
});
