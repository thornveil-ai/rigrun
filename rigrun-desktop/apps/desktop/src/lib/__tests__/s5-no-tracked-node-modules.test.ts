// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..', '..', '..');

describe('S5: no tracked files live under node_modules and .gitignore ignores root node_modules', () => {
  it('has zero tracked files under any node_modules directory', () => {
    const tracked = execFileSync('git', ['ls-files', '--', 'node_modules', '**/node_modules'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .filter(Boolean);
    expect(tracked).toEqual([]);
  });

  it('ignores root node_modules/.vite/vitest/.../results.json via .gitignore', () => {
    const out = execFileSync(
      'git',
      ['check-ignore', '-v', 'node_modules/.vite/vitest/example/results.json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(out).toContain('node_modules');
  });
});
