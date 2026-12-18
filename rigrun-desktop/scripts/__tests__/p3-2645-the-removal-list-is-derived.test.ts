// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-2645 -- THE UNINSTALLER'S REMOVAL LIST WAS TYPED, NOT DERIVED.
//
// Measured on a real install/uninstall cycle by the lane that filed the row:
// `%LOCALAPPDATA%\rigrun-desktop-updater\installer.exe` came back at
// 161,582,660 bytes after a silent install, a silent uninstall returned exit
// 0, and the file was still there. Meanwhile TWO of the four paths the macro
// did remove were absent before the install, before the uninstall and after
// it. So the largest artefact the product creates was missing from the list
// while half the list pointed at nothing.
//
// The updater cache is closed by [[P0-2640]] and gated by its own test. This
// file gates the OTHER half: that the removal list and the places this product
// puts a profile directory are the same set, in both directions.
//
// WHY IN BOTH DIRECTIONS. Pruning by inspection is what produced the row, and
// it would have gone wrong again here: P3-2645 recorded `$APPDATA\RigRun` as a
// dead path, which was true when it was written and is false now --
// `extraMetadata.productName: RigRun` ([[P0-2763]]) gave the PACKAGED build
// exactly that directory. An entry being absent from one machine's profile is
// evidence about that machine, not about the product.
//
// WHAT THIS TEST CANNOT SEE, and it is the row's own acceptance clause: it
// does not run an installer. It reads the derivation inputs and the script.
// A packaged install/uninstall is serialized across this effort (one at a
// time, WAVES.md), so the behavioural half stays with the row's measurement
// and with p0-2640's. What this catches is the list and the inputs drifting
// apart -- which is how it broke the first time.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const nsh = readFileSync(join(ROOT, 'resources', 'installer', 'installer.nsh'), 'utf8');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string;
};
const builderYml = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8');

/** `extraMetadata.productName` is what Electron resolves userData from in a packaged build. */
function packagedProductName(): string {
  const block = /^extraMetadata:\s*$/m.exec(builderYml);
  expect(block, 'electron-builder.yml has no extraMetadata block').not.toBeNull();
  const after = builderYml.slice(block!.index);
  const m = /^\s+productName:\s*(\S+)\s*$/m.exec(after);
  expect(m, 'extraMetadata declares no productName').not.toBeNull();
  return m![1];
}

/** Every `RMDir /r "<target>"` in the script, comments excluded. */
function removalTargets(): string[] {
  const out: string[] = [];
  for (const line of nsh.split(/\r?\n/)) {
    if (line.trim().startsWith(';')) continue;
    const m = /RMDir\s+\/r\s+"([^"]+)"/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

describe('P3-2645 the uninstaller removes what the product writes, and nothing else', () => {
  it('removes every profile directory this product can create', () => {
    const expected = [
      // The 117 MB copy electron-builder's own template leaves behind. Its
      // name comes from package.json `name`, not productName.
      `$LOCALAPPDATA\\${pkg.name}-updater`,
      // Electron userData, packaged.
      `$APPDATA\\${packagedProductName()}`,
      // Electron userData, unpackaged -- Electron falls back to `name` when
      // the packed package.json carries no productName.
      `$APPDATA\\${pkg.name}`,
      // The backend's shared data directory.
      '$PROFILE\\.rigrun',
    ];
    const targets = removalTargets();
    for (const want of expected) {
      expect(
        targets,
        `${want} is a directory this product creates and the uninstaller leaves it behind`,
      ).toContain(want);
    }
  });

  it('removes nothing it cannot justify', () => {
    // The direction that actually failed. `$LOCALAPPDATA\rigrun-desktop` sat
    // in this list labelled "electron-store config" -- electron-store writes
    // inside app.getPath('userData'), which is under %APPDATA% on Windows, so
    // that entry named a directory nothing has ever created. A removal list
    // with dead entries reads as coverage, and the one artefact that really is
    // 117 MB was missing from it.
    const allowed = new Set([
      `$LOCALAPPDATA\\${pkg.name}-updater`,
      `$APPDATA\\${packagedProductName()}`,
      `$APPDATA\\${pkg.name}`,
      '$PROFILE\\.rigrun',
    ]);
    for (const target of removalTargets()) {
      expect(
        allowed.has(target),
        `${target} is removed by the uninstaller and is not a path this product writes. ` +
          'Either the product gained a directory and this test needs the new derivation, ' +
          'or the entry is dead and should go.',
      ).toBe(true);
    }
  });

  it('the two userData spellings are both present and are different', () => {
    // A guard against the derivation collapsing: if extraMetadata.productName
    // is ever removed, both expressions become `rigrun-desktop` and the first
    // test would pass while the packaged profile stopped being covered.
    expect(packagedProductName()).not.toBe(pkg.name);
  });

  it('I8: tells the interactive user where their chats stay on disk and offers to keep or remove them', () => {
    const promptLine = nsh
      .split(/\r?\n/)
      .find((line) => line.trim().startsWith('MessageBox MB_YESNO "Also remove all RigRun data'));
    expect(promptLine, 'interactive MB_YESNO data prompt is missing').toBeDefined();
    expect(promptLine).toContain('$PROFILE\\.rigrun');
    expect(promptLine).toContain(`$APPDATA\\${packagedProductName()}`);
    expect(promptLine).toMatch(/No to keep/i);
    expect(promptLine).toContain('/SD IDNO');
  });
});
