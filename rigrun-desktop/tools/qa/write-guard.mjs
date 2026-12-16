// @ts-check
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-156 — an e2e run cannot write into a real backend.
//
// ===========================================================================
// THE HAZARD
// ===========================================================================
// `playwright.config.ts` runs `next dev` with RIGRUN_SERVER_URL unset, and
// next.config.mjs then rewrites /api/v1 and /v1 to `http://localhost:8787` —
// the developer's own running RigRun server. `helpers/seed.ts` shapes GETs and
// deliberately passes everything else through ("A seeded POST would fabricate a
// success"). So any non-GET a spec provokes lands in that server for real.
//
// One of those non-GETs is `POST /conversations/{id}/export/record`, the P0-103
// audit gate, whose whole value is that its hash-chained log CANNOT be edited
// or cleaned up afterwards. A Download click in the default suite therefore
// writes permanent test noise into a tamper-evident chain. 37.5D found this
// while writing that very test, recorded it in the spec header, and put its own
// spec on playwright.backend-isolation.config.ts instead.
//
// It is not a one-off. `reachability.spec.ts` CLICKS EVERY CONTROL IT CAN FIND,
// against the same rewrite — deletes, saves, "New conversation", the lot. And
// the default config is the obvious home for any new e2e spec, so the hazard
// renews itself every time somebody adds a file.
//
// ===========================================================================
// WHY A PROXY AND NOT A RULE ABOUT SPECS
// ===========================================================================
// A gate that inspects specs has to answer "can this file produce a non-GET",
// which is undecidable in general and, worse, is a property of the NEW FILE —
// exactly the thing a person adding one has not thought about. A rule like that
// is bypassed by writing a file, which is the bypass that matters.
//
// Safety is made a property of the SERVER instead. This process sits between
// the dev server and whatever backend it would have reached, forwards reads
// untouched, and refuses everything else without opening a socket to the
// upstream at all. A spec cannot opt out of it, cannot register a route that
// takes precedence over it, and does not have to know it exists — which is what
// makes adding a file safe by construction rather than safe by discipline.
//
// Three things make that hold:
//
//   1. tools/qa/ports.json declares this port, so nothing else may claim it.
//   2. Every Playwright config that starts `next dev` must point
//      RIGRUN_SERVER_URL at a declared `write-guard` or `backend-stub` port.
//      scripts/e2e-write-gate.mjs fails the build otherwise, and it enumerates
//      configs from disk, so a NEW config is covered the moment it exists.
//   3. tools/qa/warm-dev.mjs asks each running dev server, through its own
//      rewrites, whether a guard answered — because `reuseExistingServer` means
//      a stale dev server started WITHOUT the env would otherwise be silently
//      reused, and that server points at :8787. See guardsWrites() in ports.mjs.
//
// Reads are forwarded rather than faked. The suite's fixtures pass unknown GETs
// through on purpose, and changing what those return would change what every
// spec measures; a guard that alters the subject to protect it is not worth
// having. A read cannot corrupt an audit chain.
//
// ===========================================================================
// WHAT A REFUSAL LOOKS LIKE
// ===========================================================================
// 405, with a body naming the rule and the config to move to, and a line on
// stderr. Loud, never silent: a spec that needs to write is not wrong, it is in
// the wrong config, and the refusal has to say so rather than look like a flaky
// backend.
//
// ===========================================================================
// THE DECISION IS A PURE FUNCTION, AND THAT IS ON PURPOSE
// ===========================================================================
// classifyRequest() below decides forward / refuse / identify from a method and
// a path, and nothing else. It is what tools/qa/__tests__/write-guard.test.ts
// exercises, for the reason ports.test.ts already gives about identify(): the
// running half of this cannot be unit-tested against a live dev server here,
// so the DECISION PROCEDURE is tested against inputs and the wiring is kept
// thin enough to read. A refusal that lived inside the request handler could
// only be tested by binding a socket and spawning a process, which would put
// this file in the system lane and make the one assertion that matters — 'a
// POST is never forwarded' — the slowest in the suite.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTS, assertMayBind, WRITE_GUARD_HEADER, WRITE_GUARD_PROBE_PATH } from './ports.mjs';

/** Methods that cannot change server state, and are therefore forwarded. */
export const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * What the guard does with one request.
 *
 * `identify` wins over everything, including the method check, because the
 * probe has to be answerable with the upstream down — that is the whole point
 * of it — and because answering it is not a write no matter how it is asked.
 *
 * @param {string} method
 * @param {string} path
 * @returns {{ action: 'identify' | 'refuse' | 'forward', why: string }}
 */
export function classifyRequest(method, path) {
  const m = (method || 'GET').toUpperCase();
  const p = path || '/';
  if (p === WRITE_GUARD_PROBE_PATH || p.endsWith(WRITE_GUARD_PROBE_PATH)) {
    return { action: 'identify', why: 'the guard identity probe, answered here and never forwarded' };
  }
  if (!READ_METHODS.has(m)) {
    return { action: 'refuse', why: `${m} can change server state` };
  }
  return { action: 'forward', why: `${m} cannot change server state` };
}

