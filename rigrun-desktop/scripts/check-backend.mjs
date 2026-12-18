// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Fail the packaging build loudly if the Go backend binary was not produced,
// OR if the binary that IS there is older than the Go source it claims to be.
//
// FINISH.md P0-75. Existence was the only thing this checked, and existence is
// not the property that failed. The binary sitting in resources/backend on
// 2026-08-25 was built on 2026-08-24 and predated the P5-26 data-dir
// conversion. Two independent audits hit the same artefact:
//
//   * it does not contain the string `memory_status` at all, which is why the
//     P3-22 memory-badge fix looked dead in Electron even after the Go, OpenAPI
//     and renderer halves were all correct; and
//   * it wrote its chat store to $HOME/.rigrun/chat DESPITE RIGRUN_DATA_DIR
//     being set, while files/auth/memory correctly honoured it — which is very
//     likely the fourth write path that put four unexplained conversations into
//     Jesse's real profile at 02:28 on 2026-08-25 (P0-67).
//
// Neither is a Go bug. The source was right both times. A packaged app shipping
// a backend older than its frontend is a whole class of "works in dev, broken
// when installed", and it is invisible by construction: the installer is the
// right size, the binary runs, and the only symptom is a feature that silently
// does nothing.
//
// `dist:{win,mac,linux}` run build:backend:<platform> immediately before this,
// so in those lanes the check is trivially satisfied. It exists for every OTHER
// way the binary gets packaged — electron-builder invoked directly, a lane that
// skipped the build step, a developer's stale tree — where it is the only thing
// that notices.
//
// NO OVERRIDE, deliberately. The remedy is one command, and a gate with an
// escape hatch becomes a gate with the escape hatch permanently set.
import { printCoverageNote } from './lib/coverage-note.mjs';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const desktopRoot = process.cwd();
const dir = join(desktopRoot, 'resources', 'backend');
const goServerDir = join(desktopRoot, '..', 'go-server');

const candidates = ['rigrun-server.exe', 'rigrun-server'];
const present = candidates
  .map((f) => join(dir, f))
  .filter((f) => existsSync(f));

if (present.length === 0) {
  console.error(
    `\n[check:backend] FATAL: no backend binary in ${dir}.\n` +
    `Run build:backend:{win,mac,linux} before packaging — the installer must bundle the Go server.\n`,
  );
  process.exit(1);
}

// ---------------------------------------------------------------- freshness
//
// The newest thing that can change what the compiled server DOES: any
// non-test .go file, plus the module files that decide which dependency
// versions get linked in.
//
// `_test.go` files are skipped because they are not compiled into cmd/serve, so
// editing one does not make a built binary wrong — and counting them would fire
// this gate on changes that cannot possibly affect the artefact, which is how a
// gate teaches people to ignore it.
const SKIP_DIRS = new Set(['node_modules', 'vendor', '.git', 'testdata', 'dist', 'bin']);

/** @returns {{path: string, mtimeMs: number} | null} */
function newestGoSource(root) {
  /** @type {{path: string, mtimeMs: number} | null} */
  let newest = null;
  const consider = (p) => {
    let st;
    try { st = statSync(p); } catch { return; }
    if (newest === null || st.mtimeMs > newest.mtimeMs) newest = { path: p, mtimeMs: st.mtimeMs };
  };
  const walk = (d) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(full);
      } else if (e.isFile()) {
        if (e.name.endsWith('.go') && !e.name.endsWith('_test.go')) consider(full);
        else if (e.name === 'go.mod' || e.name === 'go.sum') consider(full);
      }
    }
  };
  walk(root);
  return newest;
}

if (!existsSync(goServerDir)) {
  // Packaging from something that is not a full checkout (a release lane that
  // fetched only the desktop, say). Nothing to compare against — say so rather
  // than passing quietly, because "I could not check" is not "it is fresh".
  console.log(
    `[check:backend] backend binary present — OK (freshness NOT checked: no Go source at ${goServerDir})`,
  );
  process.exit(0);
}

const newest = newestGoSource(goServerDir);
if (newest === null) {
  console.error(
    `\n[check:backend] FATAL: ${goServerDir} exists but contains no .go files.\n` +
    `  Refusing to report the bundled binary as fresh against a source tree that is not there.\n`,
  );
  process.exit(1);
}

let stale = false;
for (const bin of present) {
  const binMtime = statSync(bin).mtimeMs;
  if (binMtime < newest.mtimeMs) {
    stale = true;
    console.error(
      `\n[check:backend] FATAL: ${bin} is STALE.\n` +
      `    binary built   ${new Date(binMtime).toISOString()}\n` +
      `    newest Go src  ${new Date(newest.mtimeMs).toISOString()}  ${newest.path}\n` +
      `\n` +
      `  Packaging this would ship a server older than the frontend that talks to it —\n` +
      `  FINISH.md P0-75/P0-67: the last stale bundle silently dropped a /health field the\n` +
      `  UI depended on, and ignored RIGRUN_DATA_DIR for the chat store.\n` +
      `\n` +
      `  Fix: npm run build:backend:win | build:backend:mac | build:backend:linux\n`,
    );
  }
}
if (stale) process.exit(1);

console.log(
  `[check:backend] backend binary present and newer than every Go source — OK\n` +
  `    checked  ${present.join(', ')}\n` +
  `    against  ${newest.path} (${new Date(newest.mtimeMs).toISOString()})`,
);
printCoverageNote('check:backend', [
  'WHETHER THE BINARY RUNS, OR IS THE RIGHT ARCHITECTURE. Presence and mtime only.',
  '_test.go FILES. Deliberately excluded from the freshness comparison, because they are not\n'
    + 'compiled into the artefact.',
  'THE dist:* LANES ALREADY REBUILD THE BACKEND, so this gate is trivially satisfied there. It\n'
    + 'exists for every OTHER packaging route, which is where a stale binary actually ships.',
]);
