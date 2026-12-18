// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-61 — the config whose dev server is pointed AWAY from :8787.
//
// WHY IT IS A SEPARATE CONFIG
// ---------------------------
// `RIGRUN_SERVER_URL` is read by next.config.mjs at the moment `next dev`
// starts, and it decides where that server's rewrites forward to for its whole
// lifetime. "Which backend does this UI talk to" is therefore a property of the
// SERVER, not of a test — a spec cannot set it, and no amount of per-test setup
// inside playwright.config.ts's 3460 server can change what that server proxies
// to. A spec that needs a different backend needs a different server.
//
// WHAT IT PROVES
// --------------
// Wave 26B started a dev server pointed at :8799, watched its own backend
// report zero conversations while the sidebar showed Jesse's real ones, and put
// a test message into his store. The dev server was configured correctly; the
// CLIENT ignored it, because lib/api.ts built ABSOLUTE URLs from a hardcoded
// localhost:8787 and never touched the proxy. So this config starts a backend
// that is NOT the default one, points the dev server at it, and the spec
// asserts the browser reached that one and never addressed :8787.
//
// WHY THE STUB AND NOT A SECOND REAL GO SERVER
// --------------------------------------------
// A real Go server can be run — and was, by hand, as the ledger evidence for
// this item — but it cannot be asked what it was sent, and starting two of them
// costs a build and two data directories on every run. The routing property
// under test is entirely visible at the wire. See tools/qa/stub-backend.mjs.
//
// PORTS: 3461 and 8796, declared in tools/qa/ports.json. NEITHER may be
// `reuseExistingServer` — see the note in the spec. A stale server answering
// either port would be the subject of the measurement instead of the one this
// config started, which is the P4-8 defect wearing a different hat.
import { defineConfig, devices } from '@playwright/test';
import PORTS from './tools/qa/ports.json';
import { BACKEND_ISOLATION_SPECS } from './playwright.ownership';

const PORT = PORTS.backendIsolation.port;
const STUB_PORT = PORTS.backendIsolationStub.port;

/** The address the dev server is told to proxy to. Deliberately not 8787. */
export const DEV_BACKEND_URL = `http://127.0.0.1:${STUB_PORT}`;

export default defineConfig({
  testDir: './apps/desktop/e2e',
  testMatch: BACKEND_ISOLATION_SPECS,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // One worker. The stub's request log is shared process state and the whole
  // point is to read it; concurrent pages would interleave into it.
  workers: 1,
  reporter: [['list']],
  timeout: 60_000,

  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  webServer: [
    {
      command: `node tools/qa/stub-backend.mjs --port ${STUB_PORT} --label DEV-BACKEND`,
      url: `${DEV_BACKEND_URL}/health`,
      // NOT reused. If something else already answers 8796 the run must fail
      // rather than quietly measure it.
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `npx next dev --webpack -p ${PORT}`,
      url: `http://localhost:${PORT}/`,
      reuseExistingServer: false,
      // A cold compile after `git clean` is minutes, not seconds.
      timeout: 300_000,
      env: {
        // The whole experiment in one line.
        RIGRUN_SERVER_URL: DEV_BACKEND_URL,
        // Its own distDir, therefore its own `next dev` lock, therefore this
        // runs while the app is running on 3456.
        NEXT_DIST_DIR: '.next-backend-isolation',
      },
    },
  ],
});
