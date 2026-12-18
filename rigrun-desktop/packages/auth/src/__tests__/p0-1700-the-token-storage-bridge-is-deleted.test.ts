// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1700 — A HANDLE TO NOTHING, LAUNDERED REACHABLE BY A BARREL.
//
// `ElectronTokenStorage` documented a preload bridge that was never built:
//
//     contextBridge.exposeInMainWorld('electronAPI', { tokenStorage: { ... } })
//
// `grep tokenStorage electron/preload/` returned 0 and
// `grep 'tokenStorage:store' electron/main/` returned 0, so
// `getElectronTokenStorageAPI()` could only ever answer null, `isAvailable()`
// was permanently false, and every method either threw or returned nothing.
// The class had zero consumers outside `packages/auth/src/index.ts:23`, and
// `SecureTokenStorage` had exactly one implementation — that class.
//
// DELETED, NOT WIRED. The precedent is P0-208, which deleted the window
// bridge on the same reasoning: joining it would have meant inventing a second
// credential store to justify a class. The credential store that exists is
// `electron/main/ipc/auth.ts`, which encrypts through `safeStorage` behind the
// `credentials:*` channels and shares no code with this.
//
// THE PART THAT GENERALISES, and the reason this file asserts a property rather
// than three absent names. `@rigrun/auth` is imported by live components, so
// the barrel is reachable; `scripts/orphan-check.mjs` walks reachability, sees
// the barrel re-export, marks `token-storage-electron.ts` reachable, and
// reports nothing. A BARREL RE-EXPORT LAUNDERS A DEAD MODULE INTO A LIVE ONE.
// That is the vacuous-pass family in a new costume and it applies to every
// `packages/*/src/index.ts` here — so the last case below asserts the general
// rule for THIS barrel: every module it re-exports must be read by something
// other than the barrel.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const PKG = path.resolve(__dirname, '..');
const DESKTOP = path.resolve(PKG, '../../..');
const barrelSrc = fs.readFileSync(path.join(PKG, 'index.ts'), 'utf8');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '.next', 'out', 'out-qa', 'dist', 'dist-electron', 'release'].includes(e.name)) continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

describe('P0-1700: the token-storage bridge is deleted, both halves', () => {
  it('the dead module and its single-implementation interface are gone from disk', () => {
    expect(fs.existsSync(path.join(PKG, 'token-storage-electron.ts'))).toBe(false);
    expect(fs.existsSync(path.join(PKG, 'token-storage.ts'))).toBe(false);
  });

  it('the barrel no longer re-exports them — half a deletion is how this survived', () => {
    // The live half of P0-204's lesson: restoring one side of a deleted pair
    // leaves a module that typechecks and does nothing.
    expect(barrelSrc).not.toMatch(/export\s*\{[^}]*ElectronTokenStorage/);
    expect(barrelSrc).not.toMatch(/from '\.\/token-storage(-electron)?\.js'/);
  });

  it('no source anywhere still names them', () => {
    const offenders: string[] = [];
    for (const file of walk(path.join(DESKTOP, 'packages'))
      .concat(walk(path.join(DESKTOP, 'apps')))
      .concat(walk(path.join(DESKTOP, 'electron')))) {
      if (file === __filename) continue;
      const src = fs.readFileSync(file, 'utf8');
      // Strip comments: this file and the barrel both explain the deletion at
      // length, and a gate that failed on its own explanation gets deleted.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
      if (/\bElectronTokenStorage\b|\bSecureTokenStorage\b/.test(code)) {
        offenders.push(path.relative(DESKTOP, file));
      }
    }
    expect(offenders, `these still reference the deleted bridge: ${offenders.join(', ')}`).toEqual([]);
  });

  it('every module this barrel re-exports is read by something other than the barrel', () => {
    // THE GENERAL RULE. orphan-check.mjs cannot state this: it walks
    // reachability, and the barrel makes everything it names reachable by
    // construction. So reachability is the wrong question — "who READS it" is
    // the right one, and it is asked here, where the barrel is.
    const specifiers = [...barrelSrc.matchAll(/from\s+'\.\/([\w.-]+)\.js'/g)].map((m) => m[1]);
    expect(
      specifiers.length,
      'no relative re-exports were found in packages/auth/src/index.ts. Either the barrel ' +
        'changed shape — teach this scan the new one — or it is empty, which is its own finding.',
    ).toBeGreaterThan(3);

    const consumers = walk(path.join(DESKTOP, 'packages'))
      .concat(walk(path.join(DESKTOP, 'apps')))
      .concat(walk(path.join(DESKTOP, 'electron')))
      .filter((f) => f !== path.join(PKG, 'index.ts') && f !== __filename);
    const bodies = consumers.map((f) => fs.readFileSync(f, 'utf8'));

    const launderedNames: string[] = [];
    for (const spec of new Set(specifiers)) {
      const modulePath = path.join(PKG, `${spec}.ts`);
      if (!fs.existsSync(modulePath)) {
        launderedNames.push(`${spec} — re-exported by the barrel and NOT ON DISK`);
        continue;
      }
      // What the module exports, and whether any of those names is used
      // anywhere but the barrel. A module whose every export is unread is
      // reachable only through the re-export that launders it.
      const exported = [
        ...fs
          .readFileSync(modulePath, 'utf8')
          .matchAll(/export\s+(?:async\s+)?(?:class|function|const|interface|type|enum)\s+(\w+)/g),
      ].map((m) => m[1]);
      if (exported.length === 0) continue;
      const read = exported.some((name) =>
        bodies.some((b) => new RegExp(`\\b${name}\\b`).test(b)),
      );
      if (!read) {
        launderedNames.push(
          `${spec} — exports ${exported.join(', ')}, and no file outside this barrel names any of them`,
        );
      }
    }

    expect(
      launderedNames,
      'these modules are reachable ONLY because packages/auth/src/index.ts re-exports them, ' +
        'which is exactly what hid ElectronTokenStorage from orphan-check.mjs:\n  ' +
        launderedNames.join('\n  ') +
        '\nWire it or delete it — a barrel is not a consumer.',
    ).toEqual([]);
  });
});
