// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-61 — a backend that is NOT the default one, and that can say
 * whether it was talked to.
 *
 * WHY A STUB AND NOT THE REAL GO SERVER
 * -------------------------------------
 * The property under test is "which address did the browser send this to",
 * which is a routing property, not a behaviour of the server that answers. A
 * stub answers instantly, has no data directory to contaminate, and — the part
 * a real server cannot do — REPORTS ITS OWN REQUEST LOG, so the test can assert
 * that the dev backend was reached rather than inferring it from a rendered
 * string. The live two-real-backend run is evidence in the ledger; this is the
 * part that has to run unattended.
 *
 * The conversation title is deliberately unmistakable. The failure this exists
 * to catch did not look like an error: the sidebar showed conversations, they
 * were simply somebody else's. A test that only asserts "rows rendered" would
 * have passed through the entire incident.
 *
 * Usage:  node tools/qa/stub-backend.mjs --port 8796 --label DEV-BACKEND
 */

import http from 'node:http';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const PORT = Number(arg('port', 8796));
const LABEL = arg('label', 'STUB-BACKEND');

/** Every path this process was asked for, in order. The test reads this. */
const hits = [];

const iso = () => new Date().toISOString();

const CONVERSATION = {
  // Hex, and sixteen of them. FINISH.md P0-149: this was 'conv_stub_backend',
  // which the app's own validateConversationId() rejects, so every id-bearing
  // action on this fixture (export, share) died inside the client before it
  // could address this server at all. The routing property under test never
  // noticed, which is exactly why it survived.
  id: 'conv_57ba0000face0001',
  user_id: 'stub',
  title: `${LABEL}-CONVERSATION`,
  model: 'auto',
  preview: 'Only the backend the dev server was pointed at can serve this.',
  classification: 'unclassified',
  project_id: null,
  pinned: false,
  archived: false,
  created_at: iso(),
  updated_at: iso(),
  message_count: 0,
  total_tokens: 0,
  total_cost: 0,
  root_id: null,
  messages: [],
};

/**
 * The endpoints a cold page load touches, in the shapes the parser expects.
 * Everything else answers `{}` — this is a routing fixture, not a backend.
 */
function bodyFor(pathname) {
  if (pathname === '/health') return { status: 'ok', version: `stub-${LABEL}` };
  // THE ONE ANSWER THAT DECIDES WHETHER THERE IS A SIGN-IN FORM.
  //
  // `probeAuthConfigOnce` (src/app/page.tsx) asks this path exactly once and
  // reads `auth_enabled === false` as "authentication is off". Anything
  // else -- including the `{}` this stub used to fall through to -- is read
  // as "authentication is required", so the app put a Sign In screen in
  // front of a server that validates no credential and answers every path
  // 200 to any caller. qa-dead-controls could not get past that wall and had
  // been inert since; its own guard blamed onboarding, because a crawler
  // cannot tell a wizard from a login form.
  //
  // This is the stub describing itself accurately, not a switch thrown to
  // make a gate go green. A server run with `-no-auth` is a real deployment,
  // and page.tsx treats that answer as a positive statement rather than a
  // bypass (dev-auth-bypass-banner.tsx spells out the distinction). A stub
  // that claims to require a credential it never checks is P0-251's
  // permissive mock inverted: not too lax, but lying in the other direction.
  if (/[/]desktop[/]config$/.test(pathname)) {
    return { auth_enabled: false, version: `stub-${LABEL}` };
  }
  if (/\/conversations$/.test(pathname)) return { items: [CONVERSATION], total: 1 };
  if (/\/conversations\/[^/]+$/.test(pathname)) return CONVERSATION;
  if (/\/projects$/.test(pathname)) return { projects: [] };
  if (/\/folders$/.test(pathname)) return { folders: [] };
  return {};
}

/**
 * Permit the origins the real server permits, and no others.
 *
 * A copy of `isLocalDevOrigin` from go-server/internal/server/middleware.go.
 * Without any CORS at all the browser discarded every answer this stub gave:
 * a static export served from :3457 calling :8798 is cross-origin, so the app
 * rendered `Could not reach the backend ... Still retrying` while the stub sat
 * there answering 200 to requests it could see arriving. A fixture that does
 * not behave like the thing it stands in for makes the app under test render
 * a state the product is never in.
 *
 * Echoing the origin rather than answering `*` is deliberate: the server is
 * not a wildcard, and a mock more permissive than the server is the P0-251
 * defect (see e2e/helpers/authenticated-route.ts).
 */
function isLocalDevOrigin(origin) {
  return (
    origin.startsWith('http://localhost:') ||
    origin.startsWith('http://127.0.0.1:') ||
    origin.startsWith('http://[::1]:') ||
    origin === 'http://localhost' ||
    origin === 'http://127.0.0.1' ||
    origin.startsWith('file://') ||
    origin.startsWith('app://')
  );
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);

  const origin = req.headers.origin ?? '';
  const cors = isLocalDevOrigin(origin)
    ? {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept, X-Requested-With',
        'access-control-allow-credentials': 'true',
        'access-control-max-age': '600',
      }
    : {};

  // Preflight is NOT recorded as a hit. The P0-61 proof reads this log to
  // say which backend the app addressed, and a browser's own preflight is
  // not the app addressing anything.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  // The report endpoint is namespaced so it can never be confused with a
  // product route, and it is NOT recorded as a hit — the test asking what
  // happened must not change what happened.
  if (url.pathname === '/__stub/hits') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify({ label: LABEL, port: PORT, hits }));
    return;
  }

  hits.push(`${req.method} ${url.pathname}`);
  res.writeHead(200, {
    ...cors,
    'content-type': 'application/json',
    // Names the answering server, so a stale process on this port is visible
    // rather than silently becoming the subject of the test (tools/qa/ports.mjs
    // note 3: CHECK WHO ANSWERED).
    'x-rigrun-stub-backend': LABEL,
  });
  res.end(JSON.stringify(bodyFor(url.pathname)));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[stub-backend] ${LABEL} listening on http://127.0.0.1:${PORT}`);
});
