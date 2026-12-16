// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * THE ONE FILE-SELECTION RULE FOR THE SCRIPT GATES — FINISH.md P0-207.
 *
 * ===========================================================================
 * WHY THIS EXISTS
 * ===========================================================================
 * Five gates in this repository filtered their own input by EXTENSION, with a
 * bare `continue` placed BEFORE the counter:
 *
 *   scripts/i18n-gate.mjs:546,808        `.tsx`/`.ts` only
 *   scripts/wiring-gate.mjs:815,864      `.tsx` only
 *   scripts/spec-gate.mjs:102            SOURCE_EXT without `.mts`/`.cts`
 *   .github/scripts/check-contract-enums.mjs:1055   SCAN_EXT, skip before count
 *   .github/scripts/check-nist-counts.mjs:292       SCAN_EXT without .json/.html/.ps1
 *
 * Every one of them then printed a total. The total was of the files the gate
 * had CHOSEN TO OPEN, and nothing in the output distinguished that from the
 * tree. A reader finishes such a line believing the sweep happened. The shape
 * the filter excluded is not merely unchecked — it is INVISIBLE, which is the
 * worse half: an unchecked shape can be noticed, an invisible one cannot.
 *
 * .github/scripts/check-dangling-refs.mjs was repaired of exactly this last
 * wave: a 13-extension ALLOWLIST became a DENYLIST plus a NUL sniff, with
 * every skip counted in a named bucket and printed, and every enumerated path
 * accounted for exactly once or the gate exits 2. Scanned went 1905 -> 1964
 * and immediately surfaced four real instances. This module is that repair
 * made reusable, so the next gate inherits it instead of re-deriving it.
 *
 * ===========================================================================
 * THE RULE
 * ===========================================================================
 * A file is SCRIPT — i.e. the gate's subject — UNLESS some named bucket claims
 * it. `script` is the COMPLEMENT of the denylist, never an allowlist, so a
 * source file in a new dialect (`.mts`, `.cts`, and whatever comes after) joins
 * the sweep BY EXISTING rather than by somebody remembering to add it. That
 * inversion is the whole point: an allowlist fails silently closed, a denylist
 * fails loudly open.
 *
 * Every bucket carries a `why`. A skip without a stated reason is
 * indistinguishable from an oversight, which is the defect one level up.
 *
 * ===========================================================================
 * WHAT THIS MODULE DOES NOT DECIDE
 * ===========================================================================
 *   - WHETHER A BUCKET IS RIGHT TO SKIP. `prose` and `data` are skipped by
 *     every TypeScript gate here and that is a real blind spot, stated: a
 *     user-facing sentence in a `.json` fixture, a testid in a `.md` snippet
 *     and an enum in a `.csv` are all outside a TS-parser gate's reach. They
 *     are COUNTED and PRINTED so the size of the hole is a number rather than
 *     a discovery.
 *   - PRUNED DIRECTORIES. `node_modules` and `.git` are not descended at all,
 *     because descending them costs more than every gate here put together.
 *     They are therefore NOT in the accounting — they were never enumerated —
 *     and the `pruned` map reports the names so the omission is on screen.
 *   - MINIFIED AND BINARY CONTENT. Those need the bytes, which this module
 *     never reads: it classifies PATHS. The gates that do open files apply the
 *     NUL sniff and the one-enormous-line test themselves, into their own named
 *     buckets (.github/scripts/check-contract-enums.mjs and
 *     .github/scripts/check-nist-counts.mjs both do). Helpers for that were
 *     exported from here for one revision and had zero callers, which is this
 *     repository's other dominant defect and not one to commit inside the fix
 *     for the first.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * Directories that are not descended.
 *
 * Everything here is either not ours (`node_modules`), not source (`.git`), or
 * a build product whose contents are its generator's problem. `.next` is
 * matched as a PREFIX: this tree carries `.next-s7ux`, `.next-s1ux`,
 * `.next-e2e-demo`, `.next-backend-isolation` and `.next-s7` alongside it,
 * holding 2,918 emitted `.js` files between them, and spec-gate's hand-written
 * list named five of the variants and missed those.
 */
export const PRUNE_DIR = [
  { test: (n) => n === 'node_modules', why: 'third-party packages, not this repository\'s source' },
  { test: (n) => n === '.git', why: 'object store' },
  { test: (n) => /^\.next/.test(n), why: 'Next.js build output, including every .next-<variant>' },
  { test: (n) => /^\.(turbo|cache|swc|vite|parcel-cache)$/.test(n), why: 'tool caches' },
  {
    test: (n) =>
      /^(out|out-qa|dist|dist-electron|release|coverage|playwright-report|test-results|test-output|test-screenshots)$/.test(
        n,
      ),
    why: 'build and run artefacts',
  },
];

