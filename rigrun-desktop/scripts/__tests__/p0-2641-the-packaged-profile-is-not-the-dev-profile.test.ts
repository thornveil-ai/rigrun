// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2641 / P0-2763.
//
// 67A installed the packaged build and the first screen was not the onboarding
// wizard -- it was twenty-five dev-run conversations. Electron derives
// `app.getPath('userData')` from `app.getName()`, which is `productName` from
// the app's OWN package.json when that key is present and `name` otherwise.
// `rigrun-desktop/package.json` sets only `name`, so `npm run dev:electron`
// and the installed product both resolved `%APPDATA%\rigrun-desktop`. One
// directory, two installations, and the installed one adopted 7,192 files.
//
// The consequence for this effort is larger than the consequence for a user:
// the wizard could not be reached on the owner's machine BY INSTALLING THE
// PRODUCT, so every first-run result in the ledger came from a redirected
// profile. P0-2763 is that row, and its open question -- "what is needed is a
// profile a packaged build will accept that is not the developer's" -- is
// answered the other way round here. The PACKAGED build takes the name the
// product ships under; the source checkout keeps the old directory and its
// history, and nothing has to be moved.
//
// `extraMetadata` is merged into the package.json packed into app.asar and
// nowhere else, which is exactly that split.
//
// MEASURED, NOT ASSUMED, at three levels:
//   1. electron 40.6.0, {"name":"rigrun-desktop"}                -> ...\Roaming\rigrun-desktop
//      and {"name":..., "productName":"RigRun"}                  -> ...\Roaming\RigRun
//   2. the packed package.json extracted from a real app.asar built from this
//      config carries productName: RigRun while the source one does not.
//   3. that build, launched with NO profile redirect of any kind, reported
//      userData = C:\Users\Jesse\AppData\Roaming\RigRun and opened the
//      wizard at step 1.
//
// WHAT THIS TEST CANNOT SEE. It reads two config files. It cannot rebuild the
// artefact, so it proves the two names agree and that the source package.json
// has not grown a productName of its own -- the two ways this can silently
// come apart. The three measurements above are the behavioural half and they
// belong to the packaged run, not to a unit test.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

function builderYml(): string {
  return readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8');
}

function sourcePackageJson(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
}

describe('P0-2641 the packaged build does not share the developer profile', () => {
  it('electron-builder merges a productName into the PACKED metadata', () => {
    const yml = builderYml();
    const m = yml.match(/^extraMetadata:\s*\n\s+productName:\s*(\S+)\s*$/m);
    expect(
      m,
      'extraMetadata.productName is gone: the installed build is back on %APPDATA%\\rigrun-desktop',
    ).not.toBeNull();
    expect(m![1]).toBe('RigRun');
  });

  it('the packed name matches the name the installer and shortcuts use', () => {
    const yml = builderYml();
    const top = yml.match(/^productName:\s*(\S+)\s*$/m);
    expect(top).not.toBeNull();
    const merged = yml.match(/^extraMetadata:\s*\n\s+productName:\s*(\S+)\s*$/m);
    expect(
      merged![1],
      'the profile directory and the install directory would be named differently',
    ).toBe(top![1]);
  });

  it('the SOURCE package.json still has no productName, so dev keeps its own profile', () => {
    const pj = sourcePackageJson();
    expect(
      pj.productName,
      'a productName here moves the dev profile onto the packaged one and undoes the split',
    ).toBeUndefined();
    expect(pj.name).toBe('rigrun-desktop');
  });

  it('the uninstaller removes the directory the packaged build actually uses', () => {
    const nsh = readFileSync(join(ROOT, 'resources', 'installer', 'installer.nsh'), 'utf8');
    const yml = builderYml();
    const merged = yml.match(/^extraMetadata:\s*\n\s+productName:\s*(\S+)\s*$/m);
    expect(nsh).toContain(`RMDir /r "$APPDATA\\${merged![1]}"`);
  });
});
