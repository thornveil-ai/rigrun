// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import withBundleAnalyzer from '@next/bundle-analyzer';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const isDev = process.env.NODE_ENV !== 'production';
const isDemo = process.env.NEXT_PUBLIC_DEMO_MODE === 'true';

// DUMB-USER G1: read the app version from package.json at build time so the
// About tab always reflects the real shipped version. Was hardcoded to 0.1.0.
const __dirname = dirname(fileURLToPath(import.meta.url));
let __appVersion = '0.0.0';
try {
  const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8'));
  if (typeof pkg?.version === 'string') __appVersion = pkg.version;
} catch {
  // Fall through to '0.0.0' if package.json is unreadable.
}

const withAnalyzer = withBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

// P1-27: the build directory is overridable so a QA crawl can run while the
// desktop app is running.
//
// `next dev` takes an exclusive lock at `<distDir>/dev/lock`. Both the app
// (port 3456) and the reachability crawl (port 3458) run `next dev` from this
// same directory, so whichever started second died with "Unable to acquire
// lock at .next\dev\lock, is another instance of next dev running?" — the
// crawl's webServer never came up and every test in it failed with
// ERR_CONNECTION_REFUSED. QA was unrunnable at precisely the moment someone
// was using the app, which is the moment you most want to measure it.
//
// Different distDir, different lock. The default is unchanged, so `npm run
// dev` and every packaging script behave exactly as before; only the crawls
// set it. This moves `.next` only — `output: 'export'` still emits to `out/`,
// which is what electron-builder packages and what tools/qa/serve-static.mjs
// serves, so a QA build must also redirect that (see scripts/qa-build.mjs).
const distDir = process.env.NEXT_DIST_DIR || '.next';

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir,
  // Static export for Electron builds (omitted in dev for proxy support)
  ...(isDev ? {} : { output: 'export' }),
  // GitHub Pages sub-path deployment
  ...(isDemo ? { basePath: '/rigrun', assetPrefix: '/rigrun/' } : {}),
  images: { unoptimized: true },
  // P3-1850. LOAD-BEARING for the static export, and it costs one extra round
  // trip per API call THROUGH `next dev` -- measured: `/v1/models`, `/health`,
  // `/v1/conversations` and `/api/v1/tools` each answered `num_redirects=1`,
  // because the dev server 308-redirects every API path that arrives without a
  // trailing slash. The PACKAGED renderer uses absolute URLs and is unaffected.
  //
  // It is not a product defect and is not worth changing. It is recorded HERE,
  // beside the setting, because any request count, latency or retry figure
  // quoted from `npm run e2e` or a `next dev` session is inflated by exactly one
  // redirect per call, and no evidence in this ledger said so until it was
  // measured. An instrument's own overhead belongs where its numbers get quoted.
  //
  // THE FIGURE ABOVE WAS MEASURED ON GETs ONLY, AND A POST DOES NOT SURVIVE
  // THIS. Re-measured 2026-09-23 against the same dev server:
  //
  //     GET  /api/v1/artifacts -> HTTP 200, num_redirects=1
  //     POST /v1/files         -> HTTP 000, num_redirects=0
  //
  // HTTP 000 is no response at all; the Go server logs the GET and never logs
  // the POST. Sent from the app the browser shows "Upload failed: 500" and the
  // message is held back with a Retry, which is the right behaviour for a
  // failure that is real -- but the failure is this setting's, not the
  // product's. The backend accepts the same bytes at the same path: POST
  // /v1/files answers 201, and only the slashed spelling 404s.
  //
  // So the cost is not a latency footnote, it is a CAPABILITY HOLE IN THE
  // INSTRUMENT: no browser-driven harness in this repository can exercise a
  // file attachment, and none of them reports that it cannot. Anything that
  // reads "attachments pass" from a `next dev` run is a vacuous pass.
  //
  // "Not worth changing" still holds for the PACKAGED renderer, which uses
  // absolute URLs and never traverses a rewrite. It was simply decided on
  // evidence that covered one verb.
  //
  // Its other consequence is P3-1849: this product contains a component that
  // normalises TOWARD the slash while the Go server's publicPaths matched
  // exactly, so `/health/` 401'd. That half is fixed in auth_middleware.go.
  trailingSlash: true,
  env: {
    NEXT_PUBLIC_APP_VERSION: __appVersion,
  },
  transpilePackages: [
    '@rigrun/auth',
    '@rigrun/chat-engine',
    '@rigrun/markdown-renderer',
    '@rigrun/network',
    '@rigrun/shared',
    '@rigrun/syntax-highlighter',
  ],
  webpack: (config) => {
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      path: false,
      crypto: false,
    };
    config.resolve.extensionAlias = {
      '.js': ['.ts', '.tsx', '.js', '.jsx'],
      '.mjs': ['.mts', '.mjs'],
    };
    return config;
  },
};

// Development proxy to the Go server.
//
// RIGRUN_SERVER_URL, not RIGRUN_BACKEND_URL: the latter belongs to the Go
// server and names its INFERENCE ENGINE, so a shell that had it set for the
// server pointed this dev proxy at Ollama and every /v1 call 404'd.
// FINISH.md P5-26(1).
//
// P0-61: these rewrites are now the ONLY thing that decides which backend the
// dev UI talks to, and that is a change from how this used to work. The browser
// client emits SAME-ORIGIN relative paths (the argument is at the top of
// apps/desktop/src/lib/api.ts), so `RIGRUN_SERVER_URL=… next dev` is obeyed end
// to end.
//
// It was not obeyed before. The client built ABSOLUTE URLs from a hardcoded
// localhost:8787, which does not traverse a rewrite, so this block was read,
// applied, and then bypassed by the very page it was serving. A dev server
// pointed at :8799 rendered the :8787 profile's conversations and wrote to it.
//
// What that means for edits here: removing or narrowing a rule no longer makes
// a call fall through to a default — it makes it fail against this server,
// which is the intended outcome. Silently reaching the default backend is the
// behaviour that has to stay impossible.
//
// Held by apps/desktop/e2e/backend-isolation.spec.ts (a real dev server pointed
// elsewhere, asserting :8787 is never addressed) and by
// apps/desktop/src/lib/__tests__/backend-url-resolution.test.ts (these three
// rules resolve to RIGRUN_SERVER_URL, and the client emits nothing absolute).
const backendUrl = process.env.RIGRUN_SERVER_URL || 'http://localhost:8787';
if (isDev) {
  nextConfig.rewrites = async () => [
    { source: '/api/v1/:path*', destination: `${backendUrl}/api/v1/:path*` },
    { source: '/v1/:path*', destination: `${backendUrl}/v1/:path*` },
    { source: '/health', destination: `${backendUrl}/health` },
    { source: '/metrics', destination: `${backendUrl}/metrics` },
    // DUMB-USER A3: /c/{id} is a client-side virtual route (history.pushState
    // from conversationStore; the root page syncs state from the URL). It has
    // no filesystem route — a dynamic segment can't be statically exported for
    // the Electron build — so hard loads / deep links get the SPA shell here.
    // The packaged equivalent lives in electron/main/index.ts (app:// handler).
    { source: '/c/:id*', destination: '/' },
  ];
}

export default withAnalyzer(nextConfig);
