// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Compile the dev servers' routes before the reachability run starts.
//
// FINISH.md P1-22 / P1-38. `next dev` compiles a route the first time someone
// asks for it, and every failure those two items describe is that compile
// landing inside a timed assertion: a chunk request that outran webpack's
// 120-second chunk-load timeout, and a `router.push('/')` whose URL never
// changed inside sixty seconds because the root route was still building. The
// tests were correct both times. The subject was not ready.
//
// So this pays that cost up front, where it is only slowness. Playwright runs
// globalSetup after `webServer` has come up and before the first test, which
// is exactly the window.
//
// Only routes are warmed, deliberately. Lazy chunks behind a Settings tab
// compile when the tab is opened, and warming those would need a browser — but
// they are the crawl's own subject, and the crawl has a 25-minute timeout to
// absorb them. What the surfaces tests need is the shell and the two routes
// they navigate between, and those are plain GETs.

// P4-8: this is also where the run finds out WHAT answered.
//
// Playwright's `reuseExistingServer` treats any listener on the port as the
// server it asked for. A stale `tools/qa/serve-static.mjs` on the surfaces port
// therefore became the subject of the surfaces tests for a whole session — a
// static export, built before the change under test, answering as though it
// were `next dev`. A deliberately planted crash "did not reproduce", and
// nothing anywhere reported a problem. Warming is the last thing that touches
// these servers before the tests do, so it is the right place to ask.
//
// P3-19: the default `npm run e2e` suite now has its own dev server too, and it
// had the same disease in a milder form — 116 tests whose `beforeEach` opened
// with `page.goto('/')` against a server that had never compiled `/`. So the
// mechanism below is exported rather than hard-wired to the reachability ports,
// and tools/qa/warm-e2e.mjs is the second caller. One implementation: the
// identify-then-warm order is the part that matters, and it should not be
// reproduced by hand per config.
// P0-156: and this is where the run finds out whether it can WRITE.
//
// Every config that starts `next dev` points RIGRUN_SERVER_URL at
// tools/qa/write-guard.mjs, so a spec cannot post into the developer's own
// backend. That env line is read when the server starts — which means it says
// nothing about a server that was ALREADY RUNNING when Playwright looked.
// `reuseExistingServer` accepts any listener, and a dev server left over from
// `npm run dev`, or from before this mechanism existed, proxies straight to
// :8787. The static gate cannot see that; nothing can, except asking.
//
// So the same "check who answered" discipline P4-8 established for the SERVER
// is applied to what is BEHIND it. Fatal, and more clearly fatal than the kind
// probe above: a wrong-kind server produces wrong measurements, while an
// unguarded one can enter permanent records into a tamper-evident audit chain
// that by design cannot be cleaned up.
import { PORTS as DECLARED, identify, guardsWrites } from './ports.mjs';

const REACHABILITY_PORTS = {
  crawl: Number(process.env.REACHABILITY_PORT || DECLARED.reachabilityCrawl.port),
  surfaces: Number(process.env.REACHABILITY_SURFACES_PORT || DECLARED.reachabilitySurfaces.port),
};

/** Every route a reachability run navigates to. `/artifacts` is P1-18's. */
const REACHABILITY_ROUTES = ['/', '/artifacts'];

/** Generous: this IS the cold compile, and failing here beats failing later. */
const PER_ROUTE_TIMEOUT_MS = 180_000;

