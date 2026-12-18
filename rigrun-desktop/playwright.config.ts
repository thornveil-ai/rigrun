// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The default feature suite: `npm run e2e`.
//
// ---------------------------------------------------------------------------
// P3-19. This config used to give a different answer every time it ran.
// ---------------------------------------------------------------------------
//
// Four runs of UNCHANGED code produced 6, 7, 4 and 20 failures. Not one of them
// was a product defect: every single failure was `page.goto('/')` timing out in
// `beforeEach`. A suite whose result is drawn from a distribution cannot be read
// — a genuine regression and a bad afternoon look identical — so people stopped
// reading it, which is the real cost.
//
// Three separate causes, fixed in three places.
//
// 1. IT COLLECTED FOUR SPECS IT COULD NOT RUN.
//
// `testDir` alone collected all 22 files in apps/desktop/e2e, four of which
// belong to playwright.qa.config.ts and playwright.reachability.config.ts.
// Those four failed STRUCTURALLY here — not because the product was wrong, but
// because this config serves `next dev` rather than a static export, gives a
// 30-second timeout rather than 42 minutes, and launches Chromium without
// `--use-fake-device-for-media-stream`. That last one is the clearest example
// of the damage: reachability.spec.ts reported `waveform-visualizer` missing,
// which is a false statement about the app, produced by running a measurement
// under a config that denies it a microphone. `testIgnore` below sends them
// home; the patterns come from playwright.ownership.ts so there is exactly one
// declaration of who owns what, and scripts/spec-gate.mjs fails the build if a
// spec ends up owned by two runners or by none.
//
// 2. IT SHARED A DEV SERVER WITH THE DEVELOPER'S OWN RUNNING APP.
//
// The old `webServer` was `next dev -p 3456` with `reuseExistingServer`, and
// 3456 is the port tools/qa/ports.json describes as "the desktop app's own dev
// server, usually with an Electron window attached — never claim this one". So
// a local `npm run e2e` did not start a server at all: it pointed sixteen
// parallel browser workers at whatever the developer was already using, and
// competed with the Electron window for it. playwright.reachability.config.ts
// had already written the conclusion down — "the fix is to stop sharing the
// server" — and this config had not applied it.
//
// It now has its own port (3460, declared in tools/qa/ports.json) out of its own
// `NEXT_DIST_DIR` (`.next-e2e`, therefore its own `next dev` lock), so the app,
// the two reachability servers and this suite all coexist.
//
// WHY NOT A SERVER PER WORKER, OR A STATIC BUILD
//
//   Per worker.   A cold `next dev` compile is minutes, and this would pay it
//                 N times, out of N dist dirs, for a suite that finishes in
//                 single-digit minutes. Correct, and not worth it.
//   Static build. Fastest and steadiest — no compile-on-demand at all — but
//                 playwright.qa.config.ts already argues the other half of this
//                 trade and is right: the feature specs are a development tool
//                 and belong on `next dev`, where an edit is reflected without
//                 a rebuild. A static config would also mean `npm run e2e`
//                 shells out to `next build`, which writes `out/` — the
//                 directory electron-builder packages — and has taken a running
//                 dev server down before.
//   One warmed
//   server.       Chosen. The failure was never "one server, many workers" in
//                 the abstract; it was COMPILE-ON-DEMAND landing inside a timed
//                 navigation. globalSetup (tools/qa/warm-e2e.mjs) compiles `/`
//                 before the first test, so the workers arrive at a server with
//                 nothing left to build.
//
// 3. PARALLELISM WAS A PROPERTY OF THE MACHINE, NOT OF THE CONFIG.
//
// `workers: undefined` means cpus/2 — sixteen here, two on a laptop. A suite
// whose concurrency is decided by whoever runs it cannot be measured once and
// trusted afterwards: the number that was stable on the box where someone
// checked is not the number anyone else gets. So it is pinned.
//
// WHICH number was measured, and the measurement is reported here honestly
// rather than used to justify the answer after the fact. On this 32-core box,
// with the dedicated warmed server above, per-test outcomes were BYTE-IDENTICAL
// across three consecutive runs at BOTH 4 workers (52s each) and 16 (47, 47,
// 52s). So the worker count is not what fixed this — items 1 and 2 were — and
// pretending otherwise would be the kind of claim this ledger item exists to
// stop.
//
// It is pinned at 4 anyway, for one reason the measurement does support: twelve
// extra workers bought five seconds. The suite is not CPU-bound, it is bound by
// one single-threaded `next dev`, so parallelism past a handful is nearly free
// AND nearly worthless — and every extra Chromium is one more client queueing
// on that server on a machine less idle than this one. Given two settings with
// identical results, take the one with less contention to lose.
//
// Raise it if you like; repeat the three runs if you do. Raising the TIMEOUT
// instead would be the wrong repair — a timeout that absorbs contention hides
// the contention, and then stops absorbing it on a slower machine.
//
// ---------------------------------------------------------------------------
// P0-156. THIS CONFIG'S DEV SERVER USED TO POINT AT THE DEVELOPER'S OWN BACKEND.
// ---------------------------------------------------------------------------
//
// It ran `next dev` with RIGRUN_SERVER_URL unset, and next.config.mjs rewrites
// that to `http://localhost:8787`. helpers/seed.ts shapes GETs and passes
// everything else through on purpose, so any non-GET a spec provoked landed in
// whatever RigRun server was running on this machine — including
// `POST /conversations/{id}/export/record`, whose hash-chained audit log cannot
// be edited or cleaned up afterwards, by design. 37.5D wrote that Download test,
// saw where it would land, and left it out rather than ship it here.
//
// The obvious reading is "do not put such a test in this config". That is a
// rule about the NEW FILE, held by a comment the person adding it has not read,
// and it is why the hazard kept coming back. So it is a property of the SERVER
// now: `next dev` is pointed at tools/qa/write-guard.mjs, which forwards GET and
// HEAD to the real backend untouched and refuses every other method with a 405
// naming the config to move to. A spec cannot opt out of it and does not have
// to know it exists. Reads still pass through, so nothing about what this suite
// MEASURES has changed.
//
// The env line below is not the enforcement, because an env line can be
// deleted. scripts/e2e-write-gate.mjs enumerates every playwright config on
// disk and fails the build if one starts `next dev` without pointing at a
// declared write-guard or backend-stub port, and globalSetup asks the RUNNING
// server whether a guard answers through its rewrites — which is the only check
// that can catch `reuseExistingServer` handing this run a stale, unguarded dev
// server started before any of this existed.
import { defineConfig, devices } from '@playwright/test';
import PORTS from './tools/qa/ports.json';
import { SPECIALISED_SPECS } from './playwright.ownership';
import { WRITE_GUARD_SERVER, WRITE_GUARD_URL } from './playwright.write-guard';