/** @returns {string|null} the reason this directory name is not descended. */
export function pruneReason(name) {
  const hit = PRUNE_DIR.find((p) => p.test(name));
  return hit ? hit.why : null;
}

/**
 * Containers whose bytes are not text. The NUL sniff below still catches
 * anything this list does not name, so the list is an optimisation and not the
 * guarantee.
 */
const BINARY_EXT =
  /\.(png|jpe?g|gif|bmp|ico|svgz|webp|avif|pdf|zip|gz|tgz|7z|xz|bz2|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|exe|dll|so|dylib|node|wasm|class|jar|bin|pptx?|docx?|xlsx?|db|sqlite3?|pyc|keystore|jks|p12|pfx|der|icns|tsbuildinfo|trace)$/i;

/**
 * The buckets, in order. First match wins, and the order matters exactly once:
 * `declaration` has to be tested before `script`, because `.d.ts` ends in
 * `.ts`.
 *
 * @type {Array<{name: string, why: string, test: (rel: string) => boolean}>}
 */
export const BUCKETS = [
  {
    name: 'binary',
    why: 'a container whose bytes are not text',
    test: (rel) => BINARY_EXT.test(rel),
  },
  {
    name: 'lockfile',
    why: 'machine-written dependency pins — megabytes with nothing a gate here reads',
    test: (rel) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock)$/i.test(rel),
  },
  {
    name: 'declaration',
    why: 'a `.d.ts` declares types and renders nothing; it has no runtime half to be joined to',
    test: (rel) => /\.d\.[mc]?ts$/i.test(rel),
  },
  {
    name: 'stylesheet',
    why: 'CSS carries no strings, no JSX and no declarations these gates measure',
    test: (rel) => /\.(css|scss|sass|less|styl)$/i.test(rel),
  },
  {
    name: 'markup',
    why:
      'HTML and SVG are text these gates could read and do not. A `data-testid` in a static '
      + 'HTML shell or an inline SVG is outside every rule below',
    test: (rel) => /\.(html?|svg|ejs|hbs|pug)$/i.test(rel),
  },
  {
    name: 'data',
    why:
      'structured data, not script. A user-facing sentence, a testid or an enum member living '
      + 'in a JSON/YAML fixture is a real blind spot and this is its size',
    test: (rel) => /\.(json|jsonc|json5|ya?ml|toml|csv|tsv|xml|plist|ini|env|b64|properties)$/i.test(rel),
  },
  {
    name: 'prose',
    why: 'documentation. Its references are check-dangling-refs.mjs\'s subject, not this one\'s',
    test: (rel) => /\.(md|mdx|markdown|txt|tex|rst|adoc)$/i.test(rel),
  },
  {
    name: 'other-language',
    why:
      'source in a language no TypeScript parser can read. The Go half of the product is '
      + 'measured by the Go-specific rules in each gate, never by this walk',
    test: (rel) =>
      /\.(sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|rb|go|rs|dart|java|kt|kts|swift|cs|c|h|hpp|cc|cpp|m|mm|sql|pl|lua|r|nsh|nsi|nsis|proto|graphql|gql|service|socket|timer|patch|diff|snap|log|out|toc|aux|old|tmp|pre-2026-08-19|gz_)$/i.test(
        rel,
      )
      // `Dockerfile.production` and `Makefile.inc` carry an extension that is
      // not a type. Without this they fall past every bucket below and land in
      // `script`, where a TypeScript parser reads them as an empty file and the
      // gate reports a clean sweep of something it cannot parse.
      || /(^|\/)(Dockerfile|Makefile|Containerfile|Justfile|Procfile)(\.|$)/i.test(rel),
  },
  {
    name: 'no-extension',
    why:
      'Makefile, Dockerfile, LICENSE, CODEOWNERS and friends. Named rather than dropped, '
      + 'because a bare `continue` on exactly this shape is what P0-207 is about',
    test: (rel) => !path.basename(rel).includes('.'),
  },
  {
    name: 'dotfile',
    why: 'tool configuration (.gitignore, .prettierrc, .npmrc) — settings, not source',
    test: (rel) => /(^|\/)\.[\w-]+$/.test(rel),
  },
];

