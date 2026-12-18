// Serve the built app for QA, with no compiler in the loop.
//
// QA ran against `next dev`, which compiles routes on demand. That is the right
// server for developing and the wrong one for measuring: the first hit on a
// cold route can take many seconds, and the capture pass went from 1.6 to 3.4
// minutes with five of sixteen screens timing out — including both settings
// screens, which were the ones carrying real findings. The finding count then
// FELL, which looks like progress and is the opposite.
//
// A statically exported build has no such variance. Everything is a file, every
// request is the same speed, and a screen that fails to capture failed for a
// reason worth investigating rather than because webpack was busy.
//
// No dependency: a static file server is thirty lines, and adding a package to
// the tree to serve a directory is a poor trade.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTS, assertMayBind, STATIC_SERVER_HEADER } from './ports.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// P1-27: which directory is served is overridable so a QA capture can be
// built and served while the desktop app is running, without overwriting
// `out/` — the directory electron-builder packages and the only copy of the
// last shipped export.
//
// Falls back to `out/` when the QA-only export has not been built, so an
// ad-hoc `playwright test --config=playwright.qa.config.ts` against whatever
// build is already on disk still works. Serving an empty directory would
// have produced sixteen blank screenshots and a finding count of zero, which
// reads as a clean bill of health.
const REQUESTED = path.resolve(HERE, '..', '..', process.env.QA_STATIC_DIR || 'out');
const FALLBACK = path.resolve(HERE, '..', '..', 'out');
const ROOT = fs.existsSync(path.join(REQUESTED, 'index.html')) ? REQUESTED : FALLBACK;
if (ROOT !== REQUESTED) {
  console.warn(`[qa-serve] ${REQUESTED} has no index.html — serving ${ROOT} instead`);
}
// P4-8: the port comes from tools/qa/ports.json, and a port declared for a
// `next dev` server is refused outright rather than served.
//
// This file used to default to 3459 — the port playwright.reachability.config.ts
// gives the `surfaces` dev server. Because Playwright's `reuseExistingServer`
// accepts anything that answers, an instance of THIS server left running from
// an earlier session became the subject of the surfaces tests, which then
// exercised a static export built before the change under test. A planted
// crash "did not reproduce". Nothing errored; the wrong program simply got
// there first.
//
// It was worked around by moving the default to 3457. That fixes one pair of
// numbers and leaves the mechanism: `QA_PORT=3459 npm run qa:serve` recreates
// it exactly. assertMayBind refuses instead.
const PORT = Number(process.env.QA_PORT || PORTS.qaStatic.port);
assertMayBind(PORT, 'static');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// Anything that is a FILE the page asked for, rather than a route it navigated
// to. Extensions the app actually serves, not a general "has a dot" test: a
// client-side route can contain a dot and must still get the shell.
const ASSET = /\.(js|mjs|css|json|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|txt|wasm)$/i;

if (!fs.existsSync(ROOT)) {
  console.error(`no build at ${ROOT} — run "npm run build" first`);
  process.exit(1);
}

http
  .createServer((req, res) => {
    // Say what this server is, on every response.
    //
    // P4-8: the reason a stale static server could impersonate `next dev` for
    // a whole session is that neither Playwright nor anything else ever asked.
    // One header makes the substitution detectable in a single request —
    // tools/qa/warm-dev.mjs fails the reachability run when it finds this on a
    // port that is supposed to be a dev server.
    res.setHeader(STATIC_SERVER_HEADER, `serving ${path.basename(ROOT)}`);
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    let file = path.join(ROOT, url);

    // Directory or extensionless route: try index.html, then the SPA fallback.
    // The app routes client-side, so /c/<id>/ must serve the shell rather than
    // 404 — otherwise every conversation URL breaks under QA and looks like an
    // app bug.
    try {
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        file = path.join(file, 'index.html');
      }
      if (!fs.existsSync(file)) {
        const asHtml = `${file.replace(/[\\/]+$/, '')}.html`;
        if (fs.existsSync(asHtml)) {
          file = asHtml;
        } else if (ASSET.test(url)) {
          // A missing ASSET is a missing asset, and has to 404.
          //
          // FINISH.md P4-2. The SPA fallback used to answer everything,
          // including a chunk that was not there — so a request for a stale
          // `/_next/static/chunks/….js` came back 200 with the HTML shell, the
          // browser tried to parse markup as JavaScript, and the app rendered
          // nothing at all. The capture then photographed a blank page.
          //
          // It happens for real: rebuilding `out-qa` while a capture is in
          // flight rewrites every hashed filename under it, and three shots in
          // one run came back as an unpainted page with no console error and no
          // failed request to explain why. Both of those absences were this
          // line — the server had said "here is your chunk" about a file it did
          // not have, so from the browser's side nothing had gone wrong.
          //
          // 404 states the true thing. The browser logs one clear failure, the
          // shot records it, and the next person reads a cause instead of a
          // mystery.
          res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          res.end(`no such file: ${url}\n`);
          return;
        } else {
          file = path.join(ROOT, 'index.html');
        }
      }
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
        // Never cache: a QA run must measure what was just built.
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(e));
    }
  })
  .listen(PORT, () => {
    console.log(`QA static server on http://localhost:${PORT} (serving ${ROOT})`);
  });
