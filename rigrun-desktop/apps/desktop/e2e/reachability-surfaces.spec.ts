// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The wired-surface checks, on their OWN dev server. That is the entire reason
// this file is separate from reachability.spec.ts.
//
// FINISH.md P1-22 and P1-38 are the same defect seen from two angles: these
// tests passed alone in seconds and failed three runs in eight when they ran
// behind the crawl, with `ChunkLoadError: Loading chunk app/layout failed
// (timeout)` and, in another run, a 60s `waitForURL` that never fired because
// router.push('/') was still waiting on webpack. Both are the same thing —
// `next dev` compiling under a crawl that has just opened every route, every
// Settings tab and four lazy chunks in the preceding two to fifteen minutes.
//
// Two fixes were tried before this one and are recorded so they are not tried
// again. Raising the timeout moved the failure to the 4-minute per-test cap and
// destroyed the diagnostic message on the way; it was reverted. Reading it as a
// product bug was wrong — the page snapshot at the moment of failure shows a
// chunk timeout, not a broken control.
//
// The fix is to stop sharing the subject. The crawl is a load test whether or
// not anyone meant it to be, so these tests get a second `next dev` on its own
// port and its own distDir (therefore its own dev lock), warmed before the run
// starts and left idle while the crawl hammers the first one. Splitting the
// FILE rather than grep-ing by test title is deliberate: Playwright assigns
// tests to projects, a project selects whole files, and a title-based split
// silently drops a test out of every project the day someone renames it.
//
// Everything below moved verbatim out of reachability.spec.ts.
import { test, expect, type Page } from '@playwright/test';
import { clearOnboarding } from './helpers/crawl';

// A module that LOADS is not the same as a component that RENDERS.
//
// The crawl in reachability.spec.ts reads webpack's registry, and a statically imported module
// lands there whether or not its JSX is ever returned. That is the right
// measure for "is this file part of the app at all" and the wrong one for "can
// a person get to it", which is what the ledger actually asks. So the surfaces
// this session wired are checked the harder way: drive to each the way a user
// would, and assert the thing is on screen.
/**
 * Land on the app shell, or say so.
 *
 * `next dev` compiles on demand, and a cold route can sit on "Loading…" well
 * past clearOnboarding's own patience. One run failed here with a 30s wait on a
 * button that did not exist yet, and the ARIA snapshot showed a page containing
 * nothing but a spinner — which reads exactly like the wiring being broken and
 * is not. Wait for the composer explicitly, and if it never comes, fail saying
 * THAT rather than blaming whichever control was asked for next.
 *
 * 90s and not more, deliberately. Raising it to 180s was tried when the first
 * test after the main crawl began flaking here, and it did not help: the run
 * simply hit the 4-minute per-test cap instead, trading this function's clear
 * "the dev server is still compiling" message for an unlabelled timeout. If
 * the shell has not arrived in ninety seconds it is not going to, and the
 * legible failure is worth more than the extra patience.
 */
async function gotoApp(page: Page): Promise<void> {
  await page.goto('/');
  await clearOnboarding(page);
  await expect(
    page.locator('[data-testid="message-textarea"]').first(),
    'the app shell never rendered — dev server still compiling, not a wiring failure',
  ).toBeVisible({ timeout: 90_000 });
}

