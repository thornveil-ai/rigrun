// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The ONE TypeScript module resolver in this repository.
 *
 * WHY IT IS A LIBRARY AND NOT A COPY
 * ----------------------------------
 * scripts/orphan-check.mjs learned this resolver the hard way and its comments
 * record every lesson: the two-source-tree `@/*` ambiguity, TypeScript's
 * `./client.js` -> `client.ts` ESM rewrite (which, unknown, reported nine LIVE
 * modules as orphans), case-exact existence checks so a Windows answer equals
 * ubuntu's, and ts.preProcessFile instead of a regex so a dynamic
 * `import(...)` is still an edge.
 *
 * scripts/wiring-gate.mjs needs the same graph one level down — not "which
 * modules are reachable" but "which DECLARATIONS are consumed". A second
 * resolver would have re-learned all four of those lessons, wrongly, and this
 * repository's own dominant defect is having grown two of everything under one
 * import alias. So the resolver moved here unchanged and both gates import it.
 *
 * The extraction is proven by output equality: `node scripts/orphan-check.mjs
 * --report` produces byte-identical output before and after the move.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { MAX_READ_BYTES } from './file-census.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
const SEP = path.sep;

/** Repo-relative, forward-slashed, so every string in these gates compares. */
export const rel = (p) => path.relative(ROOT, p).split(SEP).join('/');
export const abs = (r) => path.join(ROOT, r.split('/').join(SEP));

export const SOURCE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
export const RESOLVE_EXT = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

export const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  '.next-e2e',
  '.next-reachability',
  '.next-reachability-surfaces',
  'out',
  'out-qa',
  'dist',
  'dist-electron',
  'release',
  'coverage',
  'playwright-report',
  'test-results',
  'test-output',
]);

/**
 * The trees whose contents these gates are responsible for.
 *
 * Shared because a subject list that drifts between two gates means one of
 * them is measuring a tree the other is not, silently.
 */
export const SUBJECT_DIRS = [
  'src',
  'apps/desktop/src',
  'electron',
  'packages/auth/src',
  'packages/chat-engine/src',
  'packages/markdown-renderer/src',
  'packages/network/src',
  'packages/shared/src',
  'packages/syntax-highlighter/src',
];

export const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec|stories)\.(tsx?|jsx?)$/;

/** Read tsconfig.json's `paths` without a full config parse (comments and all). */
export function readPathMappings() {
  const text = fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8');
  const parsed = ts.parseConfigFileTextToJson('tsconfig.json', text);
  if (parsed.error) {
    throw new Error('tsconfig.json did not parse: ' + JSON.stringify(parsed.error.messageText));
  }
  const paths = parsed.config?.compilerOptions?.paths;
  if (!paths || Object.keys(paths).length === 0) {
    // Not a warning. Every `@/` import in the app would silently become
    // "external" and the whole check would pass by measuring nothing.
    throw new Error('tsconfig.json has no compilerOptions.paths — refusing to run blind');
  }
  return paths;
}

const PATHS = readPathMappings();

/**
 * Does this file exist, with EXACTLY this spelling?
 *
 * `fs.statSync` on Windows and macOS answers yes to `./Chat-Layout.tsx` when
 * the file on disk is `chat-layout.tsx`. CI runs on ubuntu, which answers no.
 * Resolving case-insensitively here would mean these scripts resolve an import
 * that CI cannot — and the symptom in CI would be a brand new "orphan" in a
 * file nobody touched, with an error message pointing at entirely the wrong
 * thing. Reading the directory and comparing byte-for-byte makes the local
 * answer the same as CI's answer, which is the only kind of gate worth having.
 *
 * The listing is cached: this resolves a few thousand candidate paths and
 * without the cache that is a few thousand readdir syscalls.
 */
const dirCache = new Map();
function entriesOf(dir) {
  let hit = dirCache.get(dir);
  if (hit === undefined) {
    try {
      hit = new Set(fs.readdirSync(dir));
    } catch {
      hit = null;
    }
    dirCache.set(dir, hit);
  }
  return hit;
}

