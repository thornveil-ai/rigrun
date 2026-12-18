// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1896 — the theme was applied after first paint, and the warning
 * that would have said so was suppressed.
 *
 * THE ROW'S POPULATION WAS BACKWARDS, and correcting it makes the defect
 * bigger. It says *"the default is 'dark', so the flash is narrower than a
 * generic FOUC — it is light-theme users, every launch."* Measured against
 * `globals.css`, which declares the light palette on bare `:root` and the dark
 * one under `[data-theme="dark"]`, an unattributed document paints LIGHT. So a
 * stored-light user sees no flash at all, and the people who flash are the ones
 * on the DEFAULT — which is dark, and is most of every first run.
 *
 * FOUR PROPERTIES:
 *   1. the stylesheet really is light-on-bare-`:root` with no
 *      `prefers-color-scheme` fallback — the premise the whole row rests on;
 *   2. the boot script resolves exactly as `use-theme.ts` does, including the
 *      default and the blocked-storage case;
 *   3. it is rendered BEFORE `<body>`, which is what makes it pre-paint rather
 *      than merely early;
 *   4. its CSP hash is stable, which is the reconciliation with [[P0-281]] the
 *      row asks for by name.
 *
 * WHAT THIS CANNOT SEE: an actual painted frame. jsdom lays nothing out. It
 * proves the document is attributed by a synchronous script the parser reaches
 * before `<body>`; it does not photograph the result.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  THEME_BOOT_SCRIPT,
  THEME_STORAGE_KEY,
  DEFAULT_RESOLVED_THEME,
} from '../theme-boot';

function repoFile(...parts: string[]): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, ...parts);
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error(`could not locate ${parts.join('/')} from the test file`);
}

// ---------------------------------------------------------------------------
// 1. the premise
// ---------------------------------------------------------------------------

