// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const desktopRoot = resolve(__dirname, '../..');

interface ManifestShape {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface LockfileShape {
  packages?: Record<
    string,
    {
      optional?: boolean;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }
  >;
}

describe('BUILD-1 & BUILD-2: lockfile parity and @floating-ui/dom production closure', () => {
  it('declares @floating-ui/dom as a non-optional production dependency so licences:gate always resolves it', () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as ManifestShape;
    expect(pkg.dependencies?.['@floating-ui/dom']).toBeTruthy();

    const lock = JSON.parse(readFileSync(join(desktopRoot, 'package-lock.json'), 'utf8')) as LockfileShape;
    const entry = lock.packages?.['node_modules/@floating-ui/dom'];
    expect(entry).toBeDefined();
    expect(entry?.optional).not.toBe(true);
  });

  it('keeps package-lock.json root specifiers and Windows packaging closure in sync with package.json', () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as ManifestShape;
    const lock = JSON.parse(readFileSync(join(desktopRoot, 'package-lock.json'), 'utf8')) as LockfileShape;
    const lockRoot = lock.packages?.[''];
    expect(lockRoot).toBeDefined();
    expect(lockRoot?.dependencies).toEqual(pkg.dependencies);
    expect(lockRoot?.devDependencies).toEqual(pkg.devDependencies);

    for (const requiredPkg of [
      'node_modules/electron-builder-squirrel-windows',
      'node_modules/electron-winstaller',
      'node_modules/@electron/windows-sign',
      'node_modules/postject',
    ]) {
      expect(lock.packages?.[requiredPkg], `missing ${requiredPkg} in package-lock.json`).toBeDefined();
    }
  });
});
