// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1897 — three implementations of "which modifier key", two
 * detection mechanisms, two glyphs. Measured while closing it: FIVE
 * implementations, not three.
 *
 * `keyboard-shortcuts-overlay.tsx` and `ConversationSearch.tsx` tested
 * `navigator.userAgent` against `/Mac|iPod|iPhone|iPad/`; `sidebar-header.tsx`,
 * `settings-dialog.tsx` and `template-editor.tsx` tested the DEPRECATED
 * `navigator.platform` against `/Mac|iPhone|iPad/`. Two APIs, two regexes that
 * already disagreed about an iPod, three labels. On the shipping targets all
 * five take the `Ctrl` branch, so no test and no user would ever separate
 * them — which is why the drift was free to grow.
 *
 * THIS FILE HAS TWO ARMS AND THEY MEASURE DIFFERENT THINGS.
 *  1. Behaviour: the one answer is correct on each platform shape, including
 *     the modern non-deprecated API and the no-navigator (SSR) case.
 *  2. Uniqueness: no renderer file asks the question for itself any more. This
 *     one READS SOURCE, and per P3-1942 that proves a name and not a behaviour
 *     — which is the right instrument here only because the defect IS a name
 *     appearing in five places. It cannot see a sixth spelling of the same
 *     test, and says so rather than implying coverage it does not have.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { isAppleKeyboard } from '../modifier-key';

const REAL = globalThis.navigator;

function setNavigator(value: unknown) {
  Object.defineProperty(globalThis, 'navigator', {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  setNavigator(REAL);
  vi.restoreAllMocks();
});

describe('P3-1897 one question about the modifier key', () => {
  it('prefers the non-deprecated userAgentData.platform when it is there', () => {
    setNavigator({ userAgentData: { platform: 'macOS' }, userAgent: 'Mozilla/5.0 (Windows NT)' });
    expect(isAppleKeyboard()).toBe(true);

    setNavigator({ userAgentData: { platform: 'Windows' }, userAgent: 'Mozilla/5.0 (Macintosh)' });
    expect(
      isAppleKeyboard(),
      'the modern API said Windows and the legacy string said Mac; the modern one wins',
    ).toBe(false);
  });

  it('falls back to userAgent, keeping the iPod arm the two regexes disagreed on', () => {
    setNavigator({ userAgent: 'Mozilla/5.0 (iPod touch; CPU iPhone OS 17_0)' });
    expect(
      isAppleKeyboard(),
      'three of the five call sites silently dropped iPod; consolidating must not ' +
        'pick the narrower behaviour without saying so',
    ).toBe(true);

    setNavigator({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    expect(isAppleKeyboard()).toBe(false);
  });

  it('an empty userAgentData.platform does not answer for the userAgent', () => {
    setNavigator({ userAgentData: { platform: '' }, userAgent: 'Mozilla/5.0 (Macintosh)' });
    expect(isAppleKeyboard()).toBe(true);
  });

  it('no navigator at all is Control, not a throw', () => {
    setNavigator(undefined);
    expect(() => isAppleKeyboard()).not.toThrow();
    setNavigator(undefined);
    expect(isAppleKeyboard()).toBe(false);
  });

  it('no renderer file asks the question for itself', () => {
    const ROOTS = [
      path.resolve(__dirname, '..', '..'), // apps/desktop/src
      path.resolve(__dirname, '..', '..', '..', '..', '..', 'src'), // rigrun-desktop/src
    ];
    const HERE = path.resolve(__dirname, '..', 'modifier-key.ts');

    const offenders: string[] = [];
    let scanned = 0;
    const walk = (dir: string) => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name === 'node_modules' || name === '__tests__') continue;
          walk(p);
          continue;
        }
        if (!/\.tsx?$/.test(name)) continue;
        if (path.resolve(p) === HERE) continue;
        scanned++;
        // Comments are stripped first. The gate's own first run flagged
        // sidebar-header.tsx for the sentence EXPLAINING that it no longer asks
        // the question -- an instrument firing on prose about the defect, which
        // is the shape this wave has already filed twice.
        const src = readFileSync(p, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^[ \t]*\/\/.*$/gm, '');
        if (/navigator\.platform|navigator\.userAgent/.test(src)) {
          offenders.push(path.basename(p));
        }
      }
    };
    ROOTS.forEach(walk);

    expect(scanned, 'the sweep read nothing — this arm would pass over an empty set').toBeGreaterThan(
      200,
    );
    expect(
      offenders,
      'these ask the platform question themselves instead of through @/lib/modifier-key',
    ).toEqual([]);
  });
});
