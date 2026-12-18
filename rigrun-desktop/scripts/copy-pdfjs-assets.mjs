// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-271 — stage pdf.js's runtime assets into `public/pdfjs/`.
 *
 * OWNER DECISION TAKEN 2026-09-21 (Jesse): ADOPT pdf.js. Reading an attached
 * PDF inside the product you attached it to is table stakes; the honest
 * refusal at `content-panel-file.tsx` was correct and was still a visible gap
 * on a core file-handling path.
 *
 * WHY THESE THREE THINGS ARE STATIC FILES RATHER THAN BUNDLED IMPORTS.
 *
 *   pdf.worker.min.mjs   pdf.js parses and rasterises on a worker. The
 *                        bundler-idiomatic route is
 *                        `new Worker(new URL('pdfjs-dist/build/…',
 *                        import.meta.url))`, which makes the worker's
 *                        existence depend on webpack emitting a chunk
 *                        correctly inside a Next static export that is then
 *                        served over Electron's `app:` protocol. If that
 *                        resolution is wrong the preview fails SILENTLY —
 *                        which is the shape this repository files a dozen
 *                        times a wave. A file at a known path under the
 *                        export is checkable by a gate and by a person.
 *   standard_fonts/      The base-14 fonts (Helvetica, Times, Courier …).
 *                        Without them pdf.js raises "Ensure that the
 *                        `standardFontDataUrl` API parameter is provided" and
 *                        the page renders with missing glyphs. Measured: a
 *                        300x120 PDF whose only font is Helvetica.
 *   cmaps/               CID character maps. Only CJK and some complex-script
 *                        PDFs need them. They are included ANYWAY, 1.5 MB, on
 *                        the grounds that this product ships an Arabic locale
 *                        and a Japanese and Korean one: omitting them would
 *                        degrade exactly the users that investment was for,
 *                        and it would degrade quietly.
 *
 * CSP: none of this needs a policy change, which is what made this dependency
 * cheap in the first place. The worker and the asset fetches are same-origin
 * (`worker-src` falls back to `child-src` and then to `default-src 'self'
 * app:`; `connect-src` already carries `'self' app:`). No iframe, no
 * `frame-src`, no Electron `plugins` flag — see P0-249, which measured that
 * `frame-src blob:` WEDGES the main process in real Electron 40.
 *
 * The destination is gitignored: it is a copy of a dependency, not source.
 */

import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SRC = join(ROOT, 'node_modules', 'pdfjs-dist');
const DEST = join(ROOT, 'public', 'pdfjs');

/** Exit 2 — could not check / could not do. Never a silent success. */
function cannot(message) {
  console.error(`[copy-pdfjs-assets] COULD NOT STAGE: ${message}`);
  process.exit(2);
}

if (!existsSync(SRC)) {
  cannot(`pdfjs-dist is not installed at ${SRC}. Run npm install.`);
}

const ITEMS = [
  { from: join('build', 'pdf.worker.min.mjs'), to: 'pdf.worker.min.mjs', kind: 'file' },
  { from: 'standard_fonts', to: 'standard_fonts', kind: 'dir' },
  { from: 'cmaps', to: 'cmaps', kind: 'dir' },
];

for (const item of ITEMS) {
  const from = join(SRC, item.from);
  if (!existsSync(from)) {
    cannot(`${item.from} is missing from pdfjs-dist. The package layout changed; this script is wrong, not your tree.`);
  }
}

rmSync(DEST, { recursive: true, force: true });
mkdirSync(DEST, { recursive: true });

let bytes = 0;
for (const item of ITEMS) {
  const from = join(SRC, item.from);
  const to = join(DEST, item.to);
  cpSync(from, to, { recursive: item.kind === 'dir' });
  if (item.kind === 'file') {
    bytes += statSync(to).size;
  } else {
    // Recurse for the report. The number is published in the row, so it is
    // computed rather than remembered.
    const { readdirSync } = await import('node:fs');
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else bytes += statSync(p).size;
      }
    };
    walk(to);
  }
}

console.log(
  `[copy-pdfjs-assets] staged ${ITEMS.length} item(s) into public/pdfjs (${(bytes / 1024 / 1024).toFixed(2)} MB)`,
);
