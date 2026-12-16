// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-204 — a channel whose comment claimed it fixed the orphan it was.
//
// WHAT WAS MEASURED
// -----------------
// `onMaximizeChange` fired ZERO times across a maximize and an unmaximize in
// the packaged app.
//
// WHY
// ---
// The main process attached its `maximize`/`unmaximize` listeners only INSIDE
// the `window:watchMaximize` handler, and nothing in the repository invoked
// that channel — its only reference was its own registration. The comment
// above it said it "wires up the orphaned preload listener for
// 'window:maximizeChanged'". It could not: the wiring itself needed a call
// nobody made. Two halves of a feature, each pointing at the other, and a
// comment asserting the join.
//
// THE DECISION, AND ITS EVIDENCE
// ------------------------------
// Deleted, not joined. Nothing in the UI needs the maximize state: the renderer
// names eleven bridge namespaces and `window` is not among them, there is no
// titlebar component in either source tree, and electron/main/window.ts creates
// the BrowserWindow with no `frame: false` and no `titleBarStyle` — the OS
// draws the frame and its own maximize button, so the state this channel
// reported is already on screen. Joining it would have meant inventing a UI to
// justify a channel.
//
// WHAT THIS GATE IS
// -----------------
// Not a check that the three names are gone — that is one line and it only ever
// catches this exact orphan coming back. The property is the general one, and
// it is the property the deleted channel violated:
//
//   1. Every `ipcMain.handle(X)` must be invoked from the preload. The renderer
//      reaches IPC through the preload and nowhere else, so a handler the
//      preload never invokes is unreachable code with a security review, a
//      test, and no caller. THIS is the assertion `window:watchMaximize`
//      failed, and it failed it from the day it was written.
//   2. Every channel the preload LISTENS on must be sent by the main process.
//      A subscription to events nobody emits is the same defect facing the
//      other way — and restoring only the preload half of P0-204 fails here.
//   3. Every channel the preload invokes must have a handler. An invoke with no
//      handler rejects at runtime with "No handler registered", which is at
//      least loud; it is in the gate because the first two would otherwise be
//      satisfiable by deleting the wrong half.
//
// `ipcMain.on` is deliberately NOT in rule 1. `rigrun:backend-url-changed` and
// `rigrun:cert-pins-changed` are main-process-internal events, emitted with
// `ipcMain.emit` by preferences.ts and consumed by window.ts and
// cert-pinning.ts. They never cross the renderer boundary, and demanding a
// preload invoke for them would be demanding that internal plumbing be exposed
// to the web content — the opposite of what this file is for.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const MAIN_DIR = path.join(ROOT, 'electron/main');
const PRELOAD_DIR = path.join(ROOT, 'electron/preload');

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strip comments.
 *
 * This file, and window.ts, describe the deleted channel BY NAME at length —
 * that description is the most valuable record of the defect, and a gate that
 * failed on its own explanation would be deleted within a week.
 */
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const mainFiles = walk(MAIN_DIR).map((f) => stripComments(fs.readFileSync(f, 'utf8')));
const preloadFiles = walk(PRELOAD_DIR).map((f) => stripComments(fs.readFileSync(f, 'utf8')));

function collect(sources: string[], re: RegExp): Set<string> {
  const out = new Set<string>();
  for (const text of sources) for (const m of text.matchAll(re)) out.add(m[1]);
  return out;
}

/** `const NAME = 'literal'` in the main process, so `.send(NAME)` resolves. */
function stringConsts(sources: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const re = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*['"]([^'"]+)['"]/g;
  for (const text of sources) for (const m of text.matchAll(re)) out.set(m[1], m[2]);
  return out;
}

/**
 * Channels the main process pushes to a renderer.
 *
 * Resolves an identifier argument through the const table. READINESS_CHANNEL is
 * exactly this shape — `export const READINESS_CHANNEL = 'backend:readiness-changed'`
 * in ipc/readiness.ts — and a literal-only scan would report the preload's
 * perfectly live readiness subscription as an orphan.
 */
function sentChannels(): Set<string> {
  const consts = stringConsts(mainFiles);
  const out = new Set<string>();
  const re = /\.send\(\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))/g;
  for (const text of mainFiles) {
    for (const m of text.matchAll(re)) {
      if (m[1]) out.add(m[1]);
      else {
        const resolved = consts.get(m[2]);
        if (resolved) out.add(resolved);
      }
    }
  }
  return out;
}

const handled = collect(mainFiles, /ipcMain\.handle\(\s*['"]([^'"]+)['"]/g);
const invoked = collect(preloadFiles, /ipcRenderer\.(?:invoke|send)\(\s*['"]([^'"]+)['"]/g);
const listened = collect(preloadFiles, /ipcRenderer\.(?:on|once)\(\s*['"]([^'"]+)['"]/g);
const sent = sentChannels();

describe('P0-204: no IPC channel is wired to nothing', () => {
  it('the scan found a real IPC surface, so the rules below cannot pass vacuously', () => {
    // A broken walk or regex would make every assertion here trivially true,
    // which is the same class of defect as the orphan being fixed.
    expect(handled.size).toBeGreaterThan(40);
    expect(invoked.size).toBeGreaterThan(40);
    expect(listened.size).toBeGreaterThan(5);
    // Anchored on a channel that is live on BOTH halves. This used to name
    // `window:minimize`, which P0-208 deleted along with the rest of the
    // `window` bridge; `theme:get` is handled in ipc/theme.ts and invoked by
    // the preload, so the anchor proves the two scans see the same surface.
    expect(handled.has('theme:get')).toBe(true);
    expect(invoked.has('theme:get')).toBe(true);
  });

  it('every ipcMain.handle channel is invoked from the preload', () => {
    const unreachable = [...handled].filter((c) => !invoked.has(c)).sort();
    expect(
      unreachable,
      'these main-process handlers cannot be reached by any renderer, because the preload — ' +
        'the only route the renderer has — never invokes them: ' +
        `${unreachable.join(', ')}. Pre-P0-204 this listed window:watchMaximize, whose own ` +
        'comment claimed it fixed the orphaned maximize listener.',
    ).toEqual([]);
  });

  it('every channel the preload listens on is actually sent by the main process', () => {
    const neverSent = [...listened].filter((c) => !sent.has(c)).sort();
    expect(
      neverSent,
      'the preload subscribes to these channels and nothing in the main process emits them: ' +
        `${neverSent.join(', ')}. Restoring only the preload half of P0-204 fails here.`,
    ).toEqual([]);
  });

  it('every channel the preload invokes has a handler', () => {
    const unhandled = [...invoked].filter((c) => !handled.has(c)).sort();
    expect(unhandled, `the preload invokes channels with no handler: ${unhandled.join(', ')}`).toEqual([]);
  });

  it('the maximize-change channel is gone from both halves, not just one', () => {
    // The specific orphan, pinned. The rules above are the general property;
    // this says which three names P0-204 removed, so a partial revival that
    // happened to satisfy them still fails.
    const all = [...mainFiles, ...preloadFiles].join('\n');
    expect(all).not.toContain('window:watchMaximize');
    expect(all).not.toContain('window:maximizeChanged');
    expect(all).not.toContain('onMaximizeChange');
  });
});