/**
 * THE BOUND ON WHAT A GATE WILL READ — FINISH.md P3-362.
 *
 * On 2026-09-12 an agent's in-flight write left `electron/main/ollama-manager.ts`
 * at 1,365,101,602 bytes for about six minutes. Every gate that reads the tree
 * died in that window with:
 *
 *     RangeError: Invalid string length
 *
 * `lint:gate`, `orphan-check`, `claims-gate` and three vitest suites all
 * reported it, and **a RangeError is indistinguishable from a broken gate.**
 * There is no filename in it, no rule, no count — nothing that tells the reader
 * the gate is fine and one FILE is not. Everyone who saw it had to go and find
 * that out by hand.
 *
 * So a gate reads a bounded amount and, above the bound, says which file and
 * exits 2. Not 1: the code under test is not what is wrong. Not 0: nothing was
 * checked.
 *
 * The bound is 8 MiB. The largest text file this repository actually carries is
 * `FINISH.md` at 0.97 MB and the largest emitted bundle outside a pruned
 * directory is 3.2 MB, so 8 MiB is ~8x the real ceiling and ~0.6% of the write
 * that caused this. A source file above it is itself the finding.
 *
 * Override for a one-off with `RIGRUN_GATE_MAX_FILE_BYTES`. An unparseable or
 * non-positive value is REFUSED rather than defaulted — a typo'd bound that
 * silently reverts to 8 MiB is the same shape of lie as the crash.
 */
export const MAX_READ_BYTES = (() => {
  const raw = process.env.RIGRUN_GATE_MAX_FILE_BYTES;
  if (raw === undefined || raw === '') return 8 * 1024 * 1024;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    // EXIT 2, not a throw. An uncaught module-load error exits 1, and 1 means
    // "checked, and here is what is wrong with YOUR CODE". Nothing was checked:
    // the gate's own configuration is malformed. Printing a stack trace for a
    // typo'd environment variable is the same category error one level down.
    console.error(
      `file-census: COULD NOT CHECK — RIGRUN_GATE_MAX_FILE_BYTES=${JSON.stringify(raw)} `
      + 'is not a positive number of bytes.\n'
      + '  It is NOT defaulted back to 8 MiB: a bound that silently ignores what it was\n'
      + '  told is the same shape of lie as the crash this setting exists to prevent.\n'
      + '  Unset it, or give it a byte count. Exit 2.',
    );
    process.exit(2);
  }
  return n;
})();

/** Human bytes for a message a person reads once, in a hurry. */
export function humanBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} bytes`;
}

/**
 * Read a file as text, or report that it is too large to read.
 *
 * For gates that open a path they were handed rather than one `census()`
 * enumerated. Never throws on size: the caller decides, and the caller's
 * correct decision is exit 2.
 *
 * @param {string} abs
 * @returns {{text: string, bytes: number} | {text: null, bytes: number}}
 */
export function readTextBounded(abs) {
  const bytes = fs.statSync(abs).size;
  if (bytes > MAX_READ_BYTES) return { text: null, bytes };
  return { text: fs.readFileSync(abs, 'utf8'), bytes };
}

/**
 * The message to print before exiting 2, or null if nothing was over the bound.
 *
 * NAMES THE FILE. That is the entire difference between this and the crash it
 * replaces.
 *
 * @param {string} label the gate's own name, as it prints it elsewhere
 * @param {Array<{rel: string, bytes: number}>} oversized
 * @returns {string|null}
 */
export function oversizeError(label, oversized) {
  if (!oversized || !oversized.length) return null;
  const lines = oversized
    .slice()
    .sort((a, b) => b.bytes - a.bytes)
    .map((o) => `  ${o.rel} — ${humanBytes(o.bytes)}`);
  return [
    `${label}: COULD NOT CHECK — ${oversized.length} file(s) over the ${humanBytes(MAX_READ_BYTES)} read bound:`,
    ...lines,
    '  A file this size is not source. It is almost always a runaway write still in',
    '  flight, and reading it would abort this gate with `RangeError: Invalid string',
    '  length` — an error that names no file and reads as the gate being broken.',
    '  Nothing here is a verdict on your code. Fix or remove the file above and re-run.',
    '  Raise the bound deliberately with RIGRUN_GATE_MAX_FILE_BYTES if it is genuine. Exit 2.',
  ].join('\n');
}

/**
 * Which bucket claims this path, or `null` if it is SCRIPT.
 *
 * `null` is the open case ON PURPOSE. Anything no bucket names is read.
 *
 * @param {string} rel repo-relative, forward-slashed
 * @returns {string|null}
 */
export function bucketOf(rel) {
  // Normalised HERE rather than at every call site, and that is not tidiness.
  // Every bucket below anchors on `/`, so a Windows path reaching this function
  // with backslashes silently matches NOTHING: `C:\...\.gitignore` would fail
  // the `dotfile` test, fail `no-extension` (it contains a dot), and land in
  // `script`, where a TypeScript parser would be handed an ignore file — a
  // misclassification that produces a clean-looking count on Windows and a
  // different one on ubuntu. The defect class this module exists to end,
  // reintroduced by a path separator.
  const p = String(rel).replace(/\\/g, '/');
  for (const b of BUCKETS) if (b.test(p)) return b.name;
  return null;
}

