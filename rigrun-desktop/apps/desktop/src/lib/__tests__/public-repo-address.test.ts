// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { RIGRUN_PUBLIC_REPO, RIGRUN_PUBLIC_REPO_URL } from '../public-repo';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'out',
  'dist',
  'dist-electron',
  'release',
  'coverage',
  '.turbo',
  'tmp',
]);

const SKIP_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.bmp',
  '.icns',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.zip',
  '.gz',
  '.tar',
  '.pdf',
  '.db',
  '.sqlite',
  '.wasm',
]);

function walkRepoFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkRepoFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;
      out.push(full);
    }
  }
  return out;
}

describe('M11: public repository address is thornveil-ai/rigrun everywhere', () => {
  it('exports thornveil-ai/rigrun from the single desktop public-repo constant', () => {
    expect(RIGRUN_PUBLIC_REPO).toBe('thornveil-ai/rigrun');
    expect(RIGRUN_PUBLIC_REPO_URL).toBe('https://github.com/thornveil-ai/rigrun');
  });

  it('has zero occurrences of the retired repository slug anywhere in the repository', () => {
    const retiredSlug = ['jeranaias', 'rigrun'].join('/');
    const retiredEscaped = ['jeranaias', '\\/rigrun'].join('');
    const hits: string[] = [];

    for (const file of walkRepoFiles(REPO_ROOT)) {
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (text.includes(retiredSlug) || text.includes(retiredEscaped)) {
        const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
        hits.push(rel);
      }
    }

    expect(hits).toEqual([]);
  });

  it('points electron-builder publish owner and Go updater DefaultGitHubOwner at thornveil-ai', () => {
    const builderYml = fs.readFileSync(
      path.join(REPO_ROOT, 'rigrun-desktop/electron-builder.yml'),
      'utf8',
    );
    expect(builderYml).toMatch(/^\s*owner:\s*thornveil-ai\s*$/m);

    const updaterGo = fs.readFileSync(
      path.join(REPO_ROOT, 'go-server/internal/updater/updater.go'),
      'utf8',
    );
    expect(updaterGo).toMatch(/DefaultGitHubOwner\s*=\s*"thornveil-ai"/);
  });

  it('states the AGPL-3.0 commercial licence contact in README.md with no OWNER_DECISION marker', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    expect(readme).toContain(
      'Free and open source under AGPL-3.0. Commercial licences for closed-source use: jesse@thornveil.ai',
    );
    expect(readme).not.toContain('OWNER_DECISION');
  });
});
