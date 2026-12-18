// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2640 -- the unattended install path, and what arms its crash.
//
// `RigRun-0.2.0-win-x64.exe /S` is the path every MDM, Intune, winget and
// Chocolatey deployment takes, and the only one a CI smoke test can take. It
// exits `-1073741819` (0xC0000005) and installs nothing, under a condition
// this lane isolated as a two-arm experiment with one variable:
//
//   no install present + $LOCALAPPDATA\rigrun-desktop-updater\installer.exe
//                                                  -> exit 0xC0000005, nothing installed
//   the same, with that file removed                -> exit 0, installed
//
// 67A read the pattern as "a clean machine crashes, an upgrade succeeds".
// Measured again here, that is not it: the FIRST silent install on a machine
// that has never had RigRun succeeds. It is the second, after an uninstall,
// that dies -- exactly the sequence an automated deployment performs and a
// person never does.
//
// The fault itself is upstream: Windows filed both crashes under one WER
// bucket with faulting module `System.dll`, the NSIS System plugin used by
// electron-builder's generated script. Nothing in this repository can fix
// that. What this repository can do is stop leaving the state behind, which is
// also worth doing on its own -- electron-builder's include/installer.nsh
// copies the whole 117 MB installer into that directory on every install, and
// it survived an uninstall the user believed removed the product.
//
// WHAT THIS TEST CANNOT SEE: whether the built installer actually behaves.
// That was measured by running it, and the measurement is in the row. This
// pins the two ways the fix silently comes apart -- the line being deleted,
// and the directory name drifting away from the one electron-builder derives.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const nsh = () => readFileSync(join(ROOT, 'resources', 'installer', 'installer.nsh'), 'utf8');

describe('P0-2640 the uninstaller does not arm the next silent install', () => {
  it('removes the updater cache', () => {
    expect(nsh()).toContain('RMDir /r "$LOCALAPPDATA\\rigrun-desktop-updater"');
  });

  it('removes it UNCONDITIONALLY, not inside the opt-in data prompt', () => {
    const src = nsh();
    const removal = src.indexOf('RMDir /r "$LOCALAPPDATA\\rigrun-desktop-updater"');
    // AHEAD OF THE BRANCHING MESSAGE BOX, not merely ahead of its label.
    // `MessageBox MB_YESNO ... IDYES removeData IDNO skipRemove` always jumps,
    // so a line placed between the box and the label is unreachable. The first
    // version of this fix sat exactly there, read as unconditional, and was
    // measured against a built installer: uninstall exit 0, cache untouched.
    const prompt = src.indexOf('MessageBox MB_YESNO "Also remove all RigRun data');
    const label = src.indexOf('  removeData:');
    expect(removal).toBeGreaterThan(-1);
    expect(prompt).toBeGreaterThan(-1);
    expect(label).toBeGreaterThan(-1);
    expect(
      removal,
      'the removal is after the MB_YESNO, which always branches: it is dead code there',
    ).toBeLessThan(prompt);
    expect(prompt).toBeLessThan(label);
  });

  it('names the directory electron-builder actually derives, not a guess', () => {
    // updaterCacheDirName is `${name}-updater`, from the app's package.json
    // `name` -- NOT productName. Verified against a built artefact's
    // resources/app-update.yml, which reads `rigrun-desktop-updater` even
    // after extraMetadata.productName was added for P0-2641.
    const pj = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string };
    expect(nsh()).toContain(`RMDir /r "$LOCALAPPDATA\\${pj.name}-updater"`);
  });
});
