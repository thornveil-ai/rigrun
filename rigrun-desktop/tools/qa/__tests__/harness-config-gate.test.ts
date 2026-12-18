// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1632 — the gate that catches the class, kept honest.
//
// `scripts/harness-config-gate.mjs` fails when a harness that STARTS the
// product puts into its environment a variable the product turns into a stored
// preference. That is the P0-1632 shape: an isolation measure the product
// reads as configuration.
//
// A gate nobody has seen fail is a claim. `--selftest` plants the original
// defect back into a copy of the harness and asserts the gate catches it,
// having first asserted the unmodified tree is clean — so a gate that failed on
// everything could not pass. This runs that, in CI, at unit-test cost.
//
// AND IT CHECKS THE FALSIFIER ITSELF. WAVES.md, wave 59: a harness that looked
// for a FILE NAME in a gate's output read `caught` for the design working and
// the design broken alike. So the cases below assert on EXIT CODES and on the
// named variable, and one of them deliberately breaks the gate's own input to
// prove the third exit code is reachable rather than decorative.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';

const DESKTOP = process.cwd();
const GATE = path.join(DESKTOP, 'scripts', 'harness-config-gate.mjs');
const PREFERENCES = path.join(DESKTOP, 'electron', 'main', 'ipc', 'preferences.ts');

function runGate(args: string[] = []) {
  const r = spawnSync(process.execPath, [GATE, ...args], {
    cwd: DESKTOP,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

describe('harness-config-gate', () => {
  it('is clean on this tree', () => {
    const { code, out } = runGate();
    expect(code, out).toBe(0);
    expect(out).toMatch(/env var\(s\) become stored preferences/);
  });

  it('names the harnesses that start the product, so a clean is over a real subject', () => {
    const { out } = runGate();
    expect(out).toMatch(/product-launching harnesses:/);
    // The harness P0-1632 was found in must be one of them, or the gate has
    // gone blind to the only case it was built from.
    expect(out).toMatch(/p0-161-packaged-smoke\.mjs/);
  });

  it('prints what it cannot see, rather than leaving the limit to be discovered', () => {
    const { out } = runGate();
    expect(out).toMatch(/NOT CHECKED/);
  });

  it('catches the planted P0-1632 defect and restores the tree (--selftest)', () => {
    const before = sha(path.join(DESKTOP, 'scripts', 'p0-161-packaged-smoke.mjs'));
    const { code, out } = runGate(['--selftest']);
    expect(out).toMatch(/unmodified tree is clean/);
    expect(out).toMatch(/RIGRUN_SERVER_URL/);
    expect(code, out).toBe(0);
    expect(
      sha(path.join(DESKTOP, 'scripts', 'p0-161-packaged-smoke.mjs')),
      'the selftest did not put the harness back the way it found it',
    ).toBe(before);
  });

  it('exits 2 — not 0 — when its own input stops resolving', () => {
    // The gate derives the forbidden set from ALLOWED_PREF_KEYS. If that
    // constant moves, the honest answer is "could not check", never "clean".
    // WAVES.md: a gate whose input does not resolve to something real exits 2.
    //
    // Against a COPY, via --preferences. Editing the real preferences.ts in
    // place would be a whole-file write to a shared product source while
    // another agent may be in it — the exact mechanic WAVES.md records under
    // "no git command touches shared state", arriving through a test.
    const before = sha(PREFERENCES);
    const copy = path.join(mkdtempSync(path.join(tmpdir(), 'hcg-')), 'preferences.ts');
    writeFileSync(
      copy,
      readFileSync(PREFERENCES, 'utf8').replace(/ALLOWED_PREF_KEYS/g, 'RENAMED_BY_THIS_TEST'),
      'utf8',
    );
    expect(readFileSync(copy, 'utf8')).not.toContain('ALLOWED_PREF_KEYS');

    const { code, out } = runGate([`--preferences=${copy}`]);
    expect(code, out).toBe(2);
    expect(out).toMatch(/COULD NOT CHECK/);
    expect(out).toMatch(/ALLOWED_PREF_KEYS is not in/);

    expect(sha(PREFERENCES), 'the real preference source was touched').toBe(before);
  });

  it('still exits 2 when the declaration is there but parses to nothing', () => {
    // The other half, and the one that matters more: a file that EXISTS and
    // whose constant is present but empty would let a naive gate report a
    // clean over an empty forbidden set — the vacuous pass, arriving inside
    // the gate written to catch vacuous passes.
    const copy = path.join(mkdtempSync(path.join(tmpdir(), 'hcg-')), 'preferences.ts');
    const src = readFileSync(PREFERENCES, 'utf8');
    const start = src.indexOf('[', src.indexOf('ALLOWED_PREF_KEYS'));
    const end = src.indexOf(']', start);
    writeFileSync(copy, `${src.slice(0, start)}[${src.slice(end)}`, 'utf8');

    const { code, out } = runGate([`--preferences=${copy}`]);
    expect(code, out).toBe(2);
    expect(out).toMatch(/COULD NOT CHECK/);
  });
});
