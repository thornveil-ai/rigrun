// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-112 / P3-160 — signing in as the local owner, proved in a REAL
 * Electron main process.
 *
 * `local-credential.test.ts` and `auth-login-local.test.ts` cover the decision
 * table against a fake Electron. They cannot cover the part that is
 * startup-ordered: 30D established that `safeStorage.isEncryptionAvailable()`
 * returns FALSE before `app.whenReady()` on Windows, and `auth:login-local`
 * stores the session it obtains through `safeStorage`. A sign-in that succeeds
 * and then cannot keep its tokens is not a sign-in, and there is no moment
 * inside a vitest worker at which that can be got wrong.
 *
 * So this spawns the real `electron` binary on
 * `__tests__/local-credential-startup.electron.cjs`, which requires the
 * COMPILED main-process modules, uses the real `ipcMain`, the real
 * `safeStorage` and the real `electron-store` in an isolated userData
 * directory, and logs in over real HTTP against a stub server the harness
 * starts on an OS-assigned ephemeral port — never Jesse's live 8787.
 *
 * Honest limit, in the same spirit as the harness this is modelled on: it is
 * still not a packaged build. `app.isPackaged` is false, there is no installer
 * and no code signature, and the login peer is a stub rather than the Go
 * binary. The Go half — that omitting `-no-auth` provisions the credential and
 * adopts pre-authentication conversations — is proved separately, against the
 * real server binary, in `go-server/cmd/serve/desktop_launch_e2e_test.go`.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');
const HARNESS = path.join(__dirname, 'local-credential-startup.electron.cjs');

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

interface HarnessResult {
  preReadyEncryptionAvailable: boolean | null;
  preReadyEncryptionError: string | null;
  resolvedCredentialPath: string | null;
  resolvedCredentialPathNoEnv: string | null;
  homeDir: string | null;
  handlerRegistered: boolean;
  loginSuccess: boolean | null;
  loginRole: string | null;
  loginUserID: string | null;
  loginExpiresAt: number | null;
  loginError: string | null;
  serverSawUsername: string | null;
  serverSawPassword: string | null;
  leakedPassword: boolean;
  tokenRoundTrip: string | null;
  encryptionAvailableAfterReady: boolean | null;
  wrongPlaceSuccess: boolean | null;
  wrongPlaceReason: string | null;
  wrongPlaceErrorNamesSearchedPath: boolean | null;
  error: string | null;
}

// ---------------------------------------------------------------------------
// index.ts call order. The Electron harness below exercises the credential
// modules; it does not load index.ts, where the LOUD half of P0-112 lives. That
// half is an ordering property of the source, so it is asserted against the
// source — the same choice, for the same reason, as the P0-95 block in
// startup-order.test.ts.
// ---------------------------------------------------------------------------