describe('P3-1896 — the premise, measured rather than quoted', () => {
  it('paints LIGHT when the document carries no data-theme', () => {
    const css = fs.readFileSync(repoFile('src', 'app', 'globals.css'), 'utf8');

    // The light tokens sit on a bare `:root`; the dark ones need the attribute.
    const lightAt = css.indexOf('--c-bg-primary: #EDF1F3');
    const darkAt = css.indexOf('--c-bg-primary: #141A1D');
    expect(lightAt, 'the light background token moved; this test is measuring nothing').toBeGreaterThan(-1);
    expect(darkAt, 'the dark background token moved').toBeGreaterThan(-1);

    const selectorBefore = (at: number) => css.lastIndexOf('{', at);
    const lightSelector = css.slice(css.lastIndexOf('\n', selectorBefore(lightAt) - 40), lightAt);
    const darkSelector = css.slice(css.lastIndexOf('\n', selectorBefore(darkAt) - 40), darkAt);
    expect(lightSelector).toContain(':root');
    expect(darkSelector).toContain('[data-theme="dark"]');

    expect(
      css.includes('prefers-color-scheme'),
      'the stylesheet now has a prefers-color-scheme fallback, so the unattributed case is no ' +
        'longer unconditionally light and this row needs re-measuring rather than re-asserting.',
    ).toBe(false);
  });

  it('uses the same storage key the hook does', () => {
    const hook = fs.readFileSync(repoFile('src', 'hooks', 'use-theme.ts'), 'utf8');
    expect(
      hook.includes(`'${THEME_STORAGE_KEY}'`),
      'the boot script and the hook read different keys, so the pre-paint answer and the ' +
        'post-hydration answer are two opinions about one setting',
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. the script resolves like the hook
// ---------------------------------------------------------------------------

describe('P3-1896 — the boot script resolves the theme', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.classList.remove('light', 'dark');
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function run(): void {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
    new Function(THEME_BOOT_SCRIPT)();
  }

  function matchMediaReturning(dark: boolean) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: dark,
      media: q,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
  }

  it.each(['light', 'dark'])('honours a stored %s', (stored) => {
    localStorage.setItem(THEME_STORAGE_KEY, stored);
    run();
    expect(document.documentElement.getAttribute('data-theme')).toBe(stored);
    expect(document.documentElement.classList.contains(stored)).toBe(true);
  });

  it('applies the default when nothing is stored', () => {
    run();
    expect(
      document.documentElement.getAttribute('data-theme'),
      'a fresh install paints the wrong ground on every launch, which is the majority case ' +
        'rather than the narrow one the row described',
    ).toBe(DEFAULT_RESOLVED_THEME);
  });

  it.each([
    [true, 'dark'],
    [false, 'light'],
  ])('resolves "system" from the media query (dark=%s)', (dark, expected) => {
    localStorage.setItem(THEME_STORAGE_KEY, 'system');
    matchMediaReturning(dark as boolean);
    run();
    expect(document.documentElement.getAttribute('data-theme')).toBe(expected);
  });

  it('falls back to the default on an unrecognised value', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'solarized');
    run();
    expect(document.documentElement.getAttribute('data-theme')).toBe(DEFAULT_RESOLVED_THEME);
  });

  it('still attributes the document when storage throws', () => {
    // A blocked-storage context throws on `getItem` outright. An exception here
    // would leave the document unattributed — i.e. LIGHT — which is the exact
    // state this script exists to prevent, so the catch is load-bearing rather
    // than defensive.
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new Error('storage is blocked');
      },
    });
    expect(() => run()).not.toThrow();
    expect(document.documentElement.getAttribute('data-theme')).toBe(DEFAULT_RESOLVED_THEME);
  });

  it('leaves no stale class behind when the theme changes', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    run();
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    run();
    expect(document.documentElement.classList.contains('light')).toBe(false);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. it runs before <body>
// ---------------------------------------------------------------------------

describe('P3-1896 — the script is pre-paint, not merely early', () => {
  it('is rendered before <body> in the root layout', () => {
    const layout = fs.readFileSync(repoFile('src', 'app', 'layout.tsx'), 'utf8');
    const scriptAt = layout.indexOf('THEME_BOOT_SCRIPT }} />');
    // The OPENING TAG, not the string `<body` -- which also appears in this
    // change's own explanatory comment two lines above it in layout.tsx.
    // That is the standing trap WAVES.md records: a check that greps for
    // the thing being discussed finds the discussion.
    const bodyAt = layout.search(/<body\s+className=/);
    expect(scriptAt, 'the root layout does not render the boot script at all').toBeGreaterThan(-1);
    expect(
      scriptAt < bodyAt,
      'the boot script is inside or after <body>. <body> carries the background colour, so a ' +
        'script below it leaves one paintable frame on the wrong ground — which is the defect, ' +
        'just shorter.',
    ).toBe(true);
    // A deferred or module script would not block the parser and the whole
    // point would be lost.
    const tag = layout.slice(scriptAt - 200, scriptAt + 40);
    expect(tag).not.toContain('defer');
    expect(tag).not.toContain('async');
  });
});

// ---------------------------------------------------------------------------
// 4. the CSP reconciliation
// ---------------------------------------------------------------------------

describe('P3-1896 — reconciled with P0-281 rather than leaning on unsafe-inline', () => {
  it('has a build-independent sha256, which is what makes it hash-eligible', () => {
    // `window.ts` records why 'unsafe-inline' cannot go today: Next's inline
    // flight payloads embed the per-build id, so their hashes move every build.
    // This script is a fixed string, so it does not. The value is asserted so
    // the hash migration has something to copy and so an edit that invalidates
    // it is visible here rather than as a blank page later.
    const digest = crypto.createHash('sha256').update(THEME_BOOT_SCRIPT, 'utf8').digest('base64');
    expect(digest).toBe('/6Fgd3AHv2qB9EH4AM9jNlXcO1aRo/ruRLoLa+9/mNU=');
  });

  it('contains nothing a hash could not cover', () => {
    // A script that read a build id, a nonce or a template value would be back
    // in the same position as the payloads. This one must stay static.
    expect(THEME_BOOT_SCRIPT).not.toMatch(/\$\{/);
    expect(THEME_BOOT_SCRIPT.length).toBeLessThan(600);
  });
});
