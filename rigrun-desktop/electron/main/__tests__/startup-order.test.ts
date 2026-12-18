// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-95 — startup ordering, proved in a REAL Electron main process.
 *
 * cert-pinning.test.ts covers the decision table against a fake Electron. It
 * cannot cover the thing that actually shipped broken, because the defect was
 * that a module-scope expression ran at a moment when a real Electron API was
 * not yet usable. There is no such moment inside a vitest worker.
 *
 * So this spawns the real `electron` binary on
 * __tests__/startup-order.electron.cjs, which requires the COMPILED main
 * process modules, uses the real safeStorage and the real electron-store in an
 * isolated userData directory, and reports what it observed.
 *
 * Honest limit: this is still not a packaged app. It forces `app.isPackaged`
 * to true rather than being installed from an installer, and it invokes the
 * verify-proc callback itself rather than making Chromium invoke it against a
 * live TLS peer. What it does establish is the ordering, the availability of
 * safeStorage before and after ready, and that a pin round-tripped through
 * real OS-encrypted storage reaches the real callback and changes its answer.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');
const HARNESS = path.join(__dirname, 'startup-order.electron.cjs');

function electronBinary(): string | null {
  // The electron package records its binary's name in path.txt, relative to
  // its own dist/. Read that rather than require()-ing the package, so this
  // file needs no CommonJS interop.
  try {
    const pkgDir = path.join(REPO, 'node_modules', 'electron');
    const rel = readFileSync(path.join(pkgDir, 'path.txt'), 'utf8').trim();
    const bin = path.join(pkgDir, 'dist', rel);
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

/**
 * Electron needs a display server. Windows and macOS always have one; on Linux
 * the harness is skipped unless DISPLAY/WAYLAND_DISPLAY is present, rather than
 * failing in a way that looks like a product defect.
 */
function canRunElectron(): boolean {
  if (electronBinary() === null) return false;
  if (process.platform === 'linux') {
    return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  }
  return true;
}

interface HarnessResult {
  preReadyEncryptionAvailable: boolean | null;
  preReadyEncryptionError: string | null;
  preReadyPrefReads: string[];
  postReadyPrefReads: string[];
  forcedPackaged: boolean;
  pinCountAfterSetup: number | string | null;
  verifyProcRegistered: boolean;
  verdictMatchingPin: number | string | null;
  verdictMismatchedPin: number | string | null;
  verdictAfterSettingsSave: number | string | null;
  error: string | null;
}

// ---------------------------------------------------------------------------
// index.ts call order. The Electron harness above exercises cert-pinning.ts;
// it does not load index.ts, which is where the second half of the P0-95
// ordering lives. Certificate pinning must be set up AFTER the env-to-
// preference bootstrap (which is what seeds `cert_pins` on a first run) and
// BEFORE anything that touches the network. That is a property of the source,
// so it is asserted against the source.
// ---------------------------------------------------------------------------

describe('P0-95 startup call order in index.ts', () => {
  const source = readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
  const at = (needle: string) => {
    const idx = source.indexOf(needle);
    if (idx < 0) throw new Error(`index.ts no longer contains ${needle}`);
    return idx;
  };

  it('sets up pinning after preferences are bootstrapped from the environment', () => {
    expect(at('setupCertificatePinning()')).toBeGreaterThan(at('bootstrapPreferencesFromEnv()'));
  });

  it('sets up pinning after IPC handlers are registered', () => {
    expect(at('setupCertificatePinning()')).toBeGreaterThan(at('registerIpcHandlers()'));
  });

  it.each([
    ['the backend spawn', 'startBackend()'],
    // P0-161: the blocking health probe became a non-blocking readiness watch.
    // The ordering invariant is unchanged — pinning must be set up before
    // anything touches the network — so only the name of the call moved.
    ['the backend readiness watch', 'startBackendReadinessWatch('],
    ['window creation', 'createMainWindow()'],
    ['the auto-updater', 'setupAutoUpdater('],
  ])('sets up pinning before %s', (_label, needle) => {
    expect(at('setupCertificatePinning()')).toBeLessThan(at(needle));
  });

  it('calls setupCertificatePinning from inside the whenReady handler', () => {
    const ready = at('app.whenReady()');
    expect(at('setupCertificatePinning()')).toBeGreaterThan(ready);
  });
});

let harness: HarnessResult | null = null;
let harnessStdout = '';
let harnessStderr = '';
let harnessStatus: number | null = null;

const maybe = canRunElectron() ? describe : describe.skip;

maybe('P0-95 startup ordering in a real Electron main process', () => {
  beforeAll(() => {
    // The harness requires the COMPILED main process, so compile it first.
    // tsconfig.harness.json excludes __tests__: the shipping code has to be
    // buildable here even when a test file does not typecheck, or the
    // reverted-code evidence run cannot be produced at all.
    execFileSync('npx', ['tsc', '-p', 'electron/tsconfig.harness.json'], {
      cwd: REPO,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });

    const userData = mkdtempSync(path.join(tmpdir(), 'rigrun-harness-'));
    try {
      const run = spawnSync(electronBinary() as string, [HARNESS], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 120_000,
        env: {
          ...process.env,
          RIGRUN_HARNESS_USERDATA: userData,
          // Keep the harness's own posture neutral.
          RIGRUN_CERT_PINS: '',
          RIGRUN_CERT_PIN_REQUIRED: '',
          ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
        },
      });
      harnessStdout = run.stdout ?? '';
      harnessStderr = run.stderr ?? '';
      harnessStatus = run.status;
      const line = harnessStdout
        .split(/\r?\n/)
        .find((l) => l.startsWith('RIGRUN_HARNESS_RESULT='));
      if (line) harness = JSON.parse(line.slice('RIGRUN_HARNESS_RESULT='.length)) as HarnessResult;
    } finally {
      rmSync(userData, { recursive: true, force: true });
    }
  }, 180_000);

  function requireHarness(): HarnessResult {
    if (!harness) {
      throw new Error(
        `harness produced no result (exit=${harnessStatus})\n` +
          `--- stdout ---\n${harnessStdout}\n--- stderr ---\n${harnessStderr}`,
      );
    }
    return harness;
  }

  it('ran and reported no internal error', () => {
    const r = requireHarness();
    expect(r.error, r.error ?? '').toBeNull();
  });

  it('reaches production mode, where the pin actually applies', () => {
    expect(requireHarness().forcedPackaged).toBe(true);
  });

  it('does not read the pin preference before app.whenReady()', () => {
    const r = requireHarness();
    expect(
      r.preReadyPrefReads,
      'requiring cert-pinning read encrypted preferences before the app was ready — ' +
        'exactly the module-scope evaluation P0-95 is about',
    ).toEqual([]);
  });

  it('reads the pin preference after the app is ready', () => {
    expect(requireHarness().postReadyPrefReads).toContain('cert_pins');
  });

  it('loads a pin written through real safeStorage into the live verify proc', () => {
    const r = requireHarness();
    expect(r.verifyProcRegistered).toBe(true);
    expect(r.pinCountAfterSetup).toBe(1);
  });

  it('the real verify-proc callback accepts a matching certificate', () => {
    // 0 == OK in Chromium's certificate verify callback.
    expect(requireHarness().verdictMatchingPin).toBe(0);
  });

  it('the real verify-proc callback refuses a mismatched certificate', () => {
    // -2 == FAILED.
    expect(requireHarness().verdictMismatchedPin).toBe(-2);
  });

  it('a pin saved after startup takes effect without a restart', () => {
    // The pin was replaced; the previously-accepted certificate must now fail.
    expect(requireHarness().verdictAfterSettingsSave).toBe(-2);
  });

  it('records what safeStorage reports before ready, for the record', () => {
    const r = requireHarness();
    // Not asserted as true or false: it is platform-dependent, and the point
    // of P0-95 is that code must not DEPEND on it. Surfaced so a regression in
    // the platform's behaviour is visible in the test output.
    console.log(
      `[P0-95] safeStorage.isEncryptionAvailable() before app.whenReady() on ` +
        `${process.platform}: ${JSON.stringify(r.preReadyEncryptionAvailable)}` +
        (r.preReadyEncryptionError ? ` (threw: ${r.preReadyEncryptionError})` : ''),
    );
    expect(typeof r.preReadyEncryptionAvailable === 'boolean' || r.preReadyEncryptionError).toBeTruthy();
  });
});
