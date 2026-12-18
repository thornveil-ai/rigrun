// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1760 / P0-1761, in a REAL Electron main process.
 *
 * `p0-2000-credential-reissue-is-refused-unless-unusable.test.ts` covers the
 * decision table against a fake Electron, and the renderer files cover what a
 * person sees. Neither can cover the part that only exists in a real main
 * process: these handlers are registered on the real `ipcMain`, resolve their
 * path through the real `process.env` and `os.homedir()`, and RENAME A FILE ON
 * DISK. The cost of getting the rename wrong is a destroyed secret and a broken
 * device pairing, which is a poor thing to have proved only against a mock.
 *
 * The harness is `p0-2005-credential-ipc.electron.cjs`; its own header states
 * what it does and does not do. The two limits worth repeating here:
 *
 *   - NO SERVER, and `RIGRUN_SERVER_URL` is never set. Every outcome measured
 *     is decided before any HTTP request would be made.
 *   - `restartBackendNow` is replaced with a recorder, so nothing spawns the Go
 *     backend. What is asserted is that the handler ASKS, with the reason it
 *     claims.
 *
 * AND THE LIMIT THAT MATTERS MOST: this is not a packaged build. No installer,
 * no signature, no asar, `app.isPackaged === false`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');
const HARNESS = path.join(__dirname, 'p0-2005-credential-ipc.electron.cjs');

/**
 * A LANE-PRIVATE build directory, deleted in afterAll.
 *
 * Not `dist-electron`: that is the SHIP build, `npm run build:electron` wipes
 * it, electron-builder packages everything inside it, and a peer agent may be
 * mid-build in it while this runs. A stray build directory left in the tree is
 * not free either -- one left by a peer this wave put 159 lint errors into the
 * gate, against a baseline of 68 -- so this one is removed whether the cases
 * pass or fail.
 */
const BUILD = path.join(REPO, '.64a-build');

