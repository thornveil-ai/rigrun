// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P1-27: build the static export QA measures, into a directory that is QA's
// alone.
//
// `npm run qa:capture` used to run the ordinary `npm run build`, which emits
// over `out/`. That directory is not scratch space: it is what
// electron-builder packages, and the only copy of the last shipped export on
// disk. Running QA therefore quietly replaced the app someone was about to
// package, and two people could not use the tree at once.
//
// Next reinterprets `distDir` as the OUTPUT directory when `output: 'export'`
// is set (see hasCustomExportOutput in next/dist/export/utils.js: it moves the
// value to the export dir and forces the internal build dir back to `.next`).
// So one variable, NEXT_DIST_DIR, redirects the export; QA_STATIC_DIR tells
// spa-fallback and tools/qa/serve-static.mjs where to find it. They are set to
// the same directory here and must stay that way.
//
// The internal `.next` is shared with a running `next dev`, and that is safe:
// `next build` cleans distDir with an `^(cache|dev|lock)` exclusion, and the
// dev server's state and lock live under `.next/dev`.
//
// Not cross-env: it is one devDependency to set one variable, and this file
// has to exist anyway to keep the two variables in step.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OUT_DIR = process.env.QA_STATIC_DIR || 'out-qa';
const env = { ...process.env, QA_STATIC_DIR: OUT_DIR, NEXT_DIST_DIR: OUT_DIR };

// Both steps run under node directly, with no shell involved.
//
// Two dead ends before this. `npx` with shell:true works but Node warns that
// passing args under a shell is an injection hazard, and the same shell:true
// applied to node split "C:\Program Files\nodejs\node.exe" at the space
// ("'C:\Program' is not recognized"). `npx.cmd` without a shell does not spawn
// at all on Windows. Next ships a plain JS entry point, so invoke that.
const nextBin = fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url));

const steps = [
  { cmd: process.execPath, args: [nextBin, 'build', '--webpack'] },
  { cmd: process.execPath, args: ['scripts/spa-fallback.mjs'] },
];

for (const { cmd, args } of steps) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', env });
  if (r.status !== 0) {
    console.error(`[qa-build] ${cmd} ${args.join(' ')} exited ${r.status}`);
    process.exit(r.status ?? 1);
  }
}

console.log(`[qa-build] static export ready in ${OUT_DIR}/`);
