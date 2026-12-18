/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS by
   necessity: this file is loaded directly by the Electron binary, not by the
   bundler, so it cannot use ESM import syntax. */
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * REAL Electron main-process harness for FINISH.md P0-112 / P3-160.
 *
 * Built on the harness 30D wrote for P0-95, for the same reason it wrote one:
 * the behaviour under test is startup-ORDERED, and a vitest worker is a Node
 * process with a fake `electron` module where the ordering cannot be got wrong.
 * Signing in as the local owner is startup-ordered twice over — the credential
 * has to exist before the login runs, and the login stores its tokens through
 * `safeStorage`, which 30D established returns FALSE before `app.whenReady()`
 * on Windows.
 *
 * What this proves that mocks cannot:
 *   1. The compiled resolver, running inside a real main process, points at the
 *      directory the SERVER was told to use — including when RIGRUN_DATA_DIR
 *      redirects it. `process.env` and `os.homedir()` are the real ones.
 *   2. `auth:login-local`, registered through the real `ipcMain`, reads a
 *      credential from that directory and completes a real HTTP login against
 *      a server this harness starts itself, on its own port.
 *   3. The tokens it stores round-trip through the real `safeStorage` and the
 *      real `electron-store`, after ready — i.e. the sign-in actually leaves a
 *      usable session behind rather than throwing on encryption.
 *   4. A credential in the HOME directory while RIGRUN_DATA_DIR points
 *      elsewhere is NOT accepted, and the failure names the path it searched.
 *
 * Honest limits, stated rather than papered over: this is not a packaged app
 * (no installer, no code signature, no `asar`), and the login peer is a stub
 * HTTP server, not the Go binary. What it is NOT is a mock of Electron.
 *
 * Emits a single JSON line prefixed with RIGRUN_CRED_HARNESS_RESULT= and exits.
 * Writes only into directories supplied by the caller.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { app, ipcMain, safeStorage } = require('electron');

const DIST = path.resolve(__dirname, '../../../dist-electron/main');

const result = {
  /** What safeStorage reported BEFORE ready, for the record (30D's finding). */
  preReadyEncryptionAvailable: null,
  preReadyEncryptionError: null,
  /** Path the compiled resolver produced with RIGRUN_DATA_DIR set. */
  resolvedCredentialPath: null,
  /** Path it produced with the variable unset. */
  resolvedCredentialPathNoEnv: null,
  homeDir: null,
  /** Did auth:login-local get registered on the real ipcMain? */
  handlerRegistered: false,
  /** Outcome of the real login against the stub server. */
  loginSuccess: null,
  loginRole: null,
  loginUserID: null,
  loginExpiresAt: null,
  loginError: null,
  /** The username/password the stub server actually received. */
  serverSawUsername: null,
  serverSawPassword: null,
  /** Did the returned object leak the password to the renderer? */
  leakedPassword: false,
  /** Did the session survive a round-trip through real encrypted storage? */
  tokenRoundTrip: null,
  encryptionAvailableAfterReady: null,
  /** Second run: credential only in HOME while the env var points elsewhere. */
  wrongPlaceSuccess: null,
  wrongPlaceReason: null,
  wrongPlaceErrorNamesSearchedPath: null,
  error: null,
};

function emit() {
  process.stdout.write('RIGRUN_CRED_HARNESS_RESULT=' + JSON.stringify(result) + '\n');
}

function fail(err) {
  result.error = String((err && err.stack) || err);
  emit();
  app.exit(1);
}

const userDataDir = process.env.RIGRUN_HARNESS_USERDATA;
const dataDir = process.env.RIGRUN_HARNESS_DATADIR;
const fakeHome = process.env.RIGRUN_HARNESS_HOME;
if (!userDataDir || !dataDir || !fakeHome) {
  result.error = 'RIGRUN_HARNESS_USERDATA / _DATADIR / _HOME were not all set';
  emit();
  app.exit(2);
}
app.setPath('userData', userDataDir);

// The home directory is moved so that a resolver which ignores RIGRUN_DATA_DIR
// lands somewhere empty and controlled rather than in the developer's real
// ~/.rigrun. `os.homedir()` reads these on every call.
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;

// --- phase 1: before app.whenReady() ---------------------------------------

try {
  result.preReadyEncryptionAvailable = safeStorage.isEncryptionAvailable();
} catch (err) {
  result.preReadyEncryptionError = String((err && err.message) || err);
}

// --- phase 2: after app.whenReady() ----------------------------------------

