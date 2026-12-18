// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The reachability crawl runs on `next dev`, and that is not a convenience.
//
// It measures which source modules the browser actually loaded, which it reads
// out of webpack's module registry. In a production build those modules are
// numbered and minified — there is nothing to read, so the same crawl against
// `out/` would report every component as unreachable. Dev keys them by source
// path.
//
// P1-27: it also runs out of its own build directory, and that is not a
// nicety either. `next dev` holds an exclusive lock at `<distDir>/dev/lock`.
// The desktop app runs `next dev` on 3456 out of `.next`, so this crawl —
// which is the same command on a different port — died at startup with
// "Unable to acquire lock at .next\dev\lock", its webServer never came up,
// and every test failed ERR_CONNECTION_REFUSED. QA was unrunnable exactly
// when someone was using the app. NEXT_DIST_DIR below moves this crawl to
// `.next-reachability`, which is a different lock, so the two coexist.
//
// Cost of the separate dir: this crawl compiles from cold the first time
// after a `git clean`, which the 25-minute timeout already absorbs.
//
// Separate from playwright.config.ts so this can be run on its own without
// dragging in the thirteen feature specs, and separate from
// playwright.qa.config.ts because that one deliberately serves the static
// build.
//
// ---------------------------------------------------------------------------
// P1-22 / P1-38: TWO dev servers, because the crawl is a load test.
// ---------------------------------------------------------------------------
//
// The wired-surface checks in reachability-surfaces.spec.ts passed alone in
// seconds and failed three runs in eight when they ran behind the crawl. The
// failures were always the dev server, never the product: `ChunkLoadError:
// Loading chunk app/layout failed (timeout)` in one, a `waitForURL` that
// expired because `router.push('/')` was still waiting on webpack in another.
// By the time the crawl has finished it has opened every route, every Settings
// tab and four lazy chunks, and the server it did that to is not a stable
// subject for anything that follows.
//
// Raising the timeouts was tried and reverted: it moved the failure to the
// 4-minute per-test cap and cost the diagnostic message. The fix is to stop
// sharing the server. `crawl` gets 3458 out of `.next-reachability`; `surfaces`
// gets 3459 out of `.next-reachability-surfaces` — a different distDir, so a
// different dev lock, so all three (both crawl servers plus the running app on
// 3456) coexist. The surfaces server sits idle through the crawl, which is the
// entire point of it existing.
//
// Both servers are warmed before any test runs: `url:` below covers the entry
// route, and tools/qa/warm-dev.mjs covers the rest. A dev server that compiles
// inside a timed assertion is the defect; compiling it in globalSetup, where
// slowness is only slowness, is where that cost belongs.
//
// ---------------------------------------------------------------------------
// P4-8: the port numbers are not written in this file any more.
// ---------------------------------------------------------------------------
//
// They were, and so were three other copies of them, and one of those —
// tools/qa/serve-static.mjs — held 3459, the surfaces port. `reuseExistingServer`
// then handed the surfaces project a stale static export to test, quietly, for
// a whole session. tools/qa/ports.json is now the only declaration: a duplicate
// is a failing test in `npm run check`, the static server refuses to bind a port
// declared for `next dev`, and globalSetup asks each server what it is before
// the run trusts a single measurement taken through it.
//
// P0-156. BOTH SERVERS BELOW ARE POINTED AT THE WRITE GUARD.
//
// This config is the most exposed of the three: reachability.spec.ts CLICKS
// EVERY CONTROL IT CAN FIND, and until now it did so against `next dev` with
// RIGRUN_SERVER_URL unset — which next.config.mjs rewrites to
// `http://localhost:8787`, the developer's own running RigRun. Every delete,
// every save, every "New conversation" the sweep pressed went into that server
// for real, and a crawl that presses every button is exactly the thing that
// will eventually press Download and enter a permanent record into the P0-103
// audit chain.
//
// tools/qa/write-guard.mjs forwards GET and HEAD untouched and refuses the
// rest with 405. A crawl that measures which modules load and which controls
// exist is not weakened by that: it reads the same pages it always did, and a
// write that now returns 405 was a write into somebody's real data before.
import { defineConfig, devices } from '@playwright/test';
import PORTS from './tools/qa/ports.json';
import { REACHABILITY_SPECS } from './playwright.ownership';
import { WRITE_GUARD_SERVER, WRITE_GUARD_URL } from './playwright.write-guard';

