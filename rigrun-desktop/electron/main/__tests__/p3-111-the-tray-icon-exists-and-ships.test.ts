// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md [[P3-111]](1) -- the tray icon resolved to an empty image on every
// build this product has ever made.
//
// `createTray` asked for public/icons/tray-icon.png, fell back to
// public/favicon.svg, and then to `nativeImage.createEmpty()`. public/icons did
// not exist, and `nativeImage.createFromPath` does not decode SVG, so both
// named paths were empty and the third branch shipped the gap as a blank tray
// button. An ASSET defect behind a fallback chain: the code was reachable, the
// file was not there, and nothing failed.
//
// This test is the reader the asset never had. It checks the two properties
// that a fallback chain can hide:
//
//   1. the file EXISTS at the path tray.ts computes, and is a real PNG;
//   2. the directory holding it is inside electron-builder's `files:` list, so
//      it is in app.asar -- because `app.getAppPath()` is the asar root in a
//      packaged build, and an icon that resolves in dev and not in the
//      installer is the worse of the two failures.
//
// WHAT IT DOES NOT CHECK: that Electron decodes the bytes. That needs a real
// Electron process. It checks the PNG signature, which is what separates "a
// file is there" from "a file with the right shape is there".

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = join(HERE, '..', '..', '..');

// The same relative path tray.ts exports, spelled independently on purpose: a
// test that imports the constant it is checking asserts the constant equals
// itself. tray.ts cannot be imported here anyway -- it pulls in `electron`.
const TRAY_ICON = join('public', 'icons', 'tray-icon.png');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('the tray icon ([[P3-111]])', () => {
  it('is the path tray.ts resolves', () => {
    // If the source stops spelling this path, the two assertions below are
    // about a file nothing reads.
    const tray = readFileSync(join(DESKTOP_ROOT, 'electron', 'main', 'tray.ts'), 'utf8');
    expect(tray).toContain("path.join('public', 'icons', 'tray-icon.png')");
  });

  it('exists on disk and is a PNG', () => {
    const abs = join(DESKTOP_ROOT, TRAY_ICON);
    expect(existsSync(abs), `${TRAY_ICON} is missing`).toBe(true);
    const head = readFileSync(abs).subarray(0, 8);
    expect(head.equals(PNG_MAGIC), `${TRAY_ICON} is not a PNG`).toBe(true);
  });

  it('is under a directory electron-builder ships into app.asar', () => {
    const yml = readFileSync(join(DESKTOP_ROOT, 'electron-builder.yml'), 'utf8');
    const filesBlock = yml.slice(yml.indexOf('\nfiles:'));
    expect(
      /^\s*-\s*public\/\*\*\/\*\s*$/m.test(filesBlock),
      "electron-builder.yml's files: list no longer ships public/**/*, so the tray " +
        'icon resolves in dev and is absent from the installer.',
    ).toBe(true);
  });

  it('has no silent fallback left in tray.ts', () => {
    // The defect was not the missing file; it was that a missing file produced
    // a working menu behind an invisible button. Asserted on the CODE, with
    // comments stripped -- this file's own explanation names favicon.svg.
    const tray = readFileSync(join(DESKTOP_ROOT, 'electron', 'main', 'tray.ts'), 'utf8');
    const code = tray
      .split(/\r?\n/)
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    expect(code).not.toContain('favicon.svg');
    expect(code).toContain('icon.isEmpty()');
  });
});
