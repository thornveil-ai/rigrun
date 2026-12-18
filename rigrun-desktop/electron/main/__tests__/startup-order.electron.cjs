/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS by
   necessity: this file is loaded directly by the Electron binary, not by the
   bundler, so it cannot use ESM import syntax. */
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * REAL Electron main-process harness for FINISH.md P0-95.
 *
 * Run by startup-order.test.ts via the actual `electron` binary. Not a vitest
 * file: the whole point is that the defect is a property of a real main
 * process's startup sequence, and a vitest worker is a Node process with a
 * fake `electron` module, where `safeStorage` and `app.whenReady()` do not
 * exist to get the order wrong with.
 *
 * What this proves that mocks cannot:
 *   1. What `safeStorage.isEncryptionAvailable()` actually returns BEFORE
 *      `app.whenReady()` on this platform.
 *   2. That requiring the compiled cert-pinning module does not read the pin
 *      preference at require time.
 *   3. That a pin written through real safeStorage + real electron-store, and
 *      loaded after ready, reaches the real `setCertificateVerifyProc`
 *      callback and makes it accept a matching remote certificate and refuse
 *      a mismatched one.
 *
 * Emits a single JSON line prefixed with RIGRUN_HARNESS_RESULT= and exits.
 * Writes into an isolated userData directory supplied by the caller, so it
 * never touches a developer's real RigRun configuration.
 */

const path = require('path');
const { app, safeStorage, session } = require('electron');

const DIST = path.resolve(__dirname, '../../../dist-electron/main');
const PIN_MATCH = 'sha256/HARNESSPINAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const PIN_OTHER = 'sha256/HARNESSPINBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';

/**
 * The host this harness asks about, and WHY THIS PROCESS IS POINTED AT IT.
 *
 * FINISH.md P3-2021. Pins describe ONE server -- the backend -- and the verify
 * proc now asks whether the connection it is judging IS that host. Before that
 * row, `server.example.mil` was refused on a fingerprint mismatch because the
 * proc consulted no host at all; with scoping, a process whose backend is the
 * default `http://localhost:8787` correctly treats `server.example.mil` as a
 * third party and falls through to CA validation.
 *
 * So the harness has to be a machine that HAS this backend, which is what an
 * operator with pins configured actually has. `RIGRUN_SERVER_URL` is read by
 * constants.ts at module scope, so it is set here, before anything requires
 * the compiled main-process modules.
 *
 * This is CONFIGURATION and is meant to be -- the distinction P0-1632 exists
 * for. An isolation variable the product reads as a signal is a defect; this
 * one is the deployment the test is describing.
 */
const PINNED_HOST = 'server.example.mil';
process.env.RIGRUN_SERVER_URL = 'https://' + PINNED_HOST;

const result = {
  preReadyEncryptionAvailable: null,
  preReadyEncryptionError: null,
  /** Preference reads observed while the app was NOT ready. */
  preReadyPrefReads: [],
  /** Preference reads observed after ready. */
  postReadyPrefReads: [],
  forcedPackaged: false,
  pinCountAfterSetup: null,
  verifyProcRegistered: false,
  verdictMatchingPin: null,
  verdictMismatchedPin: null,
  verdictAfterSettingsSave: null,
  error: null,
};

function emit() {
  process.stdout.write('RIGRUN_HARNESS_RESULT=' + JSON.stringify(result) + '\n');
}

// An isolated profile. Set before anything constructs an electron-store.
const userDataDir = process.env.RIGRUN_HARNESS_USERDATA;
if (!userDataDir) {
  result.error = 'RIGRUN_HARNESS_USERDATA was not set';
  emit();
  app.exit(2);
}
app.setPath('userData', userDataDir);

// --- phase 1: before app.whenReady() ---------------------------------------

try {
  result.preReadyEncryptionAvailable = safeStorage.isEncryptionAvailable();
} catch (err) {
  result.preReadyEncryptionError = String((err && err.message) || err);
}

// Instrument the compiled preferences module so every read is attributed to a
// readiness state. Both accessor names are wrapped: the fixed module calls
// readPreferenceOutcome, the pre-fix module called readPreferenceSafe, and the
// harness has to observe either.
const prefs = require(path.join(DIST, 'ipc/preferences.js'));
for (const name of ['readPreferenceOutcome', 'readPreferenceSafe']) {
  const original = prefs[name];
  if (typeof original !== 'function') continue;
  prefs[name] = function instrumented(key) {
    const bucket = app.isReady() ? result.postReadyPrefReads : result.preReadyPrefReads;
    bucket.push(key);
    return original.apply(this, arguments);
  };
}

// Requiring this is the moment the old code evaluated its pin set.
const certPinning = require(path.join(DIST, 'cert-pinning.js'));

// Snapshot what require() cost us, before anything else can add to it.
const preReadyReadsAtRequire = result.preReadyPrefReads.slice();

// --- phase 2: after app.whenReady() ----------------------------------------

app.whenReady().then(() => {
  try {
    // A packaged build is the case that matters: development mode short-
    // circuits localhost and never consults the pin at all.
    try {
      Object.defineProperty(app, 'isPackaged', { get: () => true, configurable: true });
      result.forcedPackaged = app.isPackaged === true;
    } catch {
      result.forcedPackaged = false;
    }

    // The user saved a pin in Settings -> Backend -> Advanced. Real
    // safeStorage, real electron-store, real on-disk encrypted value.
    prefs.writePreferenceSafe('cert_pins', PIN_MATCH);

    // Capture the callback the module hands to Chromium so the real decision
    // can be exercised. Chromium will not call it for us in a windowless run.
    let verifyProc = null;
    const originalSetter = session.defaultSession.setCertificateVerifyProc.bind(
      session.defaultSession,
    );
    session.defaultSession.setCertificateVerifyProc = (proc) => {
      verifyProc = proc;
      return originalSetter(proc);
    };

    certPinning.setupCertificatePinning();

    result.verifyProcRegistered = typeof verifyProc === 'function';
    result.pinCountAfterSetup =
      typeof certPinning.getLoadedPinCount === 'function'
        ? certPinning.getLoadedPinCount()
        : 'accessor-absent';

    const ask = (fingerprint) => {
      if (!verifyProc) return 'no-verify-proc';
      let out = 'callback-never-invoked';
      verifyProc(
        {
          hostname: PINNED_HOST,
          certificate: { fingerprint },
          verificationResult: 'net::OK',
          errorCode: 0,
        },
        (r) => {
          out = r;
        },
      );
      return out;
    };

    result.verdictMatchingPin = ask(PIN_MATCH);
    result.verdictMismatchedPin = ask(PIN_OTHER);

    // And the Settings field must be live: save a different pin and the
    // previously-accepted certificate must stop being accepted.
    prefs.writePreferenceSafe('cert_pins', PIN_OTHER);
    if (typeof certPinning.reloadCertificatePins === 'function') {
      certPinning.reloadCertificatePins();
    }
    result.verdictAfterSettingsSave = ask(PIN_MATCH);

    result.preReadyPrefReads = preReadyReadsAtRequire;
    emit();
    app.exit(0);
  } catch (err) {
    result.error = String((err && err.stack) || err);
    result.preReadyPrefReads = preReadyReadsAtRequire;
    emit();
    app.exit(1);
  }
});

// Never let a hung startup wedge the test runner.
setTimeout(() => {
  result.error = result.error || 'harness timed out before app.whenReady()';
  emit();
  app.exit(3);
}, 45_000);
