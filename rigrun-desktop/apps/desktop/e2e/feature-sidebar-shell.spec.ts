// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-13 — the recoverable half of features/sidebar/__tests__/sidebar.spec.ts.
//
// That file held sixteen Playwright test blocks in a directory no runner
// collects: Vitest's include requires `.test.`, Playwright's testDir is
// `apps/desktop/e2e`. Run for the first time, all sixteen failed in
// `beforeEach` — they called `page.goto('/')` and waited for the sidebar
// without bypassing onboarding, so every one of them sat on the setup wizard
// until it timed out. They were written against a UI contract from before
// onboarding existed and had never been executed once.
//
// WHAT SURVIVED, AND WHY THE REST DID NOT
// ---------------------------------------
// The six tests here — collapse, expand, both entry points, drag-resize and
// double-click-reset — are the sidebar's own shell behaviour, they are covered
// by nothing else in this directory, and they pass. The other ten were dropped:
//
//   arrow-key navigation, pin, delete-with-undo, undo-restores (4)
//     Each opened with `if ((await items.count()) === 0) { test.skip(); }`, so
//     against an empty backend they reported success having asserted nothing —
//     and against a non-empty one, two of them DELETE A REAL CONVERSATION from
//     whatever database the developer had running. A test that is either a
//     no-op or destructive depending on ambient state is not coverage.
//   command palette open / close / filter (3)
//     `Ctrl+K` into the sidebar search is already asserted in
//     chat-interactions.spec.ts.
//   the three remaining conditional bodies
//     Same `if (count > 0)` shape, no assertion on the else branch.
//
// The seeded harness (helpers/seed.ts + helpers/surfaces.ts) is where a real
// conversation-list test belongs: it produces its own data instead of hoping
// for it. That is the standing offer for the ten, not a promise this file
// keeps.
//
// One correction carried over: the original located the chevron by
// `[aria-label="Collapse sidebar (Cmd+B)"]`. The app renders "(Ctrl+B)". The
// selector could never have matched on any platform.

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding } from './helpers/expose-stores';

const SIDEBAR = '[aria-label="Sidebar"]';

/** From stores/sidebarStore.ts — DEFAULT_WIDTH / COLLAPSED_WIDTH. */
const DEFAULT_WIDTH = 280;
const COLLAPSED_WIDTH = 48;

async function sidebarWidth(page: Page): Promise<number> {
  const box = await page.locator(SIDEBAR).boundingBox();
  return box?.width ?? 0;
}

/**
 * The collapse is a CSS width transition, so the box is mid-animation for a
 * few frames after the toggle. The original spec slept 300ms and asserted;
 * this polls the settled value instead, which is both faster and not a race.
 */
async function expectWidth(page: Page, want: number): Promise<void> {
  await expect
    .poll(() => sidebarWidth(page), { timeout: 5_000 })
    .toBe(want);
}

test.beforeEach(async ({ page }) => {
  await bypassOnboarding(page);
  await page.goto('/');
  await page.waitForSelector(SIDEBAR, { timeout: 20_000 });
});

test.describe('Feature: Sidebar shell — collapse, expand, resize', () => {
  test('collapses to the icon rail on Ctrl+B', async ({ page }) => {
    expect(await sidebarWidth(page)).toBeGreaterThan(100);
    await page.keyboard.press('Control+b');
    await expectWidth(page, COLLAPSED_WIDTH);
  });

  test('expands again on a second Ctrl+B', async ({ page }) => {
    await page.keyboard.press('Control+b');
    await expectWidth(page, COLLAPSED_WIDTH);
    await page.keyboard.press('Control+b');
    await expect.poll(() => sidebarWidth(page), { timeout: 5_000 }).toBeGreaterThan(100);
  });

  test('collapses via the chevron button', async ({ page }) => {
    await page.getByRole('button', { name: /collapse sidebar/i }).first().click();
    await expectWidth(page, COLLAPSED_WIDTH);
  });

  test('expands via the chevron button when collapsed', async ({ page }) => {
    await page.keyboard.press('Control+b');
    await expectWidth(page, COLLAPSED_WIDTH);
    await page.getByRole('button', { name: /expand sidebar/i }).first().click();
    await expect.poll(() => sidebarWidth(page), { timeout: 5_000 }).toBeGreaterThan(100);
  });

  test('widens when the resize handle is dragged right', async ({ page }) => {
    const handle = page.getByRole('separator', { name: /resize sidebar/i }).first();
    const box = await handle.boundingBox();
    expect(box, 'resize handle has no box — it is not rendered').not.toBeNull();
    const x = box!.x + box!.width / 2;
    const y = box!.y + box!.height / 2;

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 50, y, { steps: 10 });
    await page.mouse.up();

    await expect
      .poll(() => sidebarWidth(page), { timeout: 5_000 })
      .toBeGreaterThan(DEFAULT_WIDTH);
  });

  test('double-clicking the resize handle resets to the default width', async ({ page }) => {
    const handle = page.getByRole('separator', { name: /resize sidebar/i }).first();
    const box = await handle.boundingBox();
    expect(box, 'resize handle has no box — it is not rendered').not.toBeNull();
    const x = box!.x + box!.width / 2;
    const y = box!.y + box!.height / 2;

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 80, y, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(() => sidebarWidth(page), { timeout: 5_000 })
      .toBeGreaterThan(DEFAULT_WIDTH);

    await handle.dblclick();
    await expectWidth(page, DEFAULT_WIDTH);
  });
});
