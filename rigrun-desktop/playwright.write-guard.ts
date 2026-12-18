// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-156 — the one declaration of where a harness dev server is
// allowed to send a request.
//
// WHY THIS IS A MODULE AND NOT THREE COPIES OF TWO LINES
// -----------------------------------------------------
// Three Playwright configs start `next dev`: the default feature suite and the
// reachability crawl's two servers. Each of them needs the same webServer entry
// and the same one-line env, and the day those three copies disagree is the day
// one suite is quietly unguarded again — the same failure playwright.ownership.ts
// exists to prevent one level up, for the same reason.
//
// scripts/e2e-write-gate.mjs reads the ports out of tools/qa/ports.json and
// checks every config against them, so this module is convenience; the gate is
// the enforcement. Neither is the last line of defence: tools/qa/warm-dev.mjs
// asks the RUNNING server whether a guard answered, which is what catches a
// stale `reuseExistingServer` hit that no static check can see.
import PORTS from './tools/qa/ports.json';

export const WRITE_GUARD_PORT = PORTS.e2eWriteGuard.port;

/**
 * The address every harness `next dev` server proxies to.
 *
 * 127.0.0.1 rather than localhost: the guard binds 127.0.0.1, and a dev server
 * that resolved `localhost` to ::1 would fail to connect for a reason that
 * reads like the guard being broken.
 */
export const WRITE_GUARD_URL = `http://127.0.0.1:${WRITE_GUARD_PORT}`;

/**
 * The webServer entry that starts it.
 *
 * `reuseExistingServer: true` is deliberate and is not the hole it looks like.
 * Reusing a guard is harmless — it is stateless, and two suites can share one.
 * Reusing something that is NOT a guard is the danger, and that case is not
 * caught here but by guardsWrites() in warm-dev.mjs, which asks the dev server
 * whether the guard's header comes back through its own rewrites. A check on
 * "did something answer this port" could never have told those two apart.
 */
export const WRITE_GUARD_SERVER = {
  command: `node tools/qa/write-guard.mjs --port ${WRITE_GUARD_PORT}`,
  url: `${WRITE_GUARD_URL}/api/v1/__write_guard__`,
  reuseExistingServer: true,
  timeout: 30_000,
};
