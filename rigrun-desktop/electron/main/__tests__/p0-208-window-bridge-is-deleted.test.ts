// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-208 — six working window controls with no window that needed
// them.
//
// WHAT WAS THERE
// --------------
// `window:minimize`, `window:maximize`, `window:unmaximize`, `window:close`,
// `window:isMaximized` and `window:setTitle`: six ipcMain handlers in
// electron/main/ipc/window.ts, six preload methods, six type declarations, all
// guarded by assertTrustedSender (ELEC-HIGH01) and one of them sanitising its
// input (DH-04). 41E drove all six in the PACKAGED app and cross-checked them
// against the main process: every one of them worked. Not one of them had a
// caller. That is this repository's third state — a subsystem whose only
// evidence of purpose is that it compiles — and it is what this row was opened
// to end, in one direction or the other.
//
// THE DECISION: DELETED, AND THE EVIDENCE FOR IT
// ----------------------------------------------
// The row states the question exactly: "does RigRun ship a frameless window
// with its own title bar, or not?" Five findings, all of them measurable and
// three of them re-measured below, say it does not:
//
//   1. NO RENDERER NAMES THE NAMESPACE. `rigrun.window` appears in no source
//      under apps/desktop/src, packages/ or src/, in any form. The renderer
//      names eleven bridge namespaces — auth, backend, biometric, credentials,
//      file, menu, preferences, setup, storageEncryption, theme, updates — and
//      `window` was never one of them.
//   2. NO TITLE BAR EXISTS. There is no titlebar component in any source tree.
//   3. NOR IS ONE HALF-BUILT. `-webkit-app-region` — the CSS property a custom
//      title bar cannot be built without, because without it the window cannot
//      be dragged — appears nowhere in the repository.
//   4. THE WINDOW IS OS-FRAMED. createMainWindow in electron/main/window.ts
//      passes no `frame`, no `titleBarStyle`, no `titleBarOverlay` and no
//      `trafficLightPosition`. The platform draws the frame and its own
//      minimize/maximize/close buttons.
//   5. THE ONE PLANNING DOCUMENT THAT MENTIONS A TITLE BAR WOULD NOT HAVE USED
//      THESE. The stage-03 desktop-scaffolding plan -- an INTERNAL document,
//      not published in this repository, so it is named rather than linked --
//      proposes
//      `titleBarStyle: 'hiddenInset'` on macOS and, in its own acceptance list,
//      "Windows: standard title bar with native window controls". `hiddenInset`
//      keeps the OS traffic lights and only insets them; what that design needs
//      is a drag region in CSS, not an IPC channel. Its window options were
//      never adopted either.
//
// So the six channels, the preload block and the type declaration went together
// as one change, the way P0-204 took `window:watchMaximize` one wave earlier on
// the same evidence. Deleting the whole namespace also removes what P3-110
// named as its cost: a compromised renderer could close and retitle the window,
// for no benefit to any feature.
//
// WHAT THIS GATE IS
// -----------------
// Two halves, and the second is the one worth having.
//
//   A. THE DELETION IS WHOLE. No `window:` handler, no `window:` invoke, no
//      `window` namespace on the bridge or in its type. A half-deletion is the
//      failure mode P0-204's general rule (every ipcMain.handle is invoked from
//      the preload) also catches, but only in one direction; this pins both.
//
//   B. THE REASON IS STILL TRUE. Findings 2, 3 and 4 are re-measured on every
//      run. The day someone adds `frame: false`, a `titleBarStyle`, a titlebar
//      component or a drag region, this gate FAILS — not because the new code is
//      wrong, but because the argument for deleting the six channels has just
//      stopped holding, and the decision must then be retaken deliberately
//      instead of rediscovered by a user with a window they cannot close. That
//      is the same discipline as wiring-gate's RULE 7: an exemption that stops
//      being true fails the run.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const MAIN_DIR = path.join(ROOT, 'electron/main');
const PRELOAD_DIR = path.join(ROOT, 'electron/preload');
const RENDERER_DIRS = ['apps/desktop/src', 'packages', 'src'];