app.whenReady().then(async () => {
  let server = null;
  try {
    result.encryptionAvailableAfterReady = safeStorage.isEncryptionAvailable();

    // A stub of the Go server's POST /v1/auth/login. Bound to 127.0.0.1 on an
    // EPHEMERAL port chosen by the OS: this harness must never touch the live
    // backend on 8787, and must not collide with a peer agent's test server.
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/auth/login') {
          let parsed = {};
          try {
            parsed = JSON.parse(body);
          } catch {
            /* recorded as nulls below */
          }
          result.serverSawUsername = parsed.username ?? null;
          result.serverSawPassword = parsed.password ?? null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          // EXACTLY authapi.LoginSuccessResponse (go-server/internal/server/
          // authapi/service.go). Writing the shape the desktop WISHED for is
          // how the mismatch survived: the role and the expiry live under
          // "user" and "expires_in", not at the top level.
          res.end(
            JSON.stringify({
              access_token: 'harness-access',
              refresh_token: 'harness-refresh',
              token_type: 'Bearer',
              expires_in: 900,
              user: { id: 'harness-owner', username: 'local-owner', role: 'admin' },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;

    // The compiled main process reads this at import time (constants.ts), so it
    // is set before anything below is required.
    process.env.RIGRUN_SERVER_URL = `http://127.0.0.1:${port}`;
    process.env.RIGRUN_DATA_DIR = dataDir;

    const credentials = require(path.join(DIST, 'local-credential.js'));
    result.homeDir = require('os').homedir();
    result.resolvedCredentialPath = credentials.localCredentialPath();

    // The credential the server would have provisioned, in the directory the
    // server was told to use.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      credentials.localCredentialPath(),
      JSON.stringify({
        user_id: 'harness-owner',
        username: 'local-owner',
        password: 'harness-provisioned-secret',
      }),
      'utf8',
    );

    // Register the real IPC handlers on the real ipcMain, then invoke the
    // handler the way Electron would.
    const invocations = new Map();
    const realHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, fn) => {
      invocations.set(channel, fn);
      return realHandle(channel, fn);
    };

    const authIpc = require(path.join(DIST, 'ipc/auth.js'));
    const register = authIpc.registerAuthHandlers || authIpc.default;
    // The trusted-sender check needs a window registered; the harness has none,
    // so it is neutralised here and is not what this harness is testing.
    const security = require(path.join(DIST, 'ipc/security.js'));
    security.assertTrustedSender = () => {};
    register();

    const handler = invocations.get('auth:login-local');
    result.handlerRegistered = typeof handler === 'function';
    if (!result.handlerRegistered) throw new Error('auth:login-local was never registered');

    const login = await handler({});
    result.loginSuccess = login.success === true;
    result.loginRole = login.session ? login.session.role : null;
    result.loginUserID = login.session ? login.session.userId : null;
    result.loginExpiresAt = login.session ? login.session.expiresAt : null;
    result.loginError = login.error ?? null;
    result.leakedPassword = JSON.stringify(login).includes('harness-provisioned-secret');

    // The session must have survived real OS-encrypted storage. Read it back
    // the way the app does, through the same handler surface.
    const getHandler = invocations.get('auth:get-stored-tokens');
    if (typeof getHandler === 'function') {
      const session = await getHandler({});
      result.tokenRoundTrip =
        session && session.accessToken === 'harness-access' ? 'round-tripped' : JSON.stringify(session);
    } else {
      result.tokenRoundTrip = 'no-get-stored-tokens-handler';
    }

    // --- the P3-160 case: credential in HOME, env var pointing elsewhere ---
    fs.rmSync(credentials.localCredentialPath(), { force: true });
    fs.mkdirSync(path.join(fakeHome, '.rigrun'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.rigrun', 'local-credential.json'),
      JSON.stringify({ username: 'local-owner', password: 'home-directory-secret' }),
      'utf8',
    );
    const wrongPlace = await handler({});
    result.wrongPlaceSuccess = wrongPlace.success === true;
    result.wrongPlaceReason = wrongPlace.reason ?? null;
    result.wrongPlaceErrorNamesSearchedPath =
      typeof wrongPlace.error === 'string' && wrongPlace.error.includes(dataDir);

    // And with the variable removed, the resolver must fall back to home.
    delete process.env.RIGRUN_DATA_DIR;
    result.resolvedCredentialPathNoEnv = credentials.localCredentialPath();

    emit();
    server.close();
    app.exit(0);
  } catch (err) {
    if (server) {
      try {
        server.close();
      } catch {
        /* shutting down anyway */
      }
    }
    fail(err);
  }
});

// Never let a hung startup wedge the test runner.
setTimeout(() => {
  result.error = result.error || 'harness timed out before app.whenReady()';
  emit();
  app.exit(3);
}, 45_000);
