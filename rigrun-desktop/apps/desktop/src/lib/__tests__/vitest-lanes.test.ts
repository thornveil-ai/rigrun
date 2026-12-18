// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment node
//
// node, not jsdom: rule 3 imports vitest.config.ts, which pulls in vite and
// esbuild, and esbuild will not load under jsdom — there
// `new TextEncoder().encode('').instanceof Uint8Array` is false and esbuild
// refuses on that invariant. Nothing in this file touches the DOM.

/**
 * FINISH.md P0-141 — the two-lane split is enforced, not documented.
 *
 * `vitest.lanes.ts` names the test files that may not run beside 31 forks of
 * jsdom, because they spawn real processes or bind real sockets and their
 * failures under contention are indistinguishable from regressions. Its own
 * header asserted that this file existed and enforced the list. It did not.
 * That is the same defect the list exists to fix, one level up: a claim of
 * coverage that the coverage report would happily count.
 *
 * Three properties, all behavioural — none of them reads a comment:
 *
 *   1. A test file that imports a process/socket module and is NOT in the list
 *      fails here. This is the one that keeps the list from going stale as new
 *      tests land, and it is why the fix is a gate and not a one-time sort.
 *   2. Every listed path names a file that exists.
 *   3. The list is actually WIRED: vitest.config.ts must exclude every listed
 *      file from the parallel project and include it in the serial one, and the
 *      serial one must carry `fileParallelism: false` and a later `groupOrder`.
 *      Reverting any of those in the config fails here, so the split cannot be
 *      quietly undone while the list still looks right.
 *
 * WHAT THIS DOES NOT CLAIM
 * ------------------------
 * Import-scanning cannot see an INDIRECT spawner.
 * `installer-signature.test.ts` imports nothing: its `powershell.exe` runs
 * inside `verifyWindowsInstaller`, two modules away, and 37D watched that
 * spawn's own 20s budget expire under load and report as
 * "notepad.exe is not Microsoft-signed". So rule 1 is a floor, not a proof, and
 * the list stays hand-maintained as well as gate-enforced. Rule 2 exists so
 * that hand-maintenance cannot rot.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';

import { SYSTEM_LANE_FILES } from '../../../../../vitest.lanes';
import vitestConfig from '../../../../../vitest.config';

const DESKTOP_ROOT = path.resolve(__dirname, '../../../../..');

/**
 * Modules whose use means "this test leaves the sandbox": it forks an OS
 * process or takes an OS-wide resource (a port). Both are the shapes that made
 * the suite answer differently to the same tree.
 */
const ESCAPE_MODULES = ['child_process', 'net', 'dgram', 'cluster', 'worker_threads'];

/**
 * Matches only a module SPECIFIER, so the word has to be the thing being
 * imported. A plain substring search matched `subnet'` and `cabinet'`, which is
 * how a gate acquires an exemption list it never needed.
 */
const ESCAPE_IMPORT = new RegExp(
  String.raw`(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)['"](?:node:)?(?:${ESCAPE_MODULES.join(
    '|',
  )})['"]`,
);

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'dist-electron', 'out', 'build',
  'coverage', 'playwright-report', 'test-results', '.turbo', 'e2e',
]);

/** Every vitest-collected test file, as a POSIX path relative to rigrun-desktop/. */
function collectSuiteFiles(dir = DESKTOP_ROOT, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collectSuiteFiles(p, out);
    else if (/\.test\.tsx?$/.test(e.name)) {
      out.push(path.relative(DESKTOP_ROOT, p).split(path.sep).join('/'));
    }
  }
  return out;
}

const listed = new Set<string>(SYSTEM_LANE_FILES);

describe('P0-141 — the system lane is enforced', () => {
  it('lists every test file that imports a process or socket module', () => {
    const escapers = collectSuiteFiles().filter((rel) =>
      // utf8, not a shell grep: local-credential-startup.test.ts contains a raw
      // NUL byte in a string literal, which makes `grep` treat it as binary and
      // skip it entirely. A gate that silently skips a file is not a gate.
      ESCAPE_IMPORT.test(readFileSync(path.join(DESKTOP_ROOT, rel), 'utf8')),
    );

    // Non-empty on purpose: if the scanner ever stops finding anything — a
    // renamed directory, a changed extension — this fails instead of passing
    // vacuously, which is the P3-190 failure applied to itself.
    expect(escapers.length).toBeGreaterThan(0);

    const unlisted = escapers.filter((f) => !listed.has(f));
    expect(unlisted, `these spawn processes or bind sockets and must be added to vitest.lanes.ts:\n  ${unlisted.join('\n  ')}`).toEqual([]);
  });

  it('names only files that exist', () => {
    const gone = SYSTEM_LANE_FILES.filter(
      (f) => !existsSync(path.join(DESKTOP_ROOT, f)) || !statSync(path.join(DESKTOP_ROOT, f)).isFile(),
    );
    expect(gone).toEqual([]);
  });

  it('is wired into vitest.config.ts, in both directions', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const projects = (vitestConfig as any).test?.projects as any[];
    expect(Array.isArray(projects)).toBe(true);

    const unit = projects.find((p) => p.test?.name === 'unit');
    const system = projects.find((p) => p.test?.name === 'system');
    expect(unit, 'the parallel project is gone').toBeTruthy();
    expect(system, 'the serial project is gone').toBeTruthy();

    for (const f of SYSTEM_LANE_FILES) {
      expect(unit.test.exclude, `${f} still runs in the parallel lane`).toContain(f);
      expect(system.test.include, `${f} is in no lane at all`).toContain(f);
    }

    // The two settings that make it a fix rather than a rename.
    expect(system.test.fileParallelism).toBe(false);
    expect(system.test.sequence.groupOrder).toBeGreaterThan(unit.test.sequence.groupOrder);
  });

  it('states its own fork count rather than inheriting one', () => {
    // FINISH.md P3-239. The header above has said "31 forks of jsdom" since
    // P0-141 landed, and until now no file in this repository said where 31
    // came from: it was vitest's `max(availableParallelism() - 1, 1)`, which
    // is a different number in watch mode and a different number again on the
    // next machine or the next vitest. This asserts the config DECLARES the
    // count, and that it is derived from the host rather than hardcoded -- a
    // literal would be wrong on every box but this one.
    //
    // It does NOT assert the value is right. Whether cores-1 is the correct
    // policy when several suites share a machine is the open half of the row,
    // and it needs a quiet box to answer.
    // The key is `maxWorkers`, at the ROOT. vitest 4 removed the per-pool
    // worker counts, and a config key that no longer exists is IGNORED rather
    // than rejected -- so the name is part of the subject here, not an
    // implementation detail. Both older spellings were tried and both failed
    // `tsc --noEmit`, which is the only thing that told us.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const maxForks = (vitestConfig as any).test?.maxWorkers;
    expect(typeof maxForks, 'the suite declares no worker count').toBe('number');
    expect(maxForks).toBeGreaterThanOrEqual(1);
    expect(maxForks, 'a fork count above the host core count is oversubscription by construction')
      .toBeLessThanOrEqual(availableParallelism());
  });
});