export const existsFile = (p) => {
  const entries = entriesOf(path.dirname(p));
  if (!entries || !entries.has(path.basename(p))) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * TypeScript's ESM rewrite: a specifier ending `.js` names the `.ts` beside it.
 *
 * Not a nicety — this single rule is the difference between a working check and
 * a wall of false positives. Every package barrel in this repo is written
 * `export { SSEClient } from './sse-client.js'`, which is the correct NodeNext
 * spelling and resolves to `client.ts` on disk. The first run of orphan-check
 * did not know that, failed to resolve a single one of those edges, and
 * confidently reported nine live modules of `packages/network` as orphans with
 * ZERO importers — modules the runtime crawl had watched the browser load
 * ninety seconds earlier.
 */
function tsSiblings(base) {
  const m = base.match(/\.(js|jsx|mjs|cjs)$/);
  if (!m) return [];
  const stem = base.slice(0, -m[0].length);
  const map = { js: ['.ts', '.tsx'], jsx: ['.tsx'], mjs: ['.mts', '.ts'], cjs: ['.cts', '.ts'] };
  return (map[m[1]] ?? []).map((e) => stem + e);
}

/** `./x` -> `./x.ts`, `./x.tsx`, `./x/index.ts`, … in a fixed, documented order. */
export function resolveAsFile(base) {
  for (const s of tsSiblings(base)) {
    if (existsFile(s)) return s;
  }
  if (existsFile(base) && SOURCE_EXT.includes(path.extname(base))) return base;
  for (const e of RESOLVE_EXT) {
    if (existsFile(base + e)) return base + e;
  }
  for (const e of RESOLVE_EXT) {
    const i = path.join(base, 'index' + e);
    if (existsFile(i)) return i;
  }
  return null;
}

/**
 * Resolve one import specifier to a repo-relative file, or null if external.
 *
 * `ambiguities` collects the case that motivated writing this by hand instead
 * of calling ts.resolveModuleName: a mapping with two candidate roots where
 * BOTH exist on disk. TypeScript takes the first and says nothing. Here that is
 * a reported finding, because a file present under both `src/` and
 * `apps/desktop/src/` is a genuine hazard in this repo and silently picking one
 * is how an analysis produces a confident wrong answer.
 */
export function resolveImport(spec, fromFile, ambiguities) {
  if (spec.startsWith('.')) {
    const hit = resolveAsFile(path.resolve(path.dirname(fromFile), spec));
    return hit ? rel(hit) : null;
  }

  for (const [pattern, targets] of Object.entries(PATHS)) {
    const star = pattern.indexOf('*');
    let tail = null;
    if (star === -1) {
      if (spec !== pattern) continue;
      tail = '';
    } else {
      const head = pattern.slice(0, star);
      const rest = pattern.slice(star + 1);
      if (!spec.startsWith(head) || !spec.endsWith(rest)) continue;
      tail = spec.slice(head.length, spec.length - rest.length);
    }

    const hits = [];
    for (const target of targets) {
      const candidate = target.includes('*') ? target.replace('*', tail) : target;
      const resolved = resolveAsFile(path.resolve(ROOT, candidate));
      if (resolved) hits.push(rel(resolved));
    }
    if (hits.length > 1) {
      ambiguities.push({ spec, from: rel(fromFile), candidates: hits });
    }
    if (hits.length > 0) return hits[0];
  }

  // Workspace packages imported by their package name rather than an alias.
  if (spec.startsWith('@rigrun/')) {
    const name = spec.slice('@rigrun/'.length).split('/')[0];
    const hit = resolveAsFile(path.join(ROOT, 'packages', name, 'src', 'index.ts'));
    if (hit) return rel(hit);
  }

  return null; // node_modules, node: builtins, css, everything external
}

/**
 * Every specifier a file imports, including dynamic `import()` and `require()`.
 *
 * ts.preProcessFile rather than a regex: a lazily-loaded panel is pulled in by
 * `next/dynamic` around a dynamic `import(...)`, and a regex over `^import`
 * misses all of them — which would report every lazily-loaded panel as an
 * orphan. That failure mode is worse than no check, because it is a wall of
 * false positives that teaches people to add exceptions.
 */
export function importsOf(file) {
  const text = fs.readFileSync(abs(file), 'utf8');
  const pre = ts.preProcessFile(text, /*readImportFiles*/ true, /*detectJavaScriptImports*/ true);
  return pre.importedFiles.map((f) => f.fileName);
}

/**
 * Source files this walker refused to hand back because they are over
 * `MAX_READ_BYTES` — FINISH.md P3-362.
 *
 * Module-level and shared BY DESIGN. `walk()` is called once per subject
 * directory (orphan-check calls it 40-odd times), so a per-call return value
 * would have to be threaded through every one of those call sites and the one
 * that forgot would be silently unbounded again. A gate asks this list once,
 * just before it starts reading, and exits 2 if it is not empty.
 *
 * @type {Array<{rel: string, bytes: number}>}
 */
export const OVERSIZED = [];

/** Every source file under a repo-relative directory, skipping build output. */
export function walk(dir, out = []) {
  const start = abs(dir);
  if (!fs.existsSync(start)) return out;
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        stack.push(p);
      } else if (SOURCE_EXT.includes(path.extname(e.name))) {
        // P3-362: every consumer of this list goes on to read the file. A
        // 1.3 GB `.ts` mid-write aborts the whole gate with `RangeError:
        // Invalid string length`, which names nothing. Record it and leave it
        // out, so the caller can name it and exit 2 instead of dying.
        let bytes = 0;
        try {
          bytes = fs.statSync(p).size;
        } catch {
          bytes = 0;
        }
        const r = rel(p);
        if (bytes > MAX_READ_BYTES) {
          if (!OVERSIZED.some((o) => o.rel === r)) OVERSIZED.push({ rel: r, bytes });
          continue;
        }
        out.push(r);
      }
    }
  }
  return out;
}
