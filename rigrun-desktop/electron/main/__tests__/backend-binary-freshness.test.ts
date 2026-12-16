// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-75 — the packaging gate that stops a stale backend shipping.
 *
 * The binary in resources/backend on 2026-08-25 was built the day before and
 * predated the P5-26 data-dir conversion. It ran, it was the right size, it was
 * the right platform — and it dropped the /health field the memory badge
 * depends on (which is why the P3-22 fix looked dead in Electron, P3-47) and
 * wrote its chat store to $HOME/.rigrun/chat despite RIGRUN_DATA_DIR being set
 * (the fourth uncontrolled write path in P0-67). The old gate checked
 * EXISTENCE, and existence was never the property that failed.
 *
 * This runs the real script in a temp fixture and reads its exit code, rather
 * than re-implementing its logic and asserting against itself.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../../scripts/check-backend.mjs');

let root: string;

/** Build a fixture: a desktop dir with a bundled binary, beside a go-server. */
function fixture(opts: {
  binaryAgeSeconds?: number;
  sourceAgeSeconds?: number;
  withBinary?: boolean;
  withGoServer?: boolean;
}) {
  const dir = mkdtempSync(path.join(root, 'fx-'));
  const desktop = path.join(dir, 'rigrun-desktop');
  mkdirSync(path.join(desktop, 'resources', 'backend'), { recursive: true });

  const now = Date.now() / 1000;
  if (opts.withBinary !== false) {
    const bin = path.join(desktop, 'resources', 'backend', 'rigrun-server.exe');
    writeFileSync(bin, 'MZ-not-really');
    const t = now - (opts.binaryAgeSeconds ?? 0);
    utimesSync(bin, t, t);
  }
  if (opts.withGoServer !== false) {
    const go = path.join(dir, 'go-server', 'internal', 'chat');
    mkdirSync(go, { recursive: true });
    const src = path.join(go, 'store.go');
    writeFileSync(src, 'package chat\n');
    const t = now - (opts.sourceAgeSeconds ?? 0);
    utimesSync(src, t, t);
    // A test file that is NEWER than the binary must not trip the gate: it is
    // not compiled into cmd/serve, so it cannot make the artefact wrong.
    const testSrc = path.join(go, 'store_test.go');
    writeFileSync(testSrc, 'package chat\n');
    utimesSync(testSrc, now, now);
  }
  return desktop;
}

function run(cwd: string) {
  const r = spawnSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rigrun-freshness-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// Every case here spawns a real `node` process. Vitest's 5s default is enough
// when this file runs alone and is NOT enough when it runs alongside the other
// hundred-odd files — the first full-suite run timed out three of these while
// the standalone run passed all five in 1.1s. A subprocess-spawn budget, not a
// slow assertion.
const SPAWN_BUDGET_MS = 30_000;

describe('P0-75: check:backend refuses a stale bundled backend', () => {
  it('passes when the binary is newer than every Go source', () => {
    const cwd = fixture({ binaryAgeSeconds: 0, sourceAgeSeconds: 600 });
    const { code, out } = run(cwd);
    expect(out).toContain('newer than every Go source');
    expect(code).toBe(0);
  }, SPAWN_BUDGET_MS);

  it('FAILS when a Go source is newer than the binary', () => {
    const cwd = fixture({ binaryAgeSeconds: 600, sourceAgeSeconds: 0 });
    const { code, out } = run(cwd);
    expect(code).toBe(1);
    expect(out).toContain('STALE');
    // It must name the file that made it stale, or the operator has to guess.
    expect(out).toContain('store.go');
  }, SPAWN_BUDGET_MS);

  it('ignores _test.go files, which are not compiled into the server', () => {
    // The fixture always writes store_test.go at "now"; the binary here is
    // newer than store.go but older than store_test.go.
    const cwd = fixture({ binaryAgeSeconds: 1, sourceAgeSeconds: 600 });
    const { code } = run(cwd);
    expect(code).toBe(0);
  }, SPAWN_BUDGET_MS);

  it('still fails when there is no binary at all', () => {
    const cwd = fixture({ withBinary: false });
    const { code, out } = run(cwd);
    expect(code).toBe(1);
    expect(out).toContain('no backend binary');
  }, SPAWN_BUDGET_MS);

  it('says so out loud when it cannot check freshness', () => {
    // "I could not check" is not "it is fresh". A lane packaging from a partial
    // checkout gets an explicit statement rather than a bare OK.
    const cwd = fixture({ withGoServer: false });
    const { code, out } = run(cwd);
    expect(code).toBe(0);
    expect(out).toContain('freshness NOT checked');
  }, SPAWN_BUDGET_MS);
});