describe('P0-112 the missing-credential alarm is raised where it can be seen', () => {
  const source = readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
  // index.ts explains at length why the old condition was wrong, so it NAMES
  // the identifier it removed. An assertion that the identifier is gone has to
  // read the code, not the essay about the code.
  const code = source
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .join('\n');
  const at = (needle: string) => {
    const idx = source.indexOf(needle);
    if (idx < 0) throw new Error(`index.ts no longer contains ${needle}`);
    return idx;
  };

  it('starts the credential watch after the startup-notice sink is registered', () => {
    // backend-process.ts can PARK exactly one notice, so a notice raised before
    // index.ts registers its sink would silently discard whatever startBackend()
    // had already left there (a port it had to move to, for instance). After
    // registration, notices are delivered straight through.
    expect(at('watchLocalCredential({')).toBeGreaterThan(at('onStartupNotice('));
  });

  it('starts it after the window exists, so a dialog has something to sit over', () => {
    expect(at('watchLocalCredential({')).toBeGreaterThan(at('createMainWindow()'));
  });

  it('only alarms when this process started a local server', () => {
    // A remote or shared backend has no local credential to provision, so its
    // absence says nothing. Alarming there is a false alarm, and false alarms
    // are how a real one gets ignored. Which sentence each case produces is
    // asserted behaviourally in local-credential-watch.test.ts; what is a
    // source property, and is asserted here, is that index.ts passes the
    // distinction in at all.
    expect(source).toContain("isLocalServer: effectiveMode === 'local' && serverEnabled");
  });

  // -------------------------------------------------------------------------
  // P0-161. THE ASSERTION THAT USED TO BE HERE PINNED THE DEFECT IN PLACE.
  //
  // It read, verbatim:
  //
  //	expect(source).toContain(
  //	  "if (effectiveMode === 'local' && serverEnabled && backendReady) {",
  //	);
  //
  // backendReady was the result of a 30-second blocking health probe, against
  // a server measured at 47 and 175 seconds of cold start. So on the launches
  // that mattered it was FALSE, the guard did not run, and the user got the
  // exact symptom the guard's own comment names — "a sign-in form for a server
  // on their own computer, with no account to type into it" — with nothing
  // said. The test asserted the presence of the condition that switched the
  // alarm off.
  //
  // What replaces it asserts the PROPERTY rather than the expression: the check
  // is driven by the backend saying it is ready, over a channel with no
  // deadline, so it can fire however late the server is.
  // -------------------------------------------------------------------------
  // The BEHAVIOUR — which outcome produces which sentence, and that a slow-but-
  // reporting server produces none — is proved in
  // local-credential-watch.test.ts against the real module. It cannot be proved
  // here, and the attempt to prove it here by matching source text is what
  // pinned the defect. What remains asserted from the source is only what is
  // genuinely a source property: the wiring, and the order.
  it('hands the credential watch the readiness subscription, not a one-shot boolean', () => {
    expect(source).toContain('watchLocalCredential({');
    expect(source).toContain('subscribe: onBackendReadiness');
    expect(
      code,
      'the credential check is gated on a probe result again; that boolean is false ' +
        'in exactly the case the alarm exists for',
    ).not.toContain('backendReady');
  });

  it('has no blocking health probe left on the startup path', () => {
    // P0-165: the probe was awaited BEFORE createMainWindow(), so its whole
    // budget was spent with nothing on screen. Measured 46 seconds to first
    // window. Any reintroduction of an awaited wait here puts it back.
    expect(
      source,
      'waitForBackend is back on the startup path, and with it the blank screen',
    ).not.toContain('waitForBackend');
    expect(
      source,
      'the readiness watch is being awaited, which makes it a blocking wait again',
    ).not.toContain('await startBackendReadinessWatch');
  });

  it('creates the window before it starts watching the backend', () => {
    expect(
      at('createMainWindow()'),
      'the window is created after the backend watch begins; P0-165 is that the ' +
        'window must not wait on the backend at all',
    ).toBeLessThan(at('startBackendReadinessWatch('));
  });
});

let harness: HarnessResult | null = null;
let harnessStdout = '';
let harnessStderr = '';
let harnessStatus: number | null = null;
let dataDir = '';
let fakeHome = '';

const maybe = canRunElectron() ? describe : describe.skip;