async function warm(port, route) {
  const url = `http://localhost:${port}${route}`;
  const started = Date.now();
  let lastError = 'never attempted';

  while (Date.now() - started < PER_ROUTE_TIMEOUT_MS) {
    try {
      const res = await fetch(url, {
        // A cold compile can hold the socket open for a long time; the loop's
        // own clock is the bound, not this one.
        signal: AbortSignal.timeout(PER_ROUTE_TIMEOUT_MS),
      });
      // Read the body. Next streams the document, and a response whose headers
      // arrived is not a route that finished rendering.
      await res.text();
      if (res.ok) return { ok: true, ms: Date.now() - started, status: res.status };
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message ?? String(err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, ms: Date.now() - started, status: lastError };
}

/**
 * Identify, then compile, every route on every server named in `ports`.
 *
 * @param {Record<string, number>} ports  label -> port
 * @param {string[]} routes                every route the run will navigate to
 */
export async function warmServers(ports, routes) {
  // Who is on the line, before anything is measured through them.
  //
  // Fatal, unlike a route that will not compile below. A route that fails to
  // build produces a specific failure in the test that visits it; a server of
  // the wrong KIND produces confident, wrong results in every test — which is
  // the worst outcome available and the one P4-8 actually cost.
  for (const [name, port] of Object.entries(ports)) {
    const id = await identify(port);
    if (id.what === 'static') {
      throw new Error(
        `${name}:${port} is answered by the QA static file server (${id.how}), not \`next dev\`.\n` +
          'Playwright reuses whatever is listening, so this run would measure a static export ' +
          'built at some unknown earlier time — the FINISH.md P4-8 failure, verbatim.\n' +
          'Stop it (it is `npm run qa:serve` / playwright.qa.config.ts) and run again.',
      );
    }
    if (id.what === 'nothing') {
      throw new Error(
        `${name}:${port} answered nothing (${id.how}). Playwright's webServer should have ` +
          'started it before globalSetup ran.',
      );
    }
    if (id.what !== 'next-dev') {
      // Deliberately not fatal, and deliberately not silent. The dev-server
      // signal is inferred from an unhashed chunk filename Next does not
      // promise (see identify() in ports.mjs), so this branch is at least as
      // likely to mean "the probe is out of date" as "the server is wrong". A
      // probe that cannot tell those apart must not be allowed to fail a run
      // with a confident sentence about the subject — that is P4-9's whole
      // complaint, one file over.
      console.warn(
        `  warm: WARNING ${name}:${port} does not look like \`next dev\` (${id.how}). ` +
          'Either something else has the port, or this probe needs updating for a new Next ' +
          'version — check before trusting this run.',
      );
    } else {
      console.log(`  warm: ${name}:${port} is next dev (${id.how})`);
    }

    // P0-156. Asked through the server's OWN rewrites, so what is measured is
    // where this server sends /api/v1 — not merely that a guard exists
    // somewhere on the machine.
    const guard = await guardsWrites(port);
    if (!guard.guarded) {
      throw new Error(
        `${name}:${port} does NOT proxy through the e2e write guard (${guard.how}).\n` +
          'Its /api/v1 and /v1 rewrites therefore reach whatever RigRun server is running on ' +
          'this machine, and a single non-GET from any spec — a Download click is enough — ' +
          'writes a permanent record into an audit chain that by design cannot be cleaned up ' +
          '(FINISH.md P0-156).\n' +
          'Almost always: a `next dev` from an earlier session is still on this port and ' +
          "Playwright's reuseExistingServer took it. Stop it and run again, so the config's " +
          'own server starts with RIGRUN_SERVER_URL pointed at tools/qa/write-guard.mjs.',
      );
    }
    console.log(`  warm: ${name}:${port} writes are guarded (${guard.how})`);
  }

  for (const [name, port] of Object.entries(ports)) {
    for (const route of routes) {
      const r = await warm(port, route);
      const secs = (r.ms / 1000).toFixed(1);
      if (r.ok) {
        console.log(`  warm: ${name}:${port}${route} compiled in ${secs}s`);
      } else {
        // Not fatal. A route that will not compile is a real finding, and the
        // test that visits it will say so far more precisely than this script
        // can — killing the run here would replace a specific failure with a
        // vague one.
        console.log(
          `  warm: ${name}:${port}${route} did NOT come up after ${secs}s (${r.status}) — ` +
            'the test that visits it will report the real failure',
        );
      }
    }
  }
}

/** The reachability run: two dev servers, two routes. */
export default async function globalSetup() {
  await warmServers(REACHABILITY_PORTS, REACHABILITY_ROUTES);
}
