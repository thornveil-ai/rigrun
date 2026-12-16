/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS by
   necessity: this file is loaded directly by the Electron binary, not by the
   bundler, so it cannot use ESM import syntax. */
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * REAL Electron main-process harness for FINISH.md P0-175.
 *
 * WHY A REAL PROCESS. The unit test beside this one proves what
 * `declareBackendNotStarted()` does. It cannot prove that index.ts CALLS it,
 * and the alternative — asserting that index.ts's source contains the call —
 * is the anti-pattern that kept P0-161's broken guard alive for a whole wave:
 * its only test asserted that the source contained the condition, so when the
 * condition was wrong the test defended the bug. So this requires the COMPILED
 * bootstrap and runs it, in a real main process, in the exact configuration
 * that used to produce the defect.
 *
 * HOW THE FAILURE IS FORCED, AND WHY IT OPENS NO SOCKET.
 * `RIGRUN_BACKEND_PORT` is set to a string that is not a port number.
 * resolveBackendPort() returns 'invalid-env' from a pure parse, before it tries
 * to bind anything, so startBackend() returns 'port-unavailable' having spawned
 * no process and probed no address. That is the branch under test: the app
 * KNOWS no server exists.
 *
 * What this establishes that a mock cannot:
 *   1. The real bootstrap, in a real main process, leaves a readiness state
 *      behind on this path. It used to leave null, which the renderer reads as
 *      "nobody has looked yet" and renders as the startup screen — so the one
 *      launch that knew there was no server showed "starting…" forever.
 *   2. That state is 'unreachable' and carries a sentence, not 'gone'.
 *   3. NOTHING WAS PROBED. The address in that state is the default port,
 *      which on a developer's machine may be a live backend, and this harness
 *      asserts the count of outbound fetches through the app's own pinnedFetch
 *      is zero.
 *
 * Honest limits, stated rather than papered over: this is not an installed,
 * signed, asar-packed app, and `app.isPackaged` is false, so the renderer loads
 * the dev URL and will not paint. Nothing here depends on it painting — the
 * subject is the main process's state.
 *
 * Emits a single JSON line prefixed with RIGRUN_NOSERVER_RESULT= and exits.
 * Writes only into the isolated userData directory supplied by the caller.
 */

const path = require('path');
const { app } = require('electron');

const DIST = path.resolve(__dirname, '../../../dist-electron/main');

const result = {
  readinessState: null,
  readinessUrl: null,
  readinessDetail: null,
  /** FINISH.md P3-279: the value the CALLER supplied that could not be used. */
  readinessOffendingPort: null,
  /** Outbound requests the app's own fetch wrapper made. Must be zero. */
  outboundFetches: 0,
  outboundUrls: [],
  windowCreated: false,
  /**
   * FINISH.md P0-2361 -- the fixture, named in the result.
   *
   * The branch under test is only reached when startBackend() gets PAST its
   * `existsSync(binaryPath)` guard. With no backend binary on disk it returns
   * 'binary-missing' first and `RIGRUN_BACKEND_PORT` is never parsed at all,
   * so readiness comes back with an empty detail and a null offending port --
   * which the assertions on the other side read as a product defect. Reporting
   * the path and whether it resolved is what lets the test say COULD NOT CHECK
   * instead.
   */
  backendBinaryPath: null,
  backendBinaryPresent: null,
  error: null,
};

function emit() {
  process.stdout.write('RIGRUN_NOSERVER_RESULT=' + JSON.stringify(result) + '\n');
}

// An isolated profile, set before anything constructs an electron-store AND
// before index.js takes the single-instance lock — which is keyed on this path,
// so a RigRun the developer happens to be running cannot make this harness quit.
const userDataDir = process.env.RIGRUN_HARNESS_USERDATA;
if (!userDataDir) {
  result.error = 'RIGRUN_HARNESS_USERDATA not set; refusing to touch the real profile';
  emit();
  app.exit(2);
} else {
  app.setPath('userData', userDataDir);

  try {
    // Count every request the app makes through its own wrapper. Loaded before
    // the bootstrap so the counter is in place for the whole of startup, and
    // patched on the module object so index.js's own require gets the wrapped
    // copy. The assertion it supports is a SAFETY one: this branch must not
    // probe the default port.
    const netFetch = require(path.join(DIST, 'net-fetch.js'));
    const realPinnedFetch = netFetch.pinnedFetch;
    netFetch.pinnedFetch = function countedPinnedFetch(url, ...rest) {
      result.outboundFetches += 1;
      if (result.outboundUrls.length < 10) result.outboundUrls.push(String(url));
      return realPinnedFetch.call(this, url, ...rest);
    };

    const readiness = require(path.join(DIST, 'backend-readiness.js'));

    // FINISH.md P0-2361. Asked of the app's OWN resolver, after the fetch
    // patch and before index.js runs, so the answer is the one the bootstrap
    // is about to get rather than a second guess at the same path list.
    try {
      const backendProcess = require(path.join(DIST, 'backend-process.js'));
      result.backendBinaryPath = backendProcess.getBackendPath();
      result.backendBinaryPresent = require('fs').existsSync(result.backendBinaryPath);
    } catch (err) {
      result.backendBinaryPath = 'could not ask getBackendPath(): ' + String(err);
      result.backendBinaryPresent = null;
    }

    // The real bootstrap. Its module body takes the single-instance lock and
    // registers its own app.whenReady() handler.
    require(path.join(DIST, 'index.js'));

    app.whenReady().then(async () => {
      try {
        // index.js's handler is async and registered first, but "first" is not
        // "finished". Poll rather than assume an ordering that is not
        // guaranteed; a fixed sleep would be a wall-clock budget wired to the
        // pass/fail line, which is the class of bug this wave keeps removing.
        const deadline = Date.now() + 30_000;
        let state = null;
        while (Date.now() < deadline) {
          state = readiness.getBackendReadiness();
          if (state) break;
          await new Promise((r) => setTimeout(r, 100));
        }

        if (state) {
          result.readinessState = state.state;
          result.readinessUrl = state.url ?? null;
          result.readinessDetail = state.detail ?? null;
          result.readinessOffendingPort = state.offendingPort ?? null;
        }
        const { BrowserWindow } = require('electron');
        result.windowCreated = BrowserWindow.getAllWindows().length > 0;
        emit();
        app.exit(0);
      } catch (err) {
        result.error = String((err && err.stack) || err);
        emit();
        app.exit(1);
      }
    });
  } catch (err) {
    result.error = String((err && err.stack) || err);
    emit();
    app.exit(1);
  }
}

// Never let a hung startup wedge the test runner.
setTimeout(() => {
  result.error = result.error || 'harness timed out before app.whenReady()';
  emit();
  app.exit(3);
}, 60_000);
