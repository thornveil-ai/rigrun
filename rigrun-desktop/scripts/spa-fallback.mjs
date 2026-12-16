// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Static-export SPA fallback (PR#46 review): /c/{id} is a client-side
// virtual route with no exported file behind it. Static hosts (the GitHub
// Pages demo deployment) serve 404.html for any unknown path, so without
// this every demo deep link, refresh, or gallery hard-load dead-ends on a
// 404 page. Copying index.html over 404.html makes unknown paths boot the
// app shell instead; the requested URL is preserved by the host, and the
// root page's URL sync restores the conversation from it.
//
// Harmless for the packaged Electron build: its app:// protocol handler
// serves index.html for /c/* directly and never consults 404.html.

import { copyFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// P1-27: QA builds emit to their own directory so they do not overwrite the
// `out/` that electron-builder packages. Default is unchanged.
const outDir = process.env.QA_STATIC_DIR || 'out';
const src = fileURLToPath(new URL(`../${outDir}/index.html`, import.meta.url));
const dst = fileURLToPath(new URL(`../${outDir}/404.html`, import.meta.url));

if (existsSync(src)) {
  copyFileSync(src, dst);
  console.log(`[spa-fallback] ${outDir}/404.html <- ${outDir}/index.html`);
} else {
  console.log(`[spa-fallback] no ${outDir}/index.html — skipped (non-export build)`);
}
