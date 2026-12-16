// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// WHERE A SOURCE GATE HAS TO LOOK — FINISH.md P0-203.
// ---------------------------------------------------------------------------
//
// THE DEFECT THIS EXISTS TO STOP
// ------------------------------
// P0-167 removed the `URL.createObjectURL` + `<a download>` idiom — which
// writes nothing on the packaged renderer's `app://` origin and reports success
// anyway — from every call site it could see, and left behind a gate to catch
// the next one. The gate walked a hand-typed array:
//
//     for (const dir of ['apps/desktop/src', 'src']) …
//
// `packages/` was not in it. Three live download buttons in
// `packages/markdown-renderer` — the code block's Save, and the mermaid SVG and
// PNG exports — kept the broken idiom, in components rendered into the same
// window as the converted ones, and the gate reported clean for the whole life
// of the defect. In the packaged app one download wrote a file and the one next
// to it wrote nothing.
//
// THIS IS THE SECOND TIME. The route census had the mirror problem: a monorepo
// package directory outside a sweep's scope. A hand-typed root list is a
// promise that somebody will remember to edit it when a package is added, and
// that promise has now been broken twice. So the list is DERIVED.
//
// WHAT "DERIVED" MEANS HERE
// -------------------------
// `workspacePackageDirs()` reads the `workspaces` field of the repo's
// package.json — the same field npm uses to decide what a workspace IS — and
// expands it. `rendererSourceRoots()` returns those packages' source
// directories plus the two application trees. A new package under `packages/`
// is in scope for every gate that calls this on the day it is created, with no
// edit anywhere.
//
// The two application trees stay explicit because they are NOT workspaces:
// package.json's `workspaces` is `["packages/*"]` and `apps/desktop` is not in
// it (see apps/desktop/src/lib/__tests__/source-roots.test.ts for why `src/`
// cannot be folded away — Next requires the App Router at `src/app/`). Being
// explicit is not the defect; being explicit AND unchecked was. So
// `uncoveredWorkspacePackages()` asserts the returned roots actually cover
// every workspace package, and a gate that calls it fails with the package
// name rather than passing over it.
//
// FINDING THE REPO ROOT
// ---------------------
// By walking up from THIS file until a package.json with a `workspaces` field
// appears — never by counting `..` segments. The first draft of the P0-167 gate
// computed its root with six `..` where seven were needed; both subject
// directories resolved to paths that do not exist, the scan walked zero files,
// found zero offences and PASSED. A gate that cannot fail is the same class of
// defect as the one being gated. Counting levels is how that happens, so
// nothing here counts levels: an import path that is wrong fails loudly at
// import time, which is the property we want.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root: the nearest ancestor whose package.json has `workspaces`. */
export const REPO_ROOT = (() => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (pkg && pkg.workspaces) return dir;
      } catch {
        // A package.json that does not parse is not the root we want; keep going.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        'tools/source-roots.mjs: walked to the filesystem root without finding a package.json ' +
          'declaring "workspaces". Every gate that derives its scan roots depends on this, so ' +
          'this throws rather than returning a guess that would make those gates vacuous.',
      );
    }
    dir = parent;
  }
})();

const rel = (p) => path.relative(REPO_ROOT, p).split(path.sep).join('/');

/** The raw `workspaces` globs from the repo manifest. */
export function workspaceGlobs() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const raw = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `${REPO_ROOT}/package.json declares no workspace globs. Gates derive their scan roots ` +
        'from this field; an empty derivation would silently narrow every sweep to nothing.',
    );
  }
  return raw;
}

/**
 * Every workspace package directory, repo-relative, sorted.
 *
 * Supports the two forms this repo uses and the only two npm workspaces
 * commonly take: a literal directory, and a single trailing `*` segment. An
 * unsupported glob THROWS — silently ignoring one would reintroduce exactly the
 * "package outside the sweep" defect, one level of indirection further away.
 */
export function workspacePackageDirs() {
  const dirs = new Set();
  for (const glob of workspaceGlobs()) {
    const normalized = glob.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalized.includes('*')) {
      if (fs.existsSync(path.join(REPO_ROOT, normalized, 'package.json'))) dirs.add(normalized);
      continue;
    }
    const star = normalized.lastIndexOf('/*');
    if (star === -1 || normalized.slice(star + 2).includes('*') || normalized.slice(0, star).includes('*')) {
      throw new Error(
        `tools/source-roots.mjs cannot expand the workspace glob "${glob}". Teach it this shape ` +
          'rather than dropping it: a workspace a gate cannot see is the P0-203 defect.',
      );
    }
    const parent = normalized.slice(0, star);
    const parentAbs = path.join(REPO_ROOT, parent);
    if (!fs.existsSync(parentAbs)) continue;
    for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(parentAbs, entry.name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) dirs.add(rel(candidate));
    }
  }
  return [...dirs].sort();
}

/**
 * The application source trees.
 *
 * Explicit because they are not workspaces — see the header. Checked by
 * `uncoveredWorkspacePackages` all the same.
 */
export const APP_SOURCE_ROOTS = Object.freeze(['src', 'apps/desktop/src']);

/**
 * Every directory a renderer-source gate must walk, repo-relative.
 *
 * Application trees first (so a gate's output reads in the order a person
 * thinks about the repo), then one entry per workspace package: its `src` if it
 * has one, otherwise the package directory itself.
 */
export function rendererSourceRoots() {
  const roots = APP_SOURCE_ROOTS.filter((d) => fs.existsSync(path.join(REPO_ROOT, d)));
  if (roots.length !== APP_SOURCE_ROOTS.length) {
    throw new Error(
      `tools/source-roots.mjs: one of the application source roots is missing (expected ` +
        `${APP_SOURCE_ROOTS.join(', ')}). A gate scanning a directory that does not exist walks ` +
        'zero files and passes, which is how P0-167 stayed green over a broken call site.',
    );
  }
  for (const pkgDir of workspacePackageDirs()) {
    const src = `${pkgDir}/src`;
    roots.push(fs.existsSync(path.join(REPO_ROOT, src)) ? src : pkgDir);
  }
  return roots;
}

/**
 * Workspace packages NOT covered by `roots`. Empty is the only passing answer.
 *
 * This is the assertion the old hand-typed array could not make about itself.
 * Pass it whatever roots a gate actually scans — including a gate that narrows
 * the list for its own reasons — and it names the packages that fell out.
 */
export function uncoveredWorkspacePackages(roots) {
  const normalized = roots.map((r) => r.replace(/\\/g, '/').replace(/\/+$/, ''));
  return workspacePackageDirs().filter(
    (pkgDir) => !normalized.some((r) => r === pkgDir || r.startsWith(`${pkgDir}/`)),
  );
}
