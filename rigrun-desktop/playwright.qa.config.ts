// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// QA runs against the BUILT app, not the dev server.
//
// Separate from playwright.config.ts on purpose. The feature specs there are a
// development tool and belong on `next dev`, where a change is reflected
// immediately. QA is a measurement, and measurements need a stable subject: the
// dev server compiles routes on demand, so the first hit on a cold route can
// take many seconds and the capture pass timed out on five of sixteen screens.
// The screens it lost were the heaviest ones — settings, the expanded sidebar —
// which is to say exactly the ones carrying findings, and the finding count fell
// as a result. A metric that improves because coverage collapsed is worse than
// one that stays bad honestly.
//
// P1-27: this config does NOT contend for the `next dev` lock — its webServer
// is a static file server, and only `next dev` takes that lock. What DID
// collide with a running app was the `npm run build` in front of the crawl:
// it emitted over `out/`, the directory electron-builder packages and the
// only copy of the last shipped export. (It does not disturb a running dev
// server's `.next`; `next build` cleans distDir with an `^(cache|dev|lock)`
// exclusion, and dev lives under `.next/dev`.) So QA gets its own directory
// too, via `npm run qa:build` -> QA_STATIC_DIR, and this config serves that
// directory rather than `out/`.
//
// P4-8: the port comes from tools/qa/ports.json, the one place any of this
// repo's tooling declares one. Four files used to hold their own copy, and the
// copy in tools/qa/serve-static.mjs was the reachability surfaces server's
// port — which Playwright then happily reused, testing a stale static export
// for a session.
import { defineConfig, devices } from '@playwright/test';
import PORTS from './tools/qa/ports.json';
import { QA_SPECS } from './playwright.ownership';

const PORT = Number(process.env.QA_PORT || PORTS.qaStatic.port);
// P0-1651: the backend the capture is pointed at, declared in ports.json like
// every other port this repo's tooling binds. The spec reads the same entry.
const BACKEND_PORT = Number(process.env.QA_BACKEND_PORT || PORTS.qaCaptureBackend.port);

export default defineConfig({
  testDir: './apps/desktop/e2e',
  // P3-19: declared in playwright.ownership.ts, where the default config
  // reads it too, so these two specs are claimed here and excluded there by
  // one edit rather than two that have to agree.
  testMatch: QA_SPECS,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  // Generous: this is a long crawl over many states, and a timeout here costs a
  // whole screen of evidence.
  timeout: 25 * 60_000,

  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  webServer: [
    {
      command: `node tools/qa/serve-static.mjs`,
      port: PORT,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: {
        QA_PORT: String(PORT),
        // Serve the QA-only export if one was built, else fall back to `out/`
        // so an ad-hoc `playwright test --config=playwright.qa.config.ts`
        // against an existing build still works.
        QA_STATIC_DIR: process.env.QA_STATIC_DIR || 'out-qa',
      },
    },
    // FINISH.md P0-1651 — THE BACKEND THE CAPTURE PHOTOGRAPHS, STARTED HERE.
    //
    // qa-capture seeds `rigrun_backend_url` so the screens render past the
    // wizard; it used to seed the literal :8099, which nothing in this repo
    // binds and which this repo never declared. On the owner's box that port
    // is held by com.docker.backend.exe and answers 200 with
    // {"service":"development-service","status":"healthy"} — so the pass that
    // produces this project's visual evidence was pointed at Docker Desktop.
    // On any other machine it is a closed port, and the seed's comment
    // ("Point at the backend that is actually running") is false the other way.
    //
    // Starting it HERE rather than expecting one to be running is the half
    // that makes the capture reproducible on a stranger's machine. The stub
    // answers every path 200 and stamps `x-rigrun-stub-backend`, which is what
    // lets the spec assert WHO ANSWERED instead of assuming.
    {
      command: `node tools/qa/stub-backend.mjs --port ${BACKEND_PORT} --label QA-CAPTURE-BACKEND`,
      port: BACKEND_PORT,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  ],
});