/**
 * Extensions parsed with JSX positions enabled. Everything else script is read
 * for SHAPE.
 *
 * The ONE place an extension decides anything here, and it decides WHICH PARSER,
 * never WHETHER TO LOOK. That distinction is the whole of P0-207.
 */
const JSX_EXT = /\.[jt]sx$/i;
export const isJsxSource = (rel) => JSX_EXT.test(rel);

/**
 * Walk a tree, bucketing EVERY file it enumerates.
 *
 * Nothing leaves this function uncounted. `script` is the files the caller is
 * to read; `skipped` is a Map of bucket name -> count, and `pruned` is a Map of
 * pruned directory name -> count of directories not descended.
 *
 * @param {string} rootAbs absolute directory to walk
 * @param {(abs: string) => string} toRel how the caller spells a path
 * @returns {{script: string[], skipped: Map<string, number>, pruned: Map<string, number>, total: number}}
 */
export function census(rootAbs, toRel) {
  const script = [];
  const skipped = new Map();
  const pruned = new Map();
  /** @type {Array<{rel: string, bytes: number}>} — script files over MAX_READ_BYTES. */
  const oversized = [];
  let total = 0;
  if (!fs.existsSync(rootAbs)) return { script, skipped, pruned, oversized, total };

  const stack = [rootAbs];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (pruneReason(e.name)) {
          pruned.set(e.name, (pruned.get(e.name) ?? 0) + 1);
          continue;
        }
        stack.push(p);
        continue;
      }
      if (!e.isFile()) continue; // a symlink or socket is not a file we read
      total += 1;
      const r = toRel(p);
      const bucket = bucketOf(r);
      if (bucket) {
        skipped.set(bucket, (skipped.get(bucket) ?? 0) + 1);
        continue;
      }
      // Only files the caller will actually READ are measured. A 2 GB `.zip`
      // is `binary` and nobody opens it; a 1.3 GB `.ts` is the thing that
      // killed six gates. The size test therefore sits AFTER the path buckets,
      // and `oversize` is a named bucket like every other skip so the
      // accounting still closes — P0-207's rule, not an exception to it.
      let bytes = 0;
      try {
        bytes = fs.statSync(p).size;
      } catch {
        bytes = 0; // unstattable: let the reader fail on its own terms
      }
      if (bytes > MAX_READ_BYTES) {
        oversized.push({ rel: r, bytes });
        skipped.set('oversize', (skipped.get('oversize') ?? 0) + 1);
        continue;
      }
      script.push(r);
    }
  }
  return { script, skipped, pruned, oversized, total };
}

/** Merge one census into another, in place. */
export function mergeCensus(into, from) {
  into.script.push(...from.script);
  if (from.oversized?.length) (into.oversized ??= []).push(...from.oversized);
  for (const [k, v] of from.skipped) into.skipped.set(k, (into.skipped.get(k) ?? 0) + v);
  for (const [k, v] of from.pruned) into.pruned.set(k, (into.pruned.get(k) ?? 0) + v);
  into.total += from.total;
  return into;
}

export const emptyCensus = () => ({
  script: [],
  skipped: new Map(),
  pruned: new Map(),
  oversized: [],
  total: 0,
});

/** "12 binary, 3 prose, 1 data" — every bucket, in a fixed order, for the summary line. */
export function describeSkips(skipped) {
  const order = BUCKETS.map((b) => b.name);
  const parts = [];
  for (const name of order) {
    const n = skipped.get(name);
    if (n) parts.push(`${n} ${name}`);
  }
  for (const [name, n] of skipped) if (!order.includes(name) && n) parts.push(`${n} ${name}`);
  return parts.length ? parts.join(', ') : 'nothing skipped';
}

/**
 * THE COUNT MUST EQUAL THE WORK.
 *
 * Every enumerated path is accounted for exactly once: read, or in one named
 * bucket. If the arithmetic does not close, a path is being dropped by no rule
 * that says so — which is the defect class this module exists to end — and the
 * gate must report that it COULD NOT CHECK rather than a result.
 *
 * @returns {string|null} the message to print before exiting 2, or null if it balances.
 */
export function accountingError(label, total, read, skipped, extra = new Map()) {
  let sum = read;
  for (const n of skipped.values()) sum += n;
  for (const n of extra.values()) sum += n;
  if (sum === total) return null;
  const named = [...skipped, ...extra].map(([k, v]) => `${v} ${k}`).join(', ');
  return (
    `${label}: COULD NOT CHECK — ${total} file(s) enumerated but ${sum} accounted for\n`
    + `  (${read} read${named ? ', ' + named : ''}).\n`
    + '  A file is being skipped by no rule that says so, so every count printed below it\n'
    + '  would overstate the sweep. Exit 2.'
  );
}
