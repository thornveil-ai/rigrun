/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS by
   necessity: this file is loaded directly by the Electron binary, not by the
   bundler, so it cannot use ESM import syntax. */
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * REAL Electron main-process harness for FINISH.md P0-1760 and P0-1761.
 *
 * Modelled on local-credential-startup.electron.cjs, and for the same reason
 * that one exists: a vitest worker is a Node process with a FAKE `electron`
 * module, and these handlers are registered on `ipcMain`, resolve their path
 * through the real `process.env` and `os.homedir()`, and RENAME A FILE ON DISK.
 * A mock cannot prove any of that, and the cost of the rename being wrong is a
 * destroyed secret.
 *
 * WHAT THIS PROVES THAT MOCKS CANNOT
 *   1. `auth:local-credential-status` is registered on the real `ipcMain` and,
 *      invoked as Electron would invoke it, classifies a genuinely malformed
 *      file on disk as `malformed` + `reissuable`, with a sentence naming the
 *      real resolved path.
 *   2. `auth:reissue-local-credential` MOVES that file -- the credential is
 *      gone from its path and its bytes are at `<path>.unusable` -- and asks
 *      the supervisor to restart.
 *   3. Invoked again against a credential that READS CORRECTLY, it refuses and
 *      the file is byte-identical afterwards.
 *   4. `auth:login-local` returns the main process's `reason` across the same
 *      surface the preload bridge invokes, which is the field P0-1760 says was
 *      computed, logged and thrown away.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   - It never sets `RIGRUN_SERVER_URL` and never performs a login over HTTP.
 *     Every outcome measured here is decided BEFORE any request would be made,
 *     so no server is needed and none is started.
 *   - `restartBackendNow` is replaced with a recorder before `ipc/auth.js` is
 *     required. The real one spawns the Go backend, and a harness that spawns
 *     a server is a harness that can reach the owner's ports and profile. What
 *     is asserted is that the handler ASKS for the restart, with the reason it
 *     claims -- not that a Go process came up, which is a different subject
 *     with its own harness.
 *
 * HONEST LIMITS: this is not a packaged build. `app.isPackaged` is false, there
 * is no installer, no code signature and no asar.
 *
 * Emits a single JSON line prefixed with RIGRUN_CRED_IPC_RESULT= and exits.
 * Writes only into directories supplied by the caller.
 */

const path = require('path');
const fs = require('fs');
const { app, ipcMain } = require('electron');

const DIST = process.env.RIGRUN_HARNESS_DIST;

const result = {
  resolvedCredentialPath: null,
  statusHandlerRegistered: false,
  reissueHandlerRegistered: false,

  // (1) classification of a real malformed file
  malformedStatus: null,

  // (2) the reissue
  reissueOk: null,
  reissueError: null,
  quarantinedTo: null,
  credentialGoneAfterReissue: null,
  quarantineHoldsOriginalBytes: null,
  restartAskedWithReason: null,

  // (3) the refusal
  refusedOnGoodCredential: null,
  refusalError: null,
  goodCredentialUntouched: null,
  noQuarantineWritten: null,

  // (4) the reason crossing the IPC surface
  loginLocalReasonMalformed: null,
  loginLocalReasonMissing: null,

  // the push channel P0-1762 adds
  backendRestartedChannel: null,

  error: null,
};

function emit() {
  process.stdout.write('RIGRUN_CRED_IPC_RESULT=' + JSON.stringify(result) + '\n');
}

function fail(err) {
  result.error = String((err && err.stack) || err);
  emit();
  app.exit(1);
}

const userDataDir = process.env.RIGRUN_HARNESS_USERDATA;
const dataDir = process.env.RIGRUN_HARNESS_DATADIR;
const fakeHome = process.env.RIGRUN_HARNESS_HOME;
if (!userDataDir || !dataDir || !fakeHome || !DIST) {
  result.error = 'RIGRUN_HARNESS_USERDATA / _DATADIR / _HOME / _DIST were not all set';
  emit();
  app.exit(2);
}
app.setPath('userData', userDataDir);