function electronBinary(): string | null {
  try {
    const pkgDir = path.join(REPO, 'node_modules', 'electron');
    const rel = readFileSync(path.join(pkgDir, 'path.txt'), 'utf8').trim();
    const bin = path.join(pkgDir, 'dist', rel);
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

function canRunElectron(): boolean {
  if (electronBinary() === null) return false;
  if (process.platform === 'linux') {
    return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  }
  return true;
}

interface Status {
  ok: boolean;
  path: string;
  reason?: string;
  message?: string;
  reissuable?: boolean;
}

interface HarnessResult {
  resolvedCredentialPath: string | null;
  statusHandlerRegistered: boolean;
  reissueHandlerRegistered: boolean;
  malformedStatus: Status | null;
  reissueOk: boolean | null;
  reissueError: string | null;
  quarantinedTo: string | null;
  credentialGoneAfterReissue: boolean | null;
  quarantineHoldsOriginalBytes: boolean | null;
  restartAskedWithReason: string | null;
  refusedOnGoodCredential: boolean | null;
  refusalError: string | null;
  goodCredentialUntouched: boolean | null;
  noQuarantineWritten: boolean | null;
  loginLocalReasonMalformed: string | null;
  loginLocalReasonMissing: string | null;
  backendRestartedChannel: string | null;
  error: string | null;
}

let harness: HarnessResult | null = null;
let harnessStdout = '';
let harnessStderr = '';
let harnessStatus: number | null = null;

const maybe = canRunElectron() ? describe : describe.skip;

maybe('the credential IPC, in a real Electron main process (P0-1760 / P0-1761)', () => {
  beforeAll(() => {
    execFileSync(
      'npx',
      ['tsc', '-p', 'electron/tsconfig.harness.json', '--outDir', BUILD],
      { cwd: REPO, stdio: 'pipe', shell: process.platform === 'win32' },
    );

    const userData = mkdtempSync(path.join(tmpdir(), 'rigrun-64a-ud-'));
    const dataDir = mkdtempSync(path.join(tmpdir(), 'rigrun-64a-data-'));
    const fakeHome = mkdtempSync(path.join(tmpdir(), 'rigrun-64a-home-'));
    try {
      const run = spawnSync(electronBinary() as string, [HARNESS], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 120_000,
        env: {
          ...process.env,
          RIGRUN_HARNESS_USERDATA: userData,
          RIGRUN_HARNESS_DATADIR: dataDir,
          RIGRUN_HARNESS_HOME: fakeHome,
          RIGRUN_HARNESS_DIST: path.join(BUILD, 'main'),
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
        .find((l) => l.startsWith('RIGRUN_CRED_IPC_RESULT='));
      if (line) {
        harness = JSON.parse(line.slice('RIGRUN_CRED_IPC_RESULT='.length)) as HarnessResult;
      }
    } finally {
      rmSync(userData, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 240_000);

  afterAll(() => {
    rmSync(BUILD, { recursive: true, force: true });
  });

  function required(): HarnessResult {
    if (!harness) {
      throw new Error(
        `harness produced no result (exit=${harnessStatus})\n` +
          `--- stdout ---\n${harnessStdout}\n--- stderr ---\n${harnessStderr}`,
      );
    }
    if (harness.error) throw new Error(`harness reported: ${harness.error}`);
    return harness;
  }

  it('registers both handlers on the real ipcMain', () => {
    const h = required();
    expect(h.statusHandlerRegistered).toBe(true);
    expect(h.reissueHandlerRegistered).toBe(true);
    // P0-1762's push channel, named from the compiled module rather than
    // retyped here, so a rename fails this instead of going silent.
    expect(h.backendRestartedChannel).toBe('auth:backend-restarted');
  });

  it('classifies a genuinely malformed file as malformed AND re-issuable', () => {
    const h = required();
    expect(h.malformedStatus).not.toBeNull();
    const s = h.malformedStatus as Status;
    expect(s.ok).toBe(false);
    expect(s.reason).toBe('malformed');
    expect(s.reissuable).toBe(true);
    // The sentence names the real resolved path, which is the fact that lived
    // only in a log before this row.
    expect(s.message).toContain(h.resolvedCredentialPath as string);
  });

  it('auth:login-local carries the reason across the surface the bridge invokes', () => {
    const h = required();
    // THE P0-1760 CLAIM, measured on the real handler rather than on a stub of
    // it: the reason was always being returned; nothing declared it.
    expect(h.loginLocalReasonMissing).toBe('missing');
    expect(h.loginLocalReasonMalformed).toBe('malformed');
  });

  it('the reissue MOVES the file: gone from its path, bytes preserved beside it', () => {
    const h = required();
    expect(h.reissueOk, h.reissueError ?? '').toBe(true);
    expect(h.credentialGoneAfterReissue).toBe(true);
    expect(
      h.quarantineHoldsOriginalBytes,
      'the credential was DELETED rather than moved aside. It is a secret the user ' +
        'may have copied, and go-server warns a device may be paired with it.',
    ).toBe(true);
    expect(h.quarantinedTo).toBe(`${h.resolvedCredentialPath}.unusable`);
  });

  it('and asks the supervisor to restart, naming why', () => {
    const h = required();
    expect(
      h.restartAskedWithReason,
      'the file was moved aside and nothing restarted the server, so the user is ' +
        'left looking at the same dead-server screen with the cure already applied.',
    ).toBe('credential-reissued');
  });

  it('REFUSES a credential that reads correctly, and leaves it byte-identical', () => {
    const h = required();
    expect(h.refusedOnGoodCredential).toBe(true);
    expect(h.refusalError).toMatch(/reads correctly/i);
    expect(
      h.goodCredentialUntouched,
      'a working credential was modified. A device paired with it has lost its ' +
        'pairing, for nothing.',
    ).toBe(true);
    expect(h.noQuarantineWritten).toBe(true);
  });
});
