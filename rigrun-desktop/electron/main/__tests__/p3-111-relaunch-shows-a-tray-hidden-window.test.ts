// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-111 (2) and (5) -- two shell controls that did nothing visible.
 *
 * (2) RELAUNCH. This app hides to the tray. The `second-instance` handler
 * called `restore()` (un-minimise) and `focus()` (raise) and NEITHER un-hides,
 * so double-clicking the shortcut while the app was tray-hidden focused an
 * invisible window: the second instance exited, nothing appeared on screen,
 * and the user's only remaining affordance was the tray icon they had just
 * failed to notice. `deeplink.ts:108` calls `show()` three lines away, which
 * is how it was found -- the knowledge was in the same directory.
 *
 * (5) RELEASE NOTES. Help > Release Notes opened
 * `https://github.com/thornveil/rigrun/releases`. The organisation is
 * `thornveil-ai` (`git remote -v`, and every link in README.md), so the menu
 * item opened a GitHub 404.
 *
 * WHY SOURCE ASSERTIONS. Both defects are a missing or wrong call inside an
 * Electron main-process callback that this suite cannot drive without an
 * Electron runtime -- `backend-not-started-startup` needs a `.electron.cjs`
 * harness for exactly that reason. The rule in each case is a one-expression
 * rule, so it is pinned where it lives. Each case below has a mutation guard:
 * deleting the call, and widening the check so any URL passes.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const MAIN = join(process.cwd(), 'electron', 'main');
const index = readFileSync(join(MAIN, 'index.ts'), 'utf8');
const menu = readFileSync(join(MAIN, 'menu.ts'), 'utf8');

describe('P3-111 (2) relaunching a tray-hidden app shows the window', () => {
  const handler = index.match(/app\.on\('second-instance'[\s\S]*?\n  \}\);/);

  it('has a second-instance handler to check at all', () => {
    expect(handler, 'the second-instance handler moved -- re-pin it').not.toBeNull();
  });

  it('un-hides as well as un-minimising and focusing', () => {
    const body = handler![0];
    expect(body).toContain('isMinimized()');
    expect(body).toContain('focus()');
    // The defect: restore + focus, and nothing that makes a hidden window
    // visible. `show()` is the only call that does.
    expect(body).toMatch(/\.show\(\)/);
  });

  it('guards the show on visibility rather than calling it unconditionally', () => {
    // Not cosmetic: an unconditional show() on a window the user deliberately
    // left minimised would fight `restore()` and is a different defect.
    expect(handler![0]).toMatch(/isVisible\(\)/);
  });
});

describe('P3-111 (5) Help > Release Notes points at a repository that exists', () => {
  it('opens the thornveil-ai organisation, not thornveil', () => {
    expect(menu).toContain('https://github.com/thornveil-ai/rigrun/releases');
    expect(menu).not.toContain("'https://github.com/thornveil/rigrun/releases'");
  });

  it('names a releases URL at all, so the check is not vacuous', () => {
    // The mutation guard: deleting the menu item entirely would pass a bare
    // "does not contain the wrong URL" assertion.
    expect(menu).toMatch(/shell\.openExternal\('https:\/\/github\.com\/[\w-]+\/rigrun\/releases'\)/);
  });
});