test.describe('P1-14: the wired surfaces are reachable by a person', () => {
  // NOT serial. These three are independent, and running them in serial mode
  // meant the first failure skipped the rest — the demo check never ran at all
  // and its result read as absent rather than unknown.

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('rigrun_onboarding_completed', 'true');
    });
  });

  test('a template can be created and edited from the template picker', async ({ page }) => {
    test.setTimeout(4 * 60_000);
    await gotoApp(page);

    const expand = page.getByRole('button', { name: /expand sidebar/i }).first();
    if (await expand.isVisible().catch(() => false)) {
      await expand.click({ timeout: 15_000 });
      await page.waitForTimeout(600);
    }

    await page
      .getByRole('button', { name: /start from template/i })
      .first()
      .click({ timeout: 30_000 });
    await expect(page.locator('[data-testid="template-picker"]')).toBeVisible({ timeout: 20_000 });

    // Create. Until this session there was no way to author a template at all:
    // the only writer was the conversation context menu, which saves a fixed
    // placeholder prompt and offered no way to change it.
    await page.locator('[data-testid="template-new-button"]').click({ timeout: 15_000 });
    await expect(page.locator('[data-testid="template-editor"]')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-testid="template-system-prompt-input"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    // Edit, when there is anything to edit. Templates come from the backend, so
    // an empty list is a legitimate state and not a failure of this wiring —
    // but if a card IS there, its Edit button must open the editor pre-filled.
    const firstEdit = page.locator('[data-testid^="template-edit-"]').first();
    if (await firstEdit.isVisible().catch(() => false)) {
      await firstEdit.click({ timeout: 15_000 });
      await expect(page.locator('[data-testid="template-editor"]')).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.locator('[data-testid="template-system-prompt-input"]')).not.toHaveValue('');
    }
  });

  test('extracted memory facts are visible in Settings', async ({ page }) => {
    test.setTimeout(4 * 60_000);
    await gotoApp(page);

    await page
      .getByRole('button', { name: /^settings$/i })
      .first()
      .click({ timeout: 30_000 });

    // Wait for the dialog by NAME. Waiting for any dialog was not enough: the
    // app can already have one open, and the wait then passes against the wrong
    // one.
    await expect(page.getByRole('dialog', { name: /settings/i })).toBeVisible({
      timeout: 30_000,
    });

    const capabilities = page
      .getByRole('tab', { name: /^capabilities$/i })
      .filter({ visible: true })
      .first();
    await expect(capabilities).toBeVisible({ timeout: 30_000 });
    await capabilities.click({ timeout: 15_000 });

    // The panel renders its own header in every state — loading, empty, error
    // and populated — so this holds with or without a backend, which is what
    // makes it a check of the WIRING rather than of the server.
    await expect(page.getByText(/Extracted Facts|Loading memory facts/i).first()).toBeVisible({
      timeout: 20_000,
    });
  });

  test('the demo badge and welcome modal are mounted, gated by DEMO_MODE', async ({ page }) => {
    test.setTimeout(3 * 60_000);
    await gotoApp(page);

    // A normal build must show nothing: the point of repairing demo-mount was
    // to make the published demo work WITHOUT leaking demo chrome into the
    // desktop app.
    await expect(page.getByText('INTERACTIVE DEMO')).toHaveCount(0);
    await expect(page.getByText('LIVE AI DEMO')).toHaveCount(0);

    // The other half of the claim — that the mount is not a stub — is NOT
    // asserted here any more.
    //
    // FINISH.md P4-9. It used to read `window.webpackChunk_N_E` and look for
    // module keys matching /demo-(badge|welcome-modal)/. That global is a
    // webpack implementation detail with no compatibility promise attached:
    // under Turbopack it does not exist, the read returns an empty list, and
    // this test then failed saying "demo-mount is a stub again" — a sentence
    // about the product, produced by a broken instrument. The assertion would
    // not have weakened; its MEANING would have changed, silently, which is
    // the P4-2 shape (a 200 about a file the server did not have).
    //
    // The claim now lives in two places that can carry it honestly:
    //
    //   src/components/__tests__/demo-mount.test.tsx renders the mounts with
    //   DEMO_MODE on and asserts the badge and the welcome modal appear, and
    //   with it off asserts they render nothing. Rendering is a React
    //   guarantee; no bundler can reinterpret it. A stub fails that test.
    //
    //   reachability.spec.ts asserts demo-badge.tsx and demo-welcome-modal.tsx
    //   are in the modules the browser loaded. It reads the same webpack
    //   registry — but there that read IS the declared subject, documented at
    //   the top of the file, guarded by `loaded.size > 120` so a broken probe
    //   reports "the crawl did not really run" instead of a lie about a
    //   component.
    //
    // What is left here is the half a browser is the right instrument for:
    // a normal build must not show demo chrome.
  });
});

