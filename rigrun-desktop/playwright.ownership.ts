// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-19 — every spec file belongs to exactly ONE Playwright config.
//
// WHAT WENT WRONG
// ---------------
// The default config's only collection rule was `testDir: './apps/desktop/e2e'`,
// so it collected all 22 specs in that directory — including the four that
// playwright.qa.config.ts and playwright.reachability.config.ts exist to own.
// Those four then ran under a config that provides none of what they need:
//
//   reachability.spec.ts          needs --use-fake-device-for-media-stream, a
//                                 42-minute timeout and its own dev server, and
//                                 reported `waveform-visualizer` MISSING under
//                                 the default project purely because there was
//                                 no capture device. A measurement instrument
//                                 reporting a false negative about the product.
//   reachability-surfaces.spec.ts needs the second, deliberately idle dev server.
//   qa-capture.spec.ts            needs the static export on the QA port.
//   qa-dead-controls.spec.ts      same.
//
// Every one of those is a STRUCTURAL failure — the spec cannot pass where it was
// run, no matter what the product does. Structural failures mixed into a feature
// run are worse than noise: they are indistinguishable from product defects in
// the report, and they are the reason `npm run e2e` was not read.
//
// WHY THE PATTERNS LIVE HERE AND NOT IN THE CONFIGS
// ------------------------------------------------
// The obvious fix is a `testIgnore` list in the default config. That is a SECOND
// copy of the other configs' `testMatch`, and the day someone adds
// `qa-links.spec.ts` the two copies disagree silently — which is the same class
// of defect one level up. So each specialised config imports the pattern it
// owns from here, and the default config ignores the union of them. There is one
// declaration; a new specialised spec is claimed and excluded by the same edit.
//
// scripts/spec-gate.mjs enforces the invariant from the outside by ASKING each
// config what it collects, so a mistake in this file is a failing gate rather
// than a silently mis-routed spec.

/** Owned by playwright.qa.config.ts — crawls the static export on the QA port. */
export const QA_SPECS = /qa-.*\.spec\.ts/;

/** Owned by playwright.reachability.config.ts — its own two dev servers. */
export const REACHABILITY_SPECS = /reachability(-surfaces)?\.spec\.ts/;

/**
 * Owned by playwright.backend-isolation.config.ts — the ONLY config whose dev
 * server is pointed somewhere other than the default backend.
 *
 * It cannot be folded into the default config: RIGRUN_SERVER_URL is read by
 * next.config.mjs when the dev server STARTS, so "which backend does this proxy
 * to" is a property of the server, not of a test. A spec that needs a different
 * answer needs a different server, and therefore a different config.
 */
export const BACKEND_ISOLATION_SPECS = /backend-isolation\.spec\.ts/;

/**
 * Everything the default config must NOT collect.
 *
 * Playwright accepts an array here and treats it as a union, so this stays a
 * list of the owners rather than a hand-merged regex nobody can read.
 */
export const SPECIALISED_SPECS = [QA_SPECS, REACHABILITY_SPECS, BACKEND_ISOLATION_SPECS];