// Moved so that a resolver which ignores RIGRUN_DATA_DIR lands somewhere empty
// and controlled rather than in the developer's real ~/.rigrun. This harness
// DELETES AND RENAMES the file it finds, so reaching the real profile would
// cost the owner their live credential.
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;
process.env.RIGRUN_DATA_DIR = dataDir;

const MALFORMED = '{ "username": "local-owner", "password": ';
const GOOD = JSON.stringify({
  user_id: 'harness-owner',
  username: 'local-owner',
  password: 'harness-provisioned-secret',
});

app.whenReady().then(async () => {
  try {
    const credentials = require(path.join(DIST, 'local-credential.js'));
    const credPath = credentials.localCredentialPath();
    result.resolvedCredentialPath = credPath;
    fs.mkdirSync(dataDir, { recursive: true });

    // Record the restart request instead of spawning the Go backend. Patched
    // on the module object BEFORE ipc/auth.js is required; tsc's CommonJS emit
    // is `(0, backend_process_1.restartBackendNow)(...)`, i.e. a property read
    // at call time, so this is the call the handler actually makes.
    const backendProcess = require(path.join(DIST, 'backend-process.js'));
    backendProcess.restartBackendNow = (reason) => {
      result.restartAskedWithReason = reason;
      return true;
    };

    const invocations = new Map();
    const realHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, fn) => {
      invocations.set(channel, fn);
      return realHandle(channel, fn);
    };

    // The trusted-sender check needs a registered window; this harness has
    // none, so it is neutralised. It is not what this harness measures --
    // p0-1740-every-ipc-handler-refuses-an-untrusted-sender.test.ts is.
    const security = require(path.join(DIST, 'ipc/security.js'));
    security.assertTrustedSender = () => {};

    const authIpc = require(path.join(DIST, 'ipc/auth.js'));
    result.backendRestartedChannel = authIpc.BACKEND_RESTARTED_CHANNEL ?? null;
    (authIpc.registerAuthHandlers || authIpc.default)();

    const status = invocations.get('auth:local-credential-status');
    const reissue = invocations.get('auth:reissue-local-credential');
    const loginLocal = invocations.get('auth:login-local');
    result.statusHandlerRegistered = typeof status === 'function';
    result.reissueHandlerRegistered = typeof reissue === 'function';

    // --- (4a) a MISSING credential names its reason -------------------------
    fs.rmSync(credPath, { force: true });
    const missingLogin = await loginLocal({});
    result.loginLocalReasonMissing = missingLogin.reason ?? null;

    // --- (1) a real malformed file on disk ----------------------------------
    fs.writeFileSync(credPath, MALFORMED, 'utf8');
    const malformed = await status({});
    result.malformedStatus = malformed;

    // --- (4b) and login-local reports the same reason -----------------------
    const malformedLogin = await loginLocal({});
    result.loginLocalReasonMalformed = malformedLogin.reason ?? null;

    // --- (2) the reissue actually moves the file ----------------------------
    const reissued = await reissue({});
    result.reissueOk = reissued.ok === true;
    result.reissueError = reissued.error ?? null;
    result.quarantinedTo = reissued.quarantinedTo ?? null;
    result.credentialGoneAfterReissue = !fs.existsSync(credPath);
    result.quarantineHoldsOriginalBytes =
      reissued.ok === true &&
      fs.existsSync(reissued.quarantinedTo) &&
      fs.readFileSync(reissued.quarantinedTo, 'utf8') === MALFORMED;

    // --- (3) and refuses a credential that reads correctly ------------------
    fs.rmSync(credentials.quarantinePath(), { force: true });
    fs.writeFileSync(credPath, GOOD, 'utf8');
    const refused = await reissue({});
    result.refusedOnGoodCredential = refused.ok === false;
    result.refusalError = refused.error ?? null;
    result.goodCredentialUntouched = fs.readFileSync(credPath, 'utf8') === GOOD;
    result.noQuarantineWritten = !fs.existsSync(credentials.quarantinePath());

    emit();
    app.exit(0);
  } catch (err) {
    fail(err);
  }
});
