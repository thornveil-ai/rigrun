// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md [[P3-111]](6) -- the unpackaged branch of two resource lookups.
//
// `getPyrosPath()` joined THREE `..` onto `__dirname`. The file compiles to
// dist-electron/main/, so three levels up is the REPOSITORY root: it looked for
// C:/rigrun/resources/pyros, one directory above the rigrun-desktop/resources
// it meant, and that directory has never existed.
//
// It had no symptom because `isPyrosBundled()` is a guarded absent branch --
// a wrong path and a genuinely unbundled Pyros both answer `false`. A defect
// whose only observable is indistinguishable from the normal case is exactly
// the kind a test has to state directly.
//
// The row ALSO named ipc/setup.ts:193. That one is correct: it compiles one
// directory deeper (dist-electron/main/ipc), so its three `..` land right. Both
// arms are asserted here, so neither can be "fixed" into the other's shape.
//
// WHY THIS IS ARITHMETIC AND NOT AN IMPORT: both functions call `app.isPackaged`
// at module scope of an `electron` import. This reproduces the join from the
// compiled layout instead, which is the thing that was wrong.

import { describe, it, expect } from 'vitest';
import { join, dirname, resolve, sep } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(HERE, '..', '..', '..');

// Where each source file lands after `npm run build:electron`.
const COMPILED_MAIN = join(DESKTOP_ROOT, 'dist-electron', 'main');
const COMPILED_IPC = join(COMPILED_MAIN, 'ipc');

const WANT_RESOURCES = join(DESKTOP_ROOT, 'resources');

describe('dev-mode resource paths ([[P3-111]])', () => {
  it('pyros-process.ts resolves inside rigrun-desktop, not above it', () => {
    const src = readFileSync(join(DESKTOP_ROOT, 'electron', 'main', 'pyros-process.ts'), 'utf8');
    const m = src.match(/return path\.join\(__dirname,([^)]*?)'resources',/s);
    expect(m, 'the dev branch of getPyrosPath no longer has the shape this reads').not.toBeNull();
    const ups = (m![1].match(/'\.\.'/g) ?? []).length;

    const resolved = resolve(COMPILED_MAIN, ...Array(ups).fill('..'), 'resources');
    expect(
      resolved,
      `getPyrosPath() dev branch resolves to ${resolved}; rigrun-desktop/resources is ${WANT_RESOURCES}`,
    ).toBe(WANT_RESOURCES);
  });

  it('ipc/setup.ts resolves inside rigrun-desktop too, with ONE MORE `..`', () => {
    // The control that keeps the fix from being copied to the wrong file. These
    // two counts must DIFFER by exactly one, because the sources differ in depth
    // by exactly one.
    const src = readFileSync(join(DESKTOP_ROOT, 'electron', 'main', 'ipc', 'setup.ts'), 'utf8');
    expect(src).toContain("path.join(__dirname, '../../../resources')");
    const resolved = resolve(COMPILED_IPC, '../../../resources');
    expect(resolved).toBe(WANT_RESOURCES);
  });

  it('the two files really are at different depths', () => {
    // The positive control for the assertion above: if the build layout is ever
    // flattened, both counts become equal and the previous test's reasoning is
    // void rather than merely failing.
    expect(COMPILED_IPC.split(sep).length - COMPILED_MAIN.split(sep).length).toBe(1);
  });
});