maybe('P0-112 signing in as the local owner, in a real Electron main process', () => {
  beforeAll(() => {
    execFileSync('npx', ['tsc', '-p', 'electron/tsconfig.harness.json'], {
      cwd: REPO,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });

    const userData = mkdtempSync(path.join(tmpdir(), 'rigrun-cred-ud-'));
    dataDir = mkdtempSync(path.join(tmpdir(), 'rigrun-cred-data-'));
    fakeHome = mkdtempSync(path.join(tmpdir(), 'rigrun-cred-home-'));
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
        .find((l) => l.startsWith('RIGRUN_CRED_HARNESS_RESULT='));
      if (line) {
        harness = JSON.parse(line.slice('RIGRUN_CRED_HARNESS_RESULT='.length)) as HarnessResult;
      }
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

  it('resolves the credential into the directory the server was told to use', () => {
    // P3-160. The harness set RIGRUN_DATA_DIR and moved the home directory
    // somewhere else entirely, so a resolver that ignored the variable would
    // produce a path under the home directory instead.
    const r = requireHarness();
    expect(r.resolvedCredentialPath).toBe(path.join(dataDir, 'local-credential.json'));
    expect(r.resolvedCredentialPath?.startsWith(r.homeDir ?? '\0')).toBe(false);
  });

  it('falls back to <home>/.rigrun when the variable is removed', () => {
    const r = requireHarness();
    expect(r.resolvedCredentialPathNoEnv).toBe(
      path.join(fakeHome, '.rigrun', 'local-credential.json'),
    );
  });

  it('registers auth:login-local on the real ipcMain', () => {
    expect(requireHarness().handlerRegistered).toBe(true);
  });

  it('signs in as the local owner over real HTTP, with no typing', () => {
    const r = requireHarness();
    expect(r.loginError, r.loginError ?? '').toBeNull();
    expect(r.loginSuccess).toBe(true);
    expect(r.loginRole).toBe('admin');
  });

  it('reports WHO it signed in as, from the body the server really sends', () => {
    // Found by this harness. The main process declared the login response as
    // { user_id, role, expires_at } at the top level; authapi sends
    // { user: { id, username, role }, expires_in }. Nothing had ever read those
    // fields against a live response, because until P0-112 the desktop never
    // logged in. The session therefore reported role '' and userId '' — and the
    // renderer's RBAC derives from session.role.
    const r = requireHarness();
    expect(r.loginUserID).toBe('harness-owner');
    // expires_in 900s, converted to an absolute instant. Zero is what
    // useAuth.ts reads as "never schedule a refresh".
    expect(r.loginExpiresAt).toBeGreaterThan(Date.now());
  });

  it('goes through the ordinary login endpoint with the provisioned credential', () => {
    // A side channel would bypass sessions, refresh rotation, revocation and
    // MFA. The stub server records what it was actually sent.
    const r = requireHarness();
    expect(r.serverSawUsername).toBe('local-owner');
    expect(r.serverSawPassword).toBe('harness-provisioned-secret');
  });

  it('never hands the credential back to the renderer', () => {
    expect(requireHarness().leakedPassword).toBe(false);
  });

  it('leaves a usable session behind, through real OS-encrypted storage', () => {
    // The startup-ordering claim, and the reason this harness exists: the
    // sign-in happens after app.whenReady(), where safeStorage works. 30D
    // proved it does not before.
    const r = requireHarness();
    expect(r.encryptionAvailableAfterReady).toBe(true);
    expect(r.tokenRoundTrip).toBe('round-tripped');
  });

  it('refuses a credential sitting in the home directory when the data dir moved', () => {
    // The P3-160 failure, inverted: a credential that IS on the machine but in
    // the place the server was not told to use must not be accepted, because
    // accepting it would mean the app and the server disagree about identity.
    const r = requireHarness();
    expect(r.wrongPlaceSuccess).toBe(false);
    expect(r.wrongPlaceReason).toBe('missing');
  });

  it('names the directory it searched when it finds nothing', () => {
    // NO SILENT FALL-THROUGH. "No local credential on this machine" is the
    // message that let this hide; the path is what makes it actionable.
    expect(requireHarness().wrongPlaceErrorNamesSearchedPath).toBe(true);
  });

  it('records what safeStorage reported before ready, for the record', () => {
    const r = requireHarness();
    console.log(
      `[P0-112] safeStorage.isEncryptionAvailable() before app.whenReady() on ` +
        `${process.platform}: ${JSON.stringify(r.preReadyEncryptionAvailable)}` +
        (r.preReadyEncryptionError ? ` (threw: ${r.preReadyEncryptionError})` : ''),
    );
    expect(
      typeof r.preReadyEncryptionAvailable === 'boolean' || r.preReadyEncryptionError,
    ).toBeTruthy();
  });
});