/** @param {string[]} argv */
export function portFrom(argv) {
  const i = argv.indexOf('--port');
  if (i >= 0 && argv[i + 1]) return Number(argv[i + 1]);
  return Number(PORTS.e2eWriteGuard.port);
}

/**
 * Why this guard must not start, or null.
 *
 * A guard pointed at itself forwards every read into a loop and, far worse,
 * LOOKS like it is working — which happens the moment somebody exports
 * RIGRUN_SERVER_URL globally to the guard's own address. Returned rather than
 * exited so it can be asserted without taking a test process down.
 *
 * @param {number} port
 * @param {string} upstreamUrl
 * @returns {string | null}
 */
export function refuseToStart(port, upstreamUrl) {
  let u;
  try {
    u = new URL(upstreamUrl);
  } catch (err) {
    return `RIGRUN_SERVER_URL is not a URL: ${JSON.stringify(upstreamUrl)} (${String(err)})`;
  }
  if (Number(u.port) === Number(port)) {
    return (
      `RIGRUN_SERVER_URL points at this guard's own port (${port}). ` +
      'Nothing would be guarded and reads would loop.'
    );
  }
  return null;
}

export const REFUSAL =
  'This request was refused by the e2e write guard (FINISH.md P0-156). A Playwright config ' +
  'whose dev server can reach a real backend may only issue reads: a non-GET here would land ' +
  "in whatever RigRun server is running on this machine, and POST /conversations/{id}/" +
  'export/record writes into a tamper-evident audit chain that by design cannot be cleaned ' +
  'up afterwards. A spec that needs to write belongs on ' +
  'playwright.backend-isolation.config.ts, whose dev server is proxied to ' +
  'tools/qa/stub-backend.mjs and whose request log can be asserted on.';

/**
 * The request handler, for one guard instance.
 *
 * @param {number} port
 * @param {string} upstreamUrl
 */
export function makeHandler(port, upstreamUrl) {
  const upstream = new URL(upstreamUrl);

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  return function handle(req, res) {
    // Stamped on EVERY answer, forwarded ones included. This header travelling
    // back through the dev server's rewrite is how guardsWrites() can tell a
    // guarded server from a stale one reusing the port.
    res.setHeader(WRITE_GUARD_HEADER, String(port));

    const method = (req.method || 'GET').toUpperCase();
    const path = req.url || '/';
    const { action, why } = classifyRequest(method, path);

    if (action === 'identify') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ guard: 'e2e-write-guard', port, upstream: upstreamUrl }));
      return;
    }

    if (action === 'refuse') {
      // Loud. A refusal that only appeared in a response body would read as a
      // flaky backend in the one place somebody is looking: the console.
      console.error(`[write-guard] REFUSED ${method} ${path} (${why}) — not forwarded to ${upstreamUrl}`);
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, HEAD' });
      res.end(
        JSON.stringify({ error: 'write_refused_by_e2e_guard', detail: REFUSAL, method, path }),
      );
      return;
    }

    const proxied = http.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        method,
        path,
        headers: { ...req.headers, host: upstream.host },
      },
      (up) => {
        res.writeHead(up.statusCode || 502, {
          ...up.headers,
          [WRITE_GUARD_HEADER]: String(port),
        });
        up.pipe(res);
      },
    );

    proxied.on('error', (err) => {
      // The upstream being down is normal (CI has no backend) and is reported
      // as a gateway failure, not as a guard failure — the two must not be
      // confused by whoever reads the trace.
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: 'upstream_unreachable', upstream: upstreamUrl, detail: String(err) }),
      );
    });

    req.pipe(proxied);
  };
}

/** Start a guard. Called only when this file is run as a program. */
export function main(argv = process.argv.slice(2)) {
  const port = portFrom(argv);
  assertMayBind(port, 'write-guard');

  // The same expression next.config.mjs uses, so the guard forwards reads
  // exactly where the dev server would have sent them if it were not here.
  const upstreamUrl = process.env.RIGRUN_SERVER_URL || 'http://localhost:8787';

  const refusal = refuseToStart(port, upstreamUrl);
  if (refusal) {
    console.error(`[write-guard] refusing to start: ${refusal}`);
    process.exit(1);
  }

  http.createServer(makeHandler(port, upstreamUrl)).listen(port, '127.0.0.1', () => {
    console.log(
      `[write-guard] listening on ${port}; forwarding GET/HEAD to ${upstreamUrl}, refusing everything else`,
    );
  });
}

// Run only when executed, never on import: tools/qa/__tests__/write-guard.test.ts
// imports the decision functions above and must not bind a socket or be able to
// take the test process down with process.exit().
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
