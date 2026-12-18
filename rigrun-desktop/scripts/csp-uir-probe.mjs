// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1680 -- does `upgrade-insecure-requests` do anything for a
 * LOOPBACK backend, and what does it cost?
 *
 * The Electron audit's `HIGH-03` recommends "At minimum, add
 * upgrade-insecure-requests" to the production CSP. Nobody measured what that
 * directive does to the three shapes of backend this product supports, and the
 * answer decides whether the recommendation is a fix, a no-op, or an outage.
 *
 * HOW THIS MEASURES IT
 * --------------------
 * One local HTTP server, one page served from `http://127.0.0.1:<port>` under
 * the byte-exact shape of the production policy, and three `fetch` calls from
 * inside real Chromium:
 *
 *   A  http://127.0.0.1:<port>   the loopback backend by IP
 *   B  http://localhost:<port>   the loopback backend by name
 *   C  http://<lan-ip>:<port>    the Shared-mode shape -- the SAME socket,
 *                                addressed by a non-loopback host, so no
 *                                second server is needed and the only variable
 *                                is the host in the URL
 *
 * Every request is recorded SERVER-SIDE by the URL the server saw, so an
 * upgrade shows up as a request that never arrives rather than as something
 * inferred from a browser error. Run it both ways:
 *
 *   node scripts/csp-uir-probe.mjs                # without the directive
 *   node scripts/csp-uir-probe.mjs --with-uir     # with it
 *
 * Requires playwright's chromium, which this repo already installs for e2e.
 * Exits 0 when it measured something, 2 when it could not (no browser, no
 * non-loopback interface to address). It does not decide anything: the
 * adjudication lives in `docs/adr/0003-csp-risk-acceptances.md` under the
 * anchor `p0-1680`. (66A: it used to name the audit corpus, which no clone
 * contains, so the one document this probe hands its result to was the one
 * document its reader could not open.)
 */

import http from 'node:http';
import os from 'node:os';

const WITH_UIR = process.argv.includes('--with-uir');

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return null;
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch (err) {
  console.error('COULD NOT CHECK (exit 2): playwright is not installed here -- ' + err.message);
  process.exit(2);
}

const lan = lanAddress();
if (!lan) {
  console.error(
    'COULD NOT CHECK (exit 2): no non-loopback IPv4 interface, so the Shared-mode arm cannot ' +
      'be measured. The loopback arms alone cannot show the cost of the directive.',
  );
  process.exit(2);
}

/** Every request the SERVER saw, as the server saw it. */
const seen = [];
let port = 0;

const server = http.createServer((req, res) => {
  seen.push(`${req.method} http://${req.headers.host}${req.url}`);
  if (req.url === '/page') {
    const connect = [
      "'self'",
      'app:',
      `http://localhost:${port}`,
      `ws://localhost:${port}`,
      `http://127.0.0.1:${port}`,
      `ws://127.0.0.1:${port}`,
      `http://${lan}:${port}`,
      `ws://${lan}:${port}`,
    ].join(' ');
    const csp =
      "default-src 'self' app:; " +
      "script-src 'self' app: 'unsafe-inline'; " +
      `connect-src ${connect}; ` +
      (WITH_UIR ? 'upgrade-insecure-requests; ' : '') +
      "object-src 'none'; frame-src 'none';";
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': csp });
    res.end('<!doctype html><title>csp uir probe</title><body>probe</body>');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end('ok');
});

await new Promise((r) => server.listen(0, '0.0.0.0', r));
port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage();
const violations = [];
page.on('console', (m) => {
  if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
});

await page.goto(`http://127.0.0.1:${port}/page`);

const targets = [
  ['loopback by IP  ', `http://127.0.0.1:${port}/probe-ip`],
  ['loopback by name', `http://localhost:${port}/probe-name`],
  ['Shared-mode LAN ', `http://${lan}:${port}/probe-lan`],
];

const results = [];
for (const [label, url] of targets) {
  const r = await page.evaluate(async (u) => {
    try {
      const resp = await fetch(u, { cache: 'no-store' });
      return { ok: resp.ok, status: resp.status };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }, url);
  results.push([label, url, r]);
}

await browser.close();
await new Promise((r) => server.close(r));

console.log('=== upgrade-insecure-requests: ' + (WITH_UIR ? 'PRESENT' : 'ABSENT') + ' ===');
console.log(`page origin http://127.0.0.1:${port}   lan ${lan}`);
for (const [label, url, r] of results) {
  console.log(
    `  ${label}  ${url.padEnd(42)}` +
      (r.ok ? `REACHED  ${r.status}` : `FAILED   ${r.error ?? r.status}`),
  );
}
console.log(`server saw ${seen.length} requests:`);
for (const s of seen) console.log('    ' + s);
console.log(`CSP console messages: ${violations.length}`);
for (const v of violations) console.log('    ' + v);
