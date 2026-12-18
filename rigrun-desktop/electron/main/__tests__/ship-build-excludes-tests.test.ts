// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-155 — the packaged app must not contain its own test files.
 *
 * `npm run build:electron` runs `tsc -p electron/tsconfig.json`, and
 * electron-builder.yml packages everything under dist-electron. Before this
 * item closed, that chain emitted SEVENTEEN compiled test files into the
 * installer:
 * 161,505 bytes of dist-electron's 419,326, carrying 144 mock/stub call sites —
 * including a `vi.mock('electron', ...)` inside cert-pinning.test.js whose
 * entire purpose is to make a security check answer conveniently.
 *
 * This asserts the COMPILATION INPUT rather than the text of a config file, so
 * it cannot be satisfied by a comment. `tsc --listFilesOnly` reports exactly
 * the set of files the project would compile; if `__tests__` is in it, the ship
 * build emits it, and no amount of downstream filtering is the fix.
 *
 * It also asserts the other half, which is the easy thing to break while
 * fixing the first: excluding the tests from the ship project must not remove
 * them from type checking. The root tsconfig.json lists "electron" in its own
 * `exclude`, so electron/tsconfig.tests.json is the only thing checking them.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');

/** Two full tsc project loads, on a machine also running the rest of the suite. */
const TSC_TIMEOUT_MS = 120_000;

/**
 * The set of .ts files a tsc project would read, as absolute POSIX paths.
 *
 * Invoked as `node node_modules/typescript/lib/tsc.js`, never through `npx`.
 * scripts/check.mjs already learned this the hard way for its own gates, and
 * P4-30 added a second reason: the suite now runs with HOME redirected at a
 * temp directory, and npx resolves its cache from the home directory. Handing
 * the compiler to the node that is already running removes both the shell and
 * the home lookup.
 */
function compilationInput(project: string): string[] {
  const tsc = path.join(REPO, 'node_modules', 'typescript', 'lib', 'tsc.js');
  const out = execFileSync(process.execPath, [tsc, '-p', project, '--listFilesOnly'], {
    cwd: REPO,
    encoding: 'utf8',
    stdio: 'pipe',
    maxBuffer: 32 * 1024 * 1024,
  });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(path.sep).join('/'));
}

/** Only the project's OWN sources — not node_modules, not lib.d.ts. */
function ownSources(files: string[]): string[] {
  const electronDir = path.join(REPO, 'electron').split(path.sep).join('/') + '/';
  return files.filter((f) => f.startsWith(electronDir) && !f.includes('/node_modules/'));
}

describe('P3-155 the ship build does not compile test files', () => {
  it('electron/tsconfig.json reads no file under __tests__', () => {
    const own = ownSources(compilationInput('electron/tsconfig.json'));

    // Guard against the vacuous pass: if the project read nothing at all, the
    // assertion below would be trivially true.
    expect(own.length).toBeGreaterThan(10);

    const tests = own.filter((f) => f.includes('/__tests__/'));
    expect(tests).toEqual([]);
    // A full tsc pass takes ~1.5s alone and several times that when the whole
    // suite's workers are competing for the machine, so the default 5s timeout
    // fails this on load rather than on merit.
  }, TSC_TIMEOUT_MS);

  it('electron/tsconfig.tests.json still type-checks those files', () => {
    const own = ownSources(compilationInput('electron/tsconfig.tests.json'));
    const tests = own.filter((f) => f.includes('/__tests__/'));

    // This very file is one of them, so the floor is not arbitrary.
    expect(tests.length).toBeGreaterThan(10);
    expect(tests.some((f) => f.endsWith('/ship-build-excludes-tests.test.ts'))).toBe(true);
  }, TSC_TIMEOUT_MS);

  it('npm run typecheck runs the tests project, or nothing checks them', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.typecheck).toContain('electron/tsconfig.tests.json');
  });

  it('electron-builder refuses to package __tests__ even from a stale dist-electron', () => {
    const yml = readFileSync(path.join(REPO, 'electron-builder.yml'), 'utf8');
    const filesBlock = yml.slice(yml.indexOf('\nfiles:'), yml.indexOf('\nwin:'));
    expect(filesBlock).toContain('"!dist-electron/**/__tests__/**"');
  });
});
