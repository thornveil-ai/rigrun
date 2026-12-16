// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-19 — globalSetup for the default `npm run e2e` suite.
//
// Every one of the 116 feature tests opens with `page.goto('/')`, and the
// failures that made `npm run e2e` untrustworthy were all that navigation
// timing out in `beforeEach` — never an assertion about the product. Four runs
// of unchanged code gave 6, 7, 4 and 20 failures.
//
// The cause is `next dev` compiling `/` on demand while N browser workers ask
// for it at once. Playwright's `webServer.url` already makes startup wait for
// one successful GET of `/`, but that only covers the document: the client
// chunks, the RSC payload for the same route and `/artifacts` are all still
// cold when the first test runs, and under sixteen concurrent workers those
// compiles land inside a 30-second navigation budget.
//
// So the compile is paid here, once, where slowness is only slowness — the same
// argument tools/qa/warm-dev.mjs makes for the reachability run, and the same
// implementation, imported rather than copied.
//
// This also runs the P4-8 identity probe, which matters more for this config
// than for any other: the default suite used to point at 3456, the port the
// developer's own app and Electron window sit on. If anything other than this
// suite's own `next dev` answers 3460, the run says so instead of quietly
// measuring the wrong program.
import { warmServers } from './warm-dev.mjs';
import { warmLazyAndReport } from './warm-lazy.mjs';
import { PORTS as DECLARED } from './ports.mjs';

const PORT = Number(process.env.E2E_PORT || DECLARED.e2e.port);

/**
 * Every route the feature specs navigate to.
 *
 * `/` was the whole list because every `goto` was `/`. P0-261 changed that:
 * feature-artifacts.spec.ts now drives the real gallery, which is its own Next
 * route, and its first cold navigation cost ~7s inside a 30-second budget while
 * other workers queued behind the same single `next dev`. The header above
 * already named `/artifacts` as one of the compiles this step exists to pay.
 */
const ROUTES = ['/', '/artifacts'];

export default async function globalSetup() {
  await warmServers({ e2e: PORT }, ROUTES);
  // FINISH.md P0-287. Routes are only half of it: the settings dialog's six
  // `React.lazy` sections compile on FIRST OPEN, in the browser, and nothing a
  // fetch can do crosses that boundary. Their compile blocks the one shared
  // `next dev` for ~20s and fails A DIFFERENT TEST EACH RUN, which reads as
  // worker contention rather than as a cold chunk. This drives a real browser,
  // which is the only instrument that can reach a lazy surface -- and it covers
  // the NEXT one too, which a per-spec `beforeAll` never will.
  //
  // Never fatal: not warming costs speed, never correctness, unlike a route
  // that will not compile. It always prints what it crossed and what it did not.
  await warmLazyAndReport(PORT);
}