/** The crawl. Hammered by design. */
const CRAWL_PORT = Number(process.env.REACHABILITY_PORT || PORTS.reachabilityCrawl.port);
/** The wired-surface checks. Kept quiet by design. */
const SURFACES_PORT = Number(
  process.env.REACHABILITY_SURFACES_PORT || PORTS.reachabilitySurfaces.port,
);

export default defineConfig({
  testDir: './apps/desktop/e2e',
  // P3-19: declared in playwright.ownership.ts. The default config used to
  // collect these two as well, and ran the crawl without a fake media device —
  // which is how `waveform-visualizer` came to be reported missing from an app
  // that renders it.
  testMatch: REACHABILITY_SPECS,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  // Dev compiles routes and lazy chunks on demand, and this crawl deliberately
  // opens every one of them.
  // 25 -> 35 minutes for P4-3: the crawl gained three seeded states, so the
  // spec timeout went 22 -> 30 and this has to stay clear of it. Then 35 -> 42
  // for P4-6, which adds a five-minute interaction phase and takes the spec
  // timeout to 35. See the budget arithmetic in reachability.spec.ts.
  timeout: 42 * 60_000,

  // Warm every route the run will visit, on both servers, before the first
  // test. The `url` checks below only cover `/`.
  globalSetup: './tools/qa/warm-dev.mjs',

  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Playwright's default action timeout is ZERO — meaning no timeout, bounded
    // only by the test. A crawler clicks things that may be covered by a panel
    // it just opened, and `click().catch(() => {})` then waits forever without
    // ever rejecting: the catch never fires, the crawl stalls on one button,
    // and the run dies at the test timeout with no report. Twice.
    actionTimeout: 15_000,
    navigationTimeout: 45_000,
  },

  // Split by FILE, not by test title. Playwright assigns whole files to
  // projects, and a `grep` on titles would silently drop a test out of every
  // project the day someone renames it — the same class of silent coverage loss
  // this spec exists to catch.
  projects: [
    {
      name: 'crawl',
      testMatch: /[\\/]reachability\.spec\.ts$/,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: `http://localhost:${CRAWL_PORT}`,
        // P4-6: a synthetic microphone, so the voice surfaces can render.
        //
        // voice-input-button.tsx calls getUserMedia and waveform-visualizer.tsx
        // builds an AnalyserNode over the resulting MediaStream, so with no
        // capture device the recorder throws NotAllowedError, the component
        // falls straight back to 'idle' and `waveform-visualizer` never exists.
        // Chromium's fake device supplies a real MediaStream carrying a
        // generated tone: the app's own code path runs unchanged, all the way
        // through AudioContext, and only the sound is synthetic.
        //
        // --use-fake-ui-for-media-stream additionally auto-grants the
        // permission prompt, which is headless-invisible and would otherwise
        // hang the click.
        launchOptions: {
          args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
        },
        permissions: ['microphone'],
      },
    },
    {
      name: 'surfaces',
      testMatch: /[\\/]reachability-surfaces\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${SURFACES_PORT}` },
    },
  ],

  webServer: [
    // P0-156. Started first so both dev servers have somewhere to proxy to.
    WRITE_GUARD_SERVER,
    {
      command: `npx next dev --webpack -p ${CRAWL_PORT}`,
      // `url` rather than `port`: Playwright polls it until it answers, which
      // makes `next dev` compile the entry route during startup instead of
      // inside the first test.
      url: `http://localhost:${CRAWL_PORT}/`,
      reuseExistingServer: !process.env.CI,
      // A cold compile after `git clean` is minutes, not seconds, and startup
      // now blocks on one.
      timeout: 300_000,
      // Its own `.next`, therefore its own dev lock. Without this the crawl
      // cannot start while the app is running. Overridable so two crawls can
      // also be run side by side.
      env: {
        NEXT_DIST_DIR: process.env.NEXT_DIST_DIR || '.next-reachability',
        // P0-156. Not overridable from the environment: a developer with
        // RIGRUN_SERVER_URL exported for their own app would otherwise un-guard
        // the one suite that clicks every button they own.
        RIGRUN_SERVER_URL: WRITE_GUARD_URL,
      },
    },
    {
      command: `npx next dev --webpack -p ${SURFACES_PORT}`,
      url: `http://localhost:${SURFACES_PORT}/`,
      reuseExistingServer: !process.env.CI,
      timeout: 300_000,
      env: {
        NEXT_DIST_DIR: process.env.NEXT_SURFACES_DIST_DIR || '.next-reachability-surfaces',
        // P0-156, same as the crawl server above.
        RIGRUN_SERVER_URL: WRITE_GUARD_URL,
      },
    },
  ],
});