const PORT = Number(process.env.E2E_PORT || PORTS.e2e.port);

export default defineConfig({
  testDir: './apps/desktop/e2e',
  // Exactly one config collects each spec. See playwright.ownership.ts.
  testIgnore: SPECIALISED_SPECS,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Pinned, not left to cpus/2. See note 3 above for what was measured.
  workers: process.env.CI ? 1 : Number(process.env.E2E_WORKERS || 4),
  reporter: 'html',
  timeout: 30_000,

  // Compile `/` before the first test — and check WHAT answered the port first.
  globalSetup: './tools/qa/warm-e2e.mjs',

  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  webServer: [
    // P0-156. Started first so the dev server has somewhere to proxy to.
    WRITE_GUARD_SERVER,
    {
      command: `npx next dev --webpack -p ${PORT}`,
      // `url` rather than `port`, so Playwright's own startup poll forces the
      // entry route to compile before globalSetup rather than inside a test.
      url: `http://localhost:${PORT}/`,
      reuseExistingServer: !process.env.CI,
      // A cold compile after `git clean` is minutes, not seconds.
      timeout: 300_000,
      env: {
        // Its own distDir, therefore its own `next dev` lock, therefore this can
        // run while the app is running on 3456.
        NEXT_DIST_DIR: process.env.E2E_DIST_DIR || '.next-e2e',
        // P0-156. Not overridable from the environment, deliberately: a
        // developer with RIGRUN_SERVER_URL exported for their own app would
        // otherwise silently un-guard their own e2e run, which is precisely the
        // person this protects. Moving this suite to another backend is what
        // playwright.backend-isolation.config.ts is for.
        RIGRUN_SERVER_URL: WRITE_GUARD_URL,
      },
    },
  ],
});
