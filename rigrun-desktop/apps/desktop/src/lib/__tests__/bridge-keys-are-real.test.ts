// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-168 — a reference to a bridge the preload does not expose is a
// FAILING GATE, not a button that quietly never renders.
//
// WHAT HAPPENED
// -------------
// `electron/preload/index.ts` has exactly one `contextBridge.exposeInMainWorld`
// call and its key is `rigrun`. `window.electron` has NEVER existed in this
// repository. Two shipped call sites read it anyway:
//
//   stores/artifactStore.ts        `exportProject`, reading
//                                  globalThis.electron.file.saveProject
//   content-panel-artifact.tsx     the "Save project" button, gated on the
//                                  same expression
//
// The second is the instructive one. Its comment read: "in the browser build
// the bridge is absent and the button must not appear at all rather than
// appear and do nothing." The reasoning is right. Applied to a key that is
// absent in EVERY build, it meant the button never appeared anywhere, desktop
// included, and `file:saveProject` — a complete, path-validated main-process
// handler — was unreachable for the entire life of the feature. Nothing
// reported it because there was nothing to report: no error, no dead control,
// no button.
//
// WHY UNIT TESTS COULD NOT CATCH IT
// ---------------------------------
// `artifactStore.test.ts` installed its fake bridge at `globalThis.electron`,
// the same key the store read. Caller and test agreed with each other and both
// disagreed with the preload, so six assertions passed against a feature that
// could not run. P0-160 hit the identical trap from the other side: the first
// draft of `saveBlob` read `globalThis.electron`, its unit tests passed, and
// only driving the packaged renderer over CDP found it.
//
// A test that installs its own global can never answer "is this the key the
// product publishes?". That question has exactly one source of truth — the
// preload file — so this gate reads the preload and compares the SOURCE of
// every renderer file against it. It needs no browser, no Electron and no
// packaged build, and it fails on the next occurrence rather than on the next
// manual CDP session.
//
// WHAT IT ENFORCES
// ----------------
//   1. No renderer source may read a bridge from any global key other than
//      `rigrun` — the generalisation of the single `electron`-shaped case
//      P0-160 added to p0-160-export-writes-a-file.test.tsx.
//   2. Every `rigrun.<namespace>` a renderer names must be a namespace the
//      preload actually exposes.
//   3. Every `rigrun.<namespace>.<member>` a renderer names must be a member
//      the preload actually exposes — so a typo'd or renamed METHOD fails here
//      too, not silently at runtime as `undefined`.
//
// Rule 3 is deliberately stricter than the bug that prompted it. The defect
// class is "the code exists and nothing reaches it", and a method name that
// does not exist produces exactly that, one level down from a key that does
// not exist.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT as ROOT,
  rendererSourceRoots,
  uncoveredWorkspacePackages,
} from '../../../../../tools/source-roots.mjs';

const PRELOAD = path.join(ROOT, 'electron/preload/index.ts');

/**
 * Renderer source trees — DERIVED, not typed. FINISH.md P0-203.
 *
 * This was `['apps/desktop/src', 'src']`, the same hand-typed array that let
 * P0-167's gate miss `packages/markdown-renderer` entirely. The omission
 * matters here too and now more than before: that package reads
 * `rigrun.file.saveFile` through `@rigrun/shared/save-blob` as of P0-203, so a
 * renamed bridge member would break a shipping download button that this gate
 * could not see. tools/source-roots.mjs derives the list from package.json's
 * `workspaces`; `uncoveredWorkspacePackages` below asserts it covers them all.
 */
const RENDERER_DIRS: string[] = rendererSourceRoots();

/** The one key the preload publishes. Derived below, asserted, then used. */
const EXPECTED_KEY = 'rigrun';

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'locales') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/');

/** Every renderer .ts/.tsx, with tests excluded — a test may install decoys. */
function rendererSources(): { file: string; text: string }[] {
  const files: string[] = [];
  for (const dir of RENDERER_DIRS) files.push(...walk(path.join(ROOT, dir)));
  return files
    .filter((f) => !/[\\/]__tests__[\\/]/.test(f) && !/\.(test|spec|stories)\.tsx?$/.test(f))
    .map((f) => ({ file: rel(f), text: fs.readFileSync(f, 'utf8') }));
}

/**
 * Strip comments so prose about the bug is not mistaken for the bug.
 *
 * Several files in this tree document `window.electron` at length precisely
 * BECAUSE it never existed (save-blob.ts, artifactStore.ts, and the header
 * above). A gate that failed on its own explanation would be deleted within a
 * week, and the explanation is the more valuable half.
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}

/**
 * Blank out string and template literals.
 *
 * Without this, `placeholder="https://rigrun.example.com:4443"` reads as a
 * reference to a bridge namespace called `example`. A hostname is not a bridge.
 */
