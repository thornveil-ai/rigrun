// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1011 — THE FOURTH EDGE OF THE IPC SQUARE.
//
// `p0-204-no-orphaned-ipc-channels.test.ts` computes both of the sets this
// needs — it builds `sent` (with const resolution) and `listened` — and asserts
// three of the four directions:
//
//     listened \ sent      a subscription nobody emits        asserted
//     handled  \ invoked   a handler nobody can reach         asserted
//     invoked  \ handled   an invoke that rejects at runtime  asserted
//     sent     \ listened  A PUSH NOBODY HEARS                NOT asserted
//
// The missing direction is precisely the one a SECOND FRONT DOOR fails in.
// When a control is built twice, the second copy sends a channel nobody hears,
// and every other rule stays green: nothing is unreachable, nothing rejects,
// nothing subscribes to a void. The click simply does nothing, silently,
// forever.
//
// The measured instance: `tray.ts` and `menu.ts` both offer the caption
// "Check for Updates...". The application-menu copy sent
// `updates:check-from-menu`, which the preload hears; the tray copy sent
// `updates:check-from-tray`, which nothing anywhere listened for. Two controls,
// one label, one working — and eighteen gates called it green.
//
// This file asserts the fourth direction as a general property, and then pins
// the specific pair as a JOIN: the channel the tray's own click handler
// actually emits must be one the preload's public `menu.onCheckForUpdates` API
// subscribes to. The general rule alone is satisfiable by deleting the tray
// item; the join is not.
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

// Same stripper as P0-204, and for the same reason: this file names the dead
// channel at length, and a gate that failed on its own explanation would be
// deleted within a week.
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const read = (dir: string) => walk(dir).map((f) => stripComments(fs.readFileSync(f, 'utf8')));
const mainFiles = read(MAIN_DIR);
const preloadFiles = read(PRELOAD_DIR);

function stringConsts(sources: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const re = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*['"]([^'"]+)['"]/g;
  for (const text of sources) for (const m of text.matchAll(re)) out.set(m[1], m[2]);
  return out;
}

/**
 * Channels main pushes, and the `.send()` arguments this scan COULD NOT
 * RESOLVE — the exit-2 arm. A `.send(someExpression)` that resolves to nothing
 * must not be silently dropped, because dropping it is how a scan reports a
 * clean surface it never looked at.
 */
function sentChannels(): { resolved: Set<string>; unresolved: string[] } {
  const consts = stringConsts(mainFiles);
  const resolved = new Set<string>();
  const unresolved: string[] = [];
  const re = /\.send\(\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))/g;
  for (const text of mainFiles) {
    for (const m of text.matchAll(re)) {
      if (m[1]) resolved.add(m[1]);
      else {
        const hit = consts.get(m[2]);
        if (hit) resolved.add(hit);
        else unresolved.push(m[2]);
      }
    }
  }
  return { resolved, unresolved };
}

const { resolved: sent, unresolved } = sentChannels();
const listened = new Set<string>();
for (const text of preloadFiles) {
  for (const m of text.matchAll(/ipcRenderer\.(?:on|once)\(\s*['"]([^'"]+)['"]/g)) listened.add(m[1]);
}

describe('P0-1011: every channel the main process sends is heard', () => {
  it('the scan found a real surface, so the rule below cannot pass vacuously', () => {
    expect(sent.size).toBeGreaterThan(5);
    expect(listened.size).toBeGreaterThan(5);
    // Anchored on a pair that is live on BOTH halves, so a broken walk or a
    // broken regex fails HERE rather than reporting a clean square.
    expect(sent.has('deeplink:navigate')).toBe(true);
    expect(listened.has('deeplink:navigate')).toBe(true);
  });

  it('no .send() argument was left unresolved — an unresolved push is exit 2, not a pass', () => {
    expect(
      unresolved,
      'these .send() call sites take an identifier this scan could not resolve to a string ' +
        `literal: ${unresolved.join(', ')}. A channel the gate cannot name is a channel the ` +
        'gate is not checking, and reporting a pass over it is the vacuous-pass family.',
    ).toEqual([]);
  });

  it('the set of channels main sends minus those the preload hears is empty', () => {
    const deaf = [...sent].filter((c) => !listened.has(c)).sort();
    expect(
      deaf,
      'the main process pushes these channels and NOTHING in the preload calls ' +
        `ipcRenderer.on() for them: ${deaf.join(', ')}. Every other IPC rule stays green ` +
        'while this fails: the control exists, is labelled, is enabled, and does nothing. ' +
        'Pre-P0-1011 this listed updates:check-from-tray, sent by the tray menu item ' +
        'captioned "Check for Updates..." — the same caption as the application-menu item ' +
        'that works.',
    ).toEqual([]);
  });

  it('the channel the tray Check-for-Updates item sends is one menu.onCheckForUpdates subscribes to', () => {
    // Read off the real call sites rather than from a list of names kept here,
    // which would be a fourth place to forget to update.
    const traySrc = fs.readFileSync(path.join(MAIN_DIR, 'tray.ts'), 'utf8');
    const trayChannel = traySrc.match(
      /label:\s*'Check for Updates\.\.\.',\s*click:\s*\(\)\s*=>\s*\{\s*mainWindow\.webContents\.send\(\s*'([^']+)'/,
    )?.[1];
    expect(
      trayChannel,
      'the tray no longer has a "Check for Updates..." item that sends a literal channel — ' +
        'if it was deleted, delete this assertion with it; if it was restructured, teach this ' +
        'scan the new shape rather than leaving it matching nothing.',
    ).toBeTruthy();

    const preloadSrc = fs.readFileSync(path.join(PRELOAD_DIR, 'index.ts'), 'utf8');
    const at = preloadSrc.indexOf('onCheckForUpdates:');
    expect(at, 'the preload no longer exposes menu.onCheckForUpdates').toBeGreaterThan(-1);
    const heard = [
      ...preloadSrc.slice(at, at + 800).matchAll(/ipcRenderer\.on\(\s*'([^']+)'/g),
    ].map((m) => m[1]);

    expect(
      heard,
      `the tray sends '${trayChannel}' and menu.onCheckForUpdates subscribes to ` +
        `${JSON.stringify(heard)}. The renderer reaches update checking through that one API ` +
        '(update-notification.tsx:78), so a channel it does not carry is a dead control.',
    ).toContain(trayChannel);
  });
});