/** Source extensions that could hold a bridge call, a component or a style. */
const SOURCE = /\.(tsx?|jsx?|css|scss)$/;
const SKIP_DIR = new Set([
  'node_modules', '.next', 'dist', 'dist-electron', 'out', 'storybook-static',
  'coverage', 'playwright-report', 'test-results', '.turbo',
]);

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIR.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (SOURCE.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/**
 * Strip comments.
 *
 * This file, electron/main/ipc/index.ts and both preload files describe the
 * deleted channels BY NAME at length, because that description is the most
 * valuable record of why they went. A gate that failed on its own explanation
 * would be deleted within a week — P0-204's file makes the same allowance for
 * the same reason.
 */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const mainFiles = walk(MAIN_DIR).filter((f) => !f.includes('__tests__'));
const preloadFiles = walk(PRELOAD_DIR);
const rendererFiles = RENDERER_DIRS.flatMap((d) => walk(path.join(ROOT, d)));

const mainCode = mainFiles.map((f) => code(fs.readFileSync(f, 'utf8')));
const preloadCode = preloadFiles.map((f) => code(fs.readFileSync(f, 'utf8')));

/** The literal options object passed to `new BrowserWindow(...)`. */
function browserWindowOptions(src: string): string[] {
  const out: string[] = [];
  const marker = 'new BrowserWindow(';
  let from = 0;
  for (;;) {
    const at = src.indexOf(marker, from);
    if (at === -1) break;
    let depth = 0;
    let i = at + marker.length - 1;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    out.push(src.slice(at, i + 1));
    from = i + 1;
  }
  return out;
}

describe('P0-208: the window bridge is deleted, whole', () => {
  it('the scan sees a real IPC surface and a real renderer, so nothing below passes vacuously', () => {
    // P0-130's lesson, and RULE 0 of the wiring gate: a gate that cannot
    // perceive its own subject prints a confident pass.
    expect(mainFiles.length).toBeGreaterThan(10);
    expect(preloadFiles.length).toBeGreaterThan(1);
    expect(rendererFiles.length).toBeGreaterThan(100);
    // The surface still exists — this gate is about `window`, not about IPC
    // having been removed.
    expect(mainCode.join('\n')).toContain("ipcMain.handle('theme:get'");
    expect(preloadCode.join('\n')).toContain("ipcRenderer.invoke('theme:get')");
  });

  it('no main-process handler serves a window: channel', () => {
    const handled = mainCode
      .flatMap((t) => [...t.matchAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))
      .filter((c) => c.startsWith('window:'))
      .sort();
    expect(
      handled,
      'P0-208 deleted every window: handler. These are back, and nothing in the ' +
        `renderer calls them: ${handled.join(', ')}`,
    ).toEqual([]);
  });

  it('the preload neither invokes nor exposes a window bridge', () => {
    const invoked = preloadCode
      .flatMap((t) =>
        [...t.matchAll(/ipcRenderer\.(?:invoke|send|on|once)\(\s*['"]([^'"]+)['"]/g)].map(
          (m) => m[1],
        ),
      )
      .filter((c) => c.startsWith('window:'))
      .sort();
    expect(invoked, `the preload still reaches for: ${invoked.join(', ')}`).toEqual([]);

    // The namespace itself, on both the runtime object and its type. A
    // declaration left behind is the half that makes a dead surface look like
    // an API, which is how this one survived for as long as it did.
    preloadFiles.forEach((file, i) => {
      expect(
        /^\s{2}window\s*:/m.test(preloadCode[i]),
        `${path.relative(ROOT, file)} still declares a top-level \`window\` bridge namespace`,
      ).toBe(false);
    });
  });

  it('electron/main/ipc/window.ts is gone, not emptied', () => {
    expect(fs.existsSync(path.join(MAIN_DIR, 'ipc/window.ts'))).toBe(false);
    expect(
      code(fs.readFileSync(path.join(MAIN_DIR, 'ipc/index.ts'), 'utf8')),
    ).not.toContain('registerWindowHandlers');
  });
});

describe('P0-208: the reason for deleting them is still true', () => {
  it('createMainWindow still lets the OS draw the frame', () => {
    const src = fs.readFileSync(path.join(MAIN_DIR, 'window.ts'), 'utf8');
    const options = browserWindowOptions(code(src));
    // Anti-vacuity: the extraction found the real call, not an empty string.
    expect(options.length).toBeGreaterThan(0);
    expect(options.join('\n')).toContain('preload');

    const frameless = [/\bframe\s*:/, /titleBarStyle/, /titleBarOverlay/, /trafficLightPosition/]
      .filter((re) => options.some((o) => re.test(o)))
      .map((re) => re.source);

    expect(
      frameless,
      'createMainWindow now asks for a frameless or custom-titlebar window ' +
        `(${frameless.join(', ')}). That is the exact premise P0-208 deleted the six ` +
        'window: channels under. Re-take the decision: a window whose controls the app ' +
        'draws needs minimize/maximize/unmaximize/close/isMaximized back, and this gate ' +
        'updated to say so — do not leave a user a window they cannot close.',
    ).toEqual([]);
  });

  it('no title bar component and no drag region exist anywhere', () => {
    const titlebars = rendererFiles
      .filter((f) => /title[-_]?bar/i.test(path.basename(f)))
      .map((f) => path.relative(ROOT, f));
    expect(
      titlebars,
      `a title bar component appeared: ${titlebars.join(', ')}. P0-208's evidence was ` +
        'that none existed. See the note at the top of this file.',
    ).toEqual([]);

    const draggable = rendererFiles
      .filter((f) => fs.readFileSync(f, 'utf8').includes('-webkit-app-region'))
      .map((f) => path.relative(ROOT, f));
    expect(
      draggable,
      `a window drag region appeared: ${draggable.join(', ')}. A drag region is the one ` +
        'thing a custom title bar cannot be built without, so its arrival means the ' +
        'frameless-window decision is being made — retake P0-208 rather than let the ' +
        'controls go missing.',
    ).toEqual([]);
  });

  it('no renderer source names the window bridge', () => {
    // Anchored on the GLOBAL: the bridge is only ever reached as
    // `window.rigrun…` / `globalThis.rigrun…`, and an unanchored `rigrun.window`
    // would also match prose in a comment or a hostname.
    const re =
      /\b(?:globalThis|window|self)\s*(?:\?\.|!\.|\.)\s*rigrun\s*(?:\?\.|!\.|\.)\s*window\b/;
    const offenders = rendererFiles
      .filter((f) => re.test(code(fs.readFileSync(f, 'utf8'))))
      .map((f) => path.relative(ROOT, f));
    expect(
      offenders,
      `these renderer sources call rigrun.window, which the preload no longer exposes: ${offenders.join(', ')}`,
    ).toEqual([]);
  });
});