function stripStrings(src: string): string {
  return src
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\$]|\\.|\$(?!\{))*`/g, '``');
}

/** Comments and strings removed: what the file actually executes. */
function code(src: string): string {
  return stripStrings(stripComments(src));
}

/**
 * Every `<global>.<key>` read in a file, cast expressions included.
 *
 * A plain regex cannot do this. The shape that caused P0-168 was
 *
 *     (globalThis as { electron?: { file?: { saveProject?: (…) => … } } })
 *       .electron?.file?.saveProject
 *
 * where the type annotation between the global and the key is multi-line and
 * contains its own parentheses. A loose "global, then within N characters, a
 * property" pattern skips straight over `.rigrun` in
 * `window.rigrun?.setup?.isFirstRun` and reports `setup` as a top-level key,
 * which is how the first draft of this gate produced a page of false
 * positives. So: if the global is immediately followed by ` as `, it is a
 * cast — find the matching close paren and read the key after it. Otherwise
 * read the key directly.
 */
function globalKeyReads(src: string): string[] {
  const keys: string[] = [];
  const re = /\b(?:globalThis|window|self)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length;
    if (/^\s+as\s/.test(src.slice(i))) {
      // A cast. The global is inside `(`; skip to its matching `)`.
      let j = m.index - 1;
      while (j >= 0 && /\s/.test(src[j])) j--;
      if (src[j] !== '(') continue;
      let depth = 1;
      let k = m.index;
      while (k < src.length && depth > 0) {
        if (src[k] === '(') depth++;
        else if (src[k] === ')') depth--;
        k++;
      }
      i = k;
    }
    const tail =
      /^\s*(?:\?\.|!\.|\.)\s*([A-Za-z_$][A-Za-z0-9_$]*)|^\s*\??\.?\[\s*['"]([A-Za-z0-9_$]+)['"]\s*\]/.exec(
        src.slice(i),
      );
    if (!tail) continue;
    const key = tail[1] ?? tail[2];
    if (key) keys.push(key);
  }
  return keys;
}

/**
 * The keys passed to `contextBridge.exposeInMainWorld`, read from the preload.
 *
 * Not hardcoded: if someone renames the bridge, this gate must follow the
 * preload rather than pin a stale name and start failing honest code.
 */
function exposedKeys(preloadSrc: string): string[] {
  return [...preloadSrc.matchAll(/exposeInMainWorld\(\s*['"]([A-Za-z0-9_$]+)['"]/g)].map(
    (m) => m[1],
  );
}

/**
 * The top-level namespaces and their members, as the preload literally writes
 * them.
 *
 * A brace-matching scan of the object literal passed to exposeInMainWorld,
 * collecting `name: ...` at depth 1 (namespaces) and depth 2 (members). A
 * regex over the whole file would also match the callback bodies inside each
 * member, which is how a naive version of this reported `window.setTitle` as a
 * namespace.
 */
function exposedShape(preloadSrc: string): Map<string, Set<string>> {
  const start = preloadSrc.indexOf('exposeInMainWorld');
  const open = preloadSrc.indexOf('{', start);
  const shape = new Map<string, Set<string>>();

  let depth = 0;
  let current: string | null = null;
  // Track the identifier most recently seen followed by ':' at each depth.
  const nameAt: (string | null)[] = [];

  for (let i = open; i < preloadSrc.length; i++) {
    const ch = preloadSrc[i];
    if (ch === '{') {
      depth++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 1) current = null;
      if (depth === 0) break;
      continue;
    }
    // A `name:` at depth 1 is a namespace or a scalar; at depth 2 it is a
    // member of the namespace opened at depth 1.
    const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:/.exec(preloadSrc.slice(i));
    if (!m) continue;
    // Only consider a match that starts at a token boundary.
    const prev = preloadSrc[i - 1] ?? '';
    if (/[A-Za-z0-9_$.]/.test(prev)) continue;
    const name = m[1];
    if (depth === 1) {
      nameAt[1] = name;
      if (!shape.has(name)) shape.set(name, new Set());
      current = name;
    } else if (depth === 2 && current) {
      shape.get(current)!.add(name);
    }
    i += m[0].length - 1;
  }
  return shape;
}

const preloadSrc = fs.readFileSync(PRELOAD, 'utf8');

describe('P0-168: the renderer may only name bridges the preload publishes', () => {
  it('every workspace package is inside a scan root, and the scan is not empty', () => {
    // P0-203. The scope assertion the hand-typed array could not make about
    // itself. Non-empty means a package exists that this gate walks past.
    const uncovered = uncoveredWorkspacePackages(RENDERER_DIRS);
    expect(
      uncovered,
      `these workspace packages are outside every scan root: ${uncovered.join(', ')}`,
    ).toEqual([]);
    expect(RENDERER_DIRS).toContain('packages/markdown-renderer/src');
    // And the walk reaches real files, so a wrong root cannot pass vacuously.
    const files = rendererSources().map((s) => s.file);
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain('packages/markdown-renderer/src/components/CodeBlock.tsx');
  });

  it('the preload exposes exactly one key, and it is `rigrun`', () => {
    const keys = exposedKeys(preloadSrc);
    // The whole defect rests on this being singular. If a second bridge is
    // ever added, the rules below must learn its name deliberately.
    expect(keys).toEqual([EXPECTED_KEY]);
  });

  it('no renderer source reads a bridge from any other global key', () => {
    // Web platform globals. Reading these off `window` is not a bridge call;
    // anything else read off the global object in this app is claiming to be
    // one, and must be `rigrun`.
    const WEB_PLATFORM = new Set([
      'location', 'document', 'navigator', 'localStorage', 'sessionStorage',
      'crypto', 'performance', 'history', 'console', 'matchMedia', 'indexedDB',
      'screen', 'visualViewport', 'caches', 'process', 'top', 'parent',
      'opener', 'frames', 'self', 'globalThis', 'window', 'origin', 'name',
      'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'scrollX',
      'scrollY', 'devicePixelRatio', 'isSecureContext', 'closed', 'length',
      'open', 'close', 'alert', 'confirm', 'prompt', 'print', 'focus', 'blur',
      'fetch', 'addEventListener', 'removeEventListener', 'dispatchEvent',
      'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
      'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback',
      'getComputedStyle', 'getSelection', 'scrollTo', 'scrollBy', 'postMessage',
      'btoa', 'atob', 'structuredClone', 'queueMicrotask', 'reportError',
      // Vendor-prefixed constructor: lowercase, so the capital-letter escape
      // below does not cover it. Still the platform, not a bridge.
      'webkitAudioContext',
    ]);

    const offences: string[] = [];
    for (const { file, text } of rendererSources()) {
      for (const key of globalKeyReads(code(text))) {
        if (key === EXPECTED_KEY || WEB_PLATFORM.has(key)) continue;
        // Capitalised = a constructor read off the global (URL, Image, …).
        if (/^[A-Z]/.test(key)) continue;
        offences.push(
          `${file}: reads globalThis.${key} — the preload exposes only "${EXPECTED_KEY}"`,
        );
      }
    }

    // Pre-fix this listed artifactStore.ts and content-panel-artifact.tsx,
    // both reading `.electron.file.saveProject`.
    expect(offences).toEqual([]);
  });

  it('every rigrun.<namespace>.<member> a renderer names exists in the preload', () => {
    const shape = exposedShape(preloadSrc);
    // Sanity: the parse found the real object, not an empty one. Without this
    // a broken parser would make the gate vacuously green — the exact failure
    // mode it exists to prevent.
    expect(shape.has('file')).toBe(true);
    expect(shape.get('file')).toContain('saveFile');
    expect(shape.get('file')).toContain('saveProject');
    expect(shape.get('backend')).toContain('getReadiness');

    // Anchored on the GLOBAL, not on the bare word `rigrun`: the bridge is
    // only ever reached as `window.rigrun…` / `globalThis.rigrun…`, and an
    // unanchored `rigrun.x` also matches the hostname in
    // "https://rigrun.example.com:4443".
    const nsPattern =
      /\b(?:globalThis|window|self)\s*(?:\?\.|!\.|\.)\s*rigrun\s*(?:\?\.|!\.|\.)\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\?\.|!\.|\.)\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;

    const offences: string[] = [];
    for (const { file, text } of rendererSources()) {
      for (const m of code(text).matchAll(nsPattern)) {
        const [, ns, member] = m;
        if (!shape.has(ns)) {
          offences.push(`${file}: rigrun.${ns} — no such namespace in the preload`);
          continue;
        }
        const members = shape.get(ns)!;
        // A namespace with no recorded members is a scalar (e.g. `platform`);
        // a property read off it is a property of the value, not a bridge call.
        if (members.size > 0 && !members.has(member)) {
          offences.push(`${file}: rigrun.${ns}.${member} — the preload exposes no such member`);
        }
      }
    }

    expect(offences).toEqual([]);
  });
});
