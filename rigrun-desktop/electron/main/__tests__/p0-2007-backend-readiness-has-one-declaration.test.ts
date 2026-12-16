// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2007 -- A COMMENT CLAIMING SINGLE DEFINITION IS CHECKED AGAINST
// THE TREE, OR IT IS A VACUOUS GATE IN PROSE
// ---------------------------------------------------------------------------
//
// BackendReadiness was declared THREE times -- electron/preload/api.ts,
// electron/main/backend-readiness.ts and src/lib/backend-readiness.ts -- and
// the first of them carried a comment saying it was declared there "so the main
// process and the renderer read one definition". The claim was false when it
// was written and stayed false for eleven waves.
//
// The cost was not theoretical. P3-279 added `offendingPort` to the shape, and
// it reached the main-process copy and the renderer copy and NOT the one the
// comment called canonical. Two of three carried the field.
//
// This is a SOURCE read, and it proves a NAME: that exactly one file in the
// tree declares the type. WHAT IT CANNOT SEE is whether the three consumers
// agree about the MEANING of a field -- only the tests that drive the readiness
// watcher can say that. It is the right instrument anyway, because the subject
// genuinely is "how many times is this identifier declared".
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DESKTOP_ROOT = resolve(__dirname, '..', '..', '..');

/** The one file allowed to declare the shape. */
const CANONICAL = join('electron', 'preload', 'api.ts');

const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'out', 'coverage', '.git', 'release']);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * A DECLARATION, not a mention. `export type X = {`, `export interface X {`,
 * and their unexported forms. A re-export (`export type { X } from '...'`) is
 * deliberately NOT a declaration -- that is the arrangement this row asks for.
 */
function declaresType(source: string, name: string): boolean {
  const patterns = [
    new RegExp(`^\\s*(export\\s+)?type\\s+${name}\\s*=\\s*[^;]`, 'm'),
    new RegExp(`^\\s*(export\\s+)?interface\\s+${name}\\s*[{<]`, 'm'),
  ];
  return patterns.some((p) => p.test(source));
}

describe('P0-2007: the IPC readiness shape has exactly one declaration', () => {
  const files = walk(DESKTOP_ROOT);

  it('found a corpus to check (a zero here is an instrument failure, not a pass)', () => {
    expect(files.length).toBeGreaterThan(200);
  });

  for (const name of ['BackendReadiness', 'BackendReadinessState']) {
    it(`${name} is declared in exactly one file, and that file is ${CANONICAL}`, () => {
      const declaring = files
        .filter((f) => declaresType(readFileSync(f, 'utf8'), name))
        .map((f) => f.slice(DESKTOP_ROOT.length + 1));

      expect(
        declaring,
        `${name} must be declared once, in ${CANONICAL}, and imported everywhere else. ` +
          `A second declaration type-checks on both sides and stops tracking the first ` +
          `the moment a field is added to one of them -- which is exactly how P3-279's ` +
          `offendingPort reached two copies out of three.`,
      ).toEqual([CANONICAL]);
    });
  }

  it('the canonical declaration carries offendingPort, the field the third copy was missing', () => {
    const src = readFileSync(join(DESKTOP_ROOT, CANONICAL), 'utf8');
    expect(src).toMatch(/offendingPort\?: string;/);
  });
});