test.describe('P1-6 / P1-18: this session\'s wired surfaces', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('rigrun_onboarding_completed', 'true');
    });
  });

  test('the Elite dashboard is reachable from Settings and renders its panels', async ({ page }) => {
    test.setTimeout(4 * 60_000);
    await gotoApp(page);

    await page
      .getByRole('button', { name: /^settings$/i })
      .first()
      .click({ timeout: 30_000 });
    await expect(page.getByRole('dialog', { name: /settings/i })).toBeVisible({ timeout: 30_000 });

    const elite = page.getByRole('tab', { name: /^elite$/i }).filter({ visible: true }).first();
    await expect(elite).toBeVisible({ timeout: 30_000 });
    await elite.click({ timeout: 15_000 });

    // The shell.
    await expect(page.getByText('RigRun Elite').first()).toBeVisible({ timeout: 30_000 });

    // Three panel tabs, and only three. Evaluation was deleted rather than
    // wired, so its absence is asserted: if someone restores the panel without
    // fixing the backend's r.Context() cancellation, this fails.
    await expect(page.getByRole('button', { name: /^Models$/ }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^Training$/ }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^A\/B Testing$/ }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^Evaluation$/ })).toHaveCount(0);

    // Default panel is Models, and it renders its own headers in every state,
    // so this checks the wiring rather than the presence of a GPU.
    await expect(page.getByText(/VRAM Usage/i).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Loaded Models/i).first()).toBeVisible();

    // The other two panels must actually mount when selected — a tab that
    // renders nothing is the failure mode this whole spec exists for.
    await page.getByRole('button', { name: /^Training$/ }).first().click({ timeout: 15_000 });
    await expect(page.getByText(/Training Mode/i).first()).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: /^A\/B Testing$/ }).first().click({ timeout: 15_000 });
    await expect(page.getByText(/Configure A\/B Test/i).first()).toBeVisible({ timeout: 20_000 });
  });

  test('the artifacts gallery is reachable from the sidebar', async ({ page }) => {
    test.setTimeout(4 * 60_000);
    await gotoApp(page);

    const expand = page.getByRole('button', { name: /expand sidebar/i }).first();
    if (await expand.isVisible().catch(() => false)) {
      await expand.click({ timeout: 15_000 });
      await page.waitForTimeout(600);
    }

    // P1-18: /artifacts shipped in Phase 9.2 with no link to it anywhere, so
    // the only way in was to type the URL. Driving the nav is the check —
    // asserting the route renders would have passed the whole time it was
    // unreachable.
    const nav = page.getByRole('button', { name: /^Artifacts$/ }).first();
    await expect(nav).toBeVisible({ timeout: 30_000 });
    await nav.click({ timeout: 15_000 });

    await page.waitForURL(/\/artifacts\/?$/, { timeout: 30_000 });
    await expect(page.getByRole('heading', { name: /^Artifacts$/ })).toBeVisible({
      timeout: 30_000,
    });

    // And back, so the hop is not a one-way trip out of the app.
    //
    // Asserted on the URL, then on the shell with the same 90s budget gotoApp
    // uses. The first version waited 30s for the Artifacts heading to vanish
    // and flaked: "← Chat" is a router.push('/'), the root route compiles on
    // demand in dev, and under the load of a full crawl run that took longer
    // than the wait — the same dev-compile pressure that times out the
    // template test in the same run. What P1-18 claims is that the trip works
    // in both directions, and leaving /artifacts is that claim; how fast
    // webpack rebuilds the shell is not.
    await page.getByRole('button', { name: /back to chat/i }).click({ timeout: 15_000 });
    await page.waitForURL((u) => !/\/artifacts\/?$/.test(u.pathname), { timeout: 60_000 });
    await expect(
      page.locator('[data-testid="message-textarea"]').first(),
      'left /artifacts but the chat shell never rendered',
    ).toBeVisible({ timeout: 90_000 });
  });
});
