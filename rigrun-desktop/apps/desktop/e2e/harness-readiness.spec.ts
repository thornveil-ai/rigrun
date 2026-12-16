// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-287 — the readiness helper, tested on inputs built to fool it.
 *
 * WHY A SPEC FOR A HELPER
 * -----------------------
 * `waitForAppReady` is the first line of nine spec files. When it is wrong,
 * every one of them is racing, and the failure surfaces somewhere else — at a
 * locator, in a different file, on a different worker, on a different run. That
 * is the shape of a flake nobody can attribute, and the only way it stops being
 * one is if the helper itself has a test that fails when the helper is wrong.
 *
 * Both defects it had are pinned here, each as the exact input that exposed it:
 *
 *   1. THE ANCHOR. `document.querySelectorAll('button').length > 0` is
 *      satisfied by furniture the app does not own. The page in the first test
 *      below carries the Next.js dev-tools button and nothing else, and the
 *      test asserts BOTH that the helper now refuses it AND that the old anchor
 *      would have accepted it — an assertion in one direction only would pass
 *      against a helper that had simply stopped working.
 *
 *   2. THE SWALLOWED TIMEOUT. `.catch(() => {})` made the helper RESOLVE when
 *      the app never appeared. A caller then proceeds against a blank page.
 *
 * This file drives no product surface, so it needs no backend mock and no
 * onboarding bypass: `page.setContent` is the whole fixture, which is also why
 * it is cheap enough to sit in the default suite.
 */

import { test, expect } from '@playwright/test';
import { waitForAppReady } from './helpers/expose-stores';

/** Short, because these two tests are about the REFUSAL, not about the budget. */
const FAST = 1_500;

test.describe('Harness: waitForAppReady asks about the app, not about the page', () => {
  test('refuses a page that is only dev-server furniture, and says so', async ({ page }) => {
    // The Next.js dev indicator, verbatim in shape: a button, mounted before
    // the app, that the app does not own.
    await page.setContent('<button aria-label="Open Next.js Dev Tools">N</button>');

    // The old anchor WOULD have been satisfied. Without this the test could
    // pass against a helper that broke rather than one that got stricter.
    const buttons = await page.evaluate(() => document.querySelectorAll('button').length);
    expect(buttons).toBeGreaterThan(0);

    let thrown: Error | null = null;
    await waitForAppReady(page, FAST).catch((err: Error) => {
      thrown = err;
    });
    expect(thrown, 'waitForAppReady resolved on a page with no app on it').not.toBeNull();
    const message = String(thrown);
    // The diagnosis has to name the real cause. A spec author who sees this
    // must not go looking for a bug in the feature under test.
    expect(message).toContain('the app never rendered');
    expect(message).toContain('NOT a failure of the feature under test');
    expect(message).toContain('"buttons":1');
    expect(message).toContain('"main":false');
  });

  test('accepts the app’s own root', async ({ page }) => {
    // `main#main-content` is what src/app/page.tsx renders.
    await page.setContent('<main id="main-content">transcript</main>');
    await expect(waitForAppReady(page, FAST)).resolves.toBeUndefined();
  });

  test('accepts a surface identified only by a testid', async ({ page }) => {
    // Not every route renders `main#main-content`; a product testid is the
    // other half of the anchor, and only product code writes one.
    await page.setContent('<div data-testid="artifact-gallery">gallery</div>');
    await expect(waitForAppReady(page, FAST)).resolves.toBeUndefined();
  });
});
