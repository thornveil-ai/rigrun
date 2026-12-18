// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const DESKTOP_ROOT = path.join(REPO_ROOT, 'rigrun-desktop');

describe('S8 — every product version surface agrees on 0.3.1', () => {
  it('rigrun-desktop/package.json and all workspace package.json files declare 0.3.1', () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
    expect(rootPkg.version).toBe('0.3.1');

    const lock = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package-lock.json'), 'utf8'));
    expect(lock.version).toBe('0.3.1');
    expect(lock.packages?.['']?.version).toBe('0.3.1');

    for (const ws of ['auth', 'chat-engine', 'markdown-renderer', 'network', 'shared', 'syntax-highlighter']) {
      const wsPkg = JSON.parse(
        fs.readFileSync(path.join(DESKTOP_ROOT, 'packages', ws, 'package.json'), 'utf8'),
      );
      expect(wsPkg.version, `packages/${ws}/package.json`).toBe('0.3.1');
      expect(lock.packages?.[`packages/${ws}`]?.version, `package-lock packages/${ws}`).toBe('0.3.1');
    }
  });

  it('About screen and sidebar fallbacks, Go server/CLI/installer/cloud UA, and OpenAPI declare 0.3.1', () => {
    const settingsDialog = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src', 'features', 'sidebar', 'settings-dialog.tsx'),
      'utf8',
    );
    expect(settingsDialog).toContain("process.env.NEXT_PUBLIC_APP_VERSION ?? '0.3.1'");

    const sidebarFooter = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src', 'features', 'sidebar', 'sidebar-footer.tsx'),
      'utf8',
    );
    expect(sidebarFooter).toContain("process.env.NEXT_PUBLIC_APP_VERSION ?? '0.3.1'");

    const cloudClient = fs.readFileSync(
      path.join(REPO_ROOT, 'go-server', 'internal', 'cloud', 'client.go'),
      'utf8',
    );
    expect(cloudClient).not.toContain('rigrun/0.2.0');
    expect(cloudClient).toContain('rigrun/0.3.1');

    const openapi = fs.readFileSync(path.join(REPO_ROOT, 'go-server', 'openapi.yaml'), 'utf8');
    expect(openapi).toMatch(/^\s*version:\s*0\.3\.1\s*$/m);
  });

  it('check-versions.mjs and check-release-version.mjs v0.3.1 both exit 0', () => {
    const cv = spawnSync(process.execPath, [path.join(REPO_ROOT, '.github', 'scripts', 'check-versions.mjs')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(cv.status, `${cv.stdout}\n${cv.stderr}`).toBe(0);

    const crv = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, '.github', 'scripts', 'check-release-version.mjs'), 'v0.3.1'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(crv.status, `${crv.stdout}\n${crv.stderr}`).toBe(0);
  });
});
