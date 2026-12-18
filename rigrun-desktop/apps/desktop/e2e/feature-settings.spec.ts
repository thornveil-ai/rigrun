// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';
import { routeAuthenticated, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature: Settings -- SettingsDialog E2E Tests
//
// Tests the settings dialog open/close, tab navigation, keyboard interactions
// (Escape to close), and the responsive layout switch at 900px. Backend APIs
// are mocked so the dialog can render without a running backend.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-261 — THIS FILE COULD NOT FAIL, AND IT FAILED FOR TWO REASONS
// ---------------------------------------------------------------------------
//
// Every test here was `const opened = await openSettingsDialog(page); if
// (opened) { ...assertions... }`. When the dialog did not open, the body was
// skipped and the test reported green having asserted nothing.
//
// It never opened. MEASURED, not inferred: with the spec's own mocks in place,
// `page.locator('button[aria-label*="Settings"]').count()` was **0**, and the
// only aria-labelled button on the page was "Open Next.js Dev Tools". The app
// was sitting on the onboarding wizard ("1 Welcome / 2 Configure / 3 Engine /
// 4 Model / 5 Download / 6 Ready"), because this spec — alone among the six in
// its family — never called `bypassOnboarding`. Eleven of twelve tests took
// the `btnCount === 0` early return, in about a second each, and passed.
//
// The second reason is worse, and the conditional is what hid it: **the UI
// contract these tests describe no longer exists.** With onboarding bypassed
// the dialog opens fine, and then:
//
//   asserted here              | what the product actually has
//   ---------------------------|--------------------------------------------
//   4 tabs: General, Memory,   | 13 tabs: General, Backend, Discovery,
//   Tools, Accessibility       | Account, Privacy, Usage, Capabilities,
//                              | Connectors, Models, Routing, Elite,
//                              | Agentic, About
//   tabs are `aria-pressed`    | tabs are `role="tab"` + `aria-selected`,
//                              | inside `[role="tablist"]`
//   Memory tab active by       | `initialTab` defaults to 'general'
//   default                    |
//   `.settings-sidebar`        | `.settings-sidebar-nav`
//   `.settings-content`        | `.settings-content-max-width`
//   "Accessibility settings    | no PlaceholderTab, and no such string
//   coming soon"               | anywhere in the tree (grep: 0 hits)
//
// So this was Wave 13's P4-12 again — a spec written against a UI contract the
// product has moved past — kept invisible by a conditional that meant nobody
// ever saw it fail.
//
// TWO CHANGES MAKE THE CLASS UNWRITABLE HERE
//
// 1. `openSettingsDialog` THROWS rather than returning a boolean. A helper
//    that fails quietly produces a state indistinguishable from one that
//    worked; `seedMessages` in helpers/expose-stores.ts already made this
//    argument and this file is the reason it was right.
// 2. No assertion in this file sits inside an `if`. scripts/spec-conditional-
//    gate.mjs fails the build on a test whose only assertions are guarded by an
//    unasserted conditional, so the shape cannot come back quietly.
// ---------------------------------------------------------------------------

/**
 * The product's fourteen settings sections, in order, from settings-dialog.tsx `tabs`.
 * Updated for commit 6f273016 (Wave 81: PARITY 7.5 + 7.6), which promoted Skills
 * into the Settings tab strip and grouped tabs into App, Models & engine, You, and About.
 */
const SETTINGS_TABS = [
  'General', 'Capabilities', 'Connectors', 'Skills',
  'Backend', 'Discovery', 'Models', 'Routing', 'Elite', 'Agentic',
  'Account', 'Privacy', 'Usage',
  'About',
] as const;

/** ≥900px: the vertical sidebar layout. Playwright's default is 1280x720. */
const WIDE = { width: 1280, height: 800 };
/** <640px: full-screen dialog with horizontal scrollable tabs. */
const NARROW = { width: 560, height: 800 };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function mockAllApis(page: Page) {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routeAuthenticated(page, '**/v1/models', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 'claude-3-opus', name: 'Claude 3 Opus', provider: 'anthropic', capabilities: ['chat', 'tools'], max_tokens: 4096 },
      ]),
    }),
  );

  await routeAuthenticated(page, '**/v1/tools', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { name: 'web_search', description: 'Search the web for information' },
        { name: 'read_file', description: 'Read file contents from disk' },
      ]),
    }),
  );

  await routeAuthenticated(page, '**/v1/memory/profile', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sections: { work_context: '', personal_context: '', top_of_mind: '', communication_style: '' },
        last_updated: '2026-01-01T00:00:00Z',
      }),
    }),
  );

  await routeAuthenticated(page, '**/v1/conversations**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ conversations: [], total: 0, has_more: false }),
    }),
  );

  await routeAuthenticated(page, '**/v1/config**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        classification: 'UNCLASSIFIED',
        features: { vision: true, tools: true, artifacts: true, memory: true },
      }),
    }),
  );

  // The Account section's APIKeyManager fetches this on mount. The shape is the
  // server's: authapi/service.go `handleListApiKeys` always writes a JSON ARRAY,
  // including the empty case.
  //
  // The catch-all's `{}` is what it used to get, and that is how the newly
  // un-blinded tab loop found the robustness hole recorded in this wave's
  // report: `APIKeyManager` does `setKeys(data)` with no shape check, so a
  // non-array 200 reaches `keys.map(...)` and takes the WHOLE app to the error
  // boundary ("Something went wrong / keys.map is not a function"), not just the
  // panel. Mocking the real shape here is correct — the product-side guard is
  // out of this lane and is named in the report rather than fixed here.
  await routeAuthenticated(page, '**/v1/auth/apikeys**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );

  // Catch-all
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (
      url.includes('/v1/models') || url.includes('/v1/tools') ||
      url.includes('/v1/memory') || url.includes('/v1/conversations') ||
      url.includes('/v1/config') || url.includes('/v1/auth/apikeys')
    ) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

/** The dialog itself, so tab locators cannot match a tablist elsewhere in the app. */
function settingsDialog(page: Page) {
  return page.locator('[role="dialog"][aria-label="Settings"]');
}

// ---------------------------------------------------------------------------
// Pay the lazy-chunk compile ONCE, before any test is being timed.
//
// settings-dialog.tsx `lazy()`-loads six sections (Models, Routing,
// Connectors, Discovery, Agentic/Orchestrator, Elite). Under `next dev` each
// one is compiled on FIRST OPEN, and that compile blocks the single dev server
// this suite shares — so the first test to open a tab stalls, and every other
// worker's `page.goto('/')` queues behind it. Measured on a cold `.next-e2e`:
// one or two of these twelve tests timed out at ~20s apiece, a different pair
// each run, while a warm server ran all twelve in 1-2s each. That is P3-19's
// third cause arriving through a code path `tools/qa/warm-e2e.mjs` cannot
// reach: it warms by fetching ROUTES over HTTP, which compiles the page but
// not a client-side `React.lazy` boundary nobody has crossed yet.
//
// This is the same argument warm-e2e.mjs makes, applied one level in. It is
// deliberately NOT a raised timeout: a timeout that absorbs a compile hides the
// compile, and then stops absorbing it on a slower machine.
// ---------------------------------------------------------------------------
test.beforeAll(async ({ browser }, testInfo) => {
  testInfo.setTimeout(180_000);
  const context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    viewport: WIDE,
  });
  const page = await context.newPage();
  try {
    await bypassOnboarding(page);
    await mockAllApis(page);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);
    for (const label of SETTINGS_TABS) {
      await settingsDialog(page)
        .locator('button[role="tab"]:visible', { hasText: new RegExp(`^${label}$`) })
        .click();
      await settingsDialog(page)
        .locator(`[role="tabpanel"]#settings-tabpanel-${label.toLowerCase()}`)
        .waitFor({ state: 'visible', timeout: 60_000 });
    }
  } finally {
    await context.close();
  }
});

/**
 * Open the settings dialog via the sidebar settings button.
 *
 * THROWS rather than reporting failure, and that is the whole point of P0-261:
 * the boolean this used to return was never checked in a way that could fail a
 * test, so eleven tests reported green against an app that was still on the
 * onboarding wizard. The diagnostic names what was on screen instead, because
 * "button not found" and "dialog did not open" are different defects.
 */
async function openSettingsDialog(page: Page): Promise<void> {
  const settingsBtn = page.locator('button[aria-label*="Settings"], button[aria-label*="settings"]').first();
  // WAIT for the button rather than count it once.
  //
  // `waitForAppReady` resolves on `document.querySelectorAll('button').length >
  // 0`, and under `next dev` the dev-tools overlay ("Open Next.js Dev Tools")
  // is a button that mounts before the app does — so on a slow worker the wait
  // returns with nothing of the app on screen. That is a real flake in a shared
  // helper and is reported rather than edited here; waiting on the element this
  // spec actually needs removes the race for this file either way.
  try {
    await settingsBtn.waitFor({ state: 'visible', timeout: 20_000 });
  } catch {
    const labels = await page
      .locator('button[aria-label]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    throw new Error(
      'No settings button on the page. Labelled buttons present: ' +
        JSON.stringify(labels) +
        '. If this is the onboarding wizard, the spec is missing bypassOnboarding().',
    );
  }
  await settingsBtn.click();
  await page.waitForSelector('[role="dialog"][aria-label="Settings"]', { timeout: 5_000 });
}

/**
 * The visible tab buttons.
 *
 * Both tab strips are always in the DOM — the vertical sidebar and the
 * horizontal bar — and CSS hides one of them per breakpoint. Selecting on
 * `role="tab"` alone is a strict-mode violation and, worse, would let a test
 * click a tab the user cannot see.
 */
function visibleTabs(page: Page) {
  return settingsDialog(page).locator('button[role="tab"]:visible');
}

// ---------------------------------------------------------------------------
// Tests: Settings Dialog Open/Close
// ---------------------------------------------------------------------------

test.describe('Feature: Settings -- Dialog Open/Close', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
  });

  test('settings dialog is absent until opened, then carries dialog role and aria-modal', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);

    // Before opening, no dialog exists.
    await expect(settingsDialog(page)).toHaveCount(0);

    await openSettingsDialog(page);

    // The half this test's name always promised and never checked.
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  test('settings dialog close button has correct aria-label', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    const closeBtn = settingsDialog(page).locator('button[aria-label="Close settings"]');
    await expect(closeBtn).toBeVisible();
  });

  test('clicking close button dismisses settings dialog', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    await settingsDialog(page).locator('button[aria-label="Close settings"]').click();

    // Dialog is removed from the DOM (it renders behind AnimatePresence).
    await expect(settingsDialog(page)).toHaveCount(0, { timeout: 3_000 });
  });

  test('Escape key closes the settings dialog', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);
    await expect(settingsDialog(page)).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(settingsDialog(page)).toHaveCount(0, { timeout: 3_000 });
  });
});

// ---------------------------------------------------------------------------
// Tests: Tab Navigation
// ---------------------------------------------------------------------------

test.describe('Feature: Settings -- Tab Navigation', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
  });

  test('the tab strip is the product\'s fourteen settings sections, in order', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    // Was "four tab buttons: General, Memory, Tools, Accessibility" — a set the
    // product has not had for a long time. Asserting the WHOLE list in order
    // means adding or removing a section fails this test, which is the only
    // version of it that is worth running.
    await expect(visibleTabs(page)).toHaveText([...SETTINGS_TABS]);
  });

  test('General is the section selected on open (aria-selected="true")', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    // Was "Memory tab is active by default (aria-pressed=true)". Both halves
    // were wrong: `initialTab` defaults to 'general', and the attribute is
    // `aria-selected` on a `role="tab"`, not `aria-pressed`.
    const selected = settingsDialog(page).locator('button[role="tab"][aria-selected="true"]:visible');
    await expect(selected).toHaveCount(1);
    await expect(selected).toHaveText('General');

    // and the panel the tab controls is the one on screen
    await expect(settingsDialog(page).locator('[role="tabpanel"]')).toHaveAttribute(
      'id',
      'settings-tabpanel-general',
    );
  });

  test('clicking a tab moves aria-selected and swaps the panel', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    const dialog = settingsDialog(page);
    const aboutTab = dialog.locator('button[role="tab"]:visible', { hasText: 'About' });
    await aboutTab.click();

    await expect(aboutTab).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.locator('button[role="tab"][aria-selected="true"]:visible')).toHaveCount(1);
    await expect(dialog.locator('[role="tabpanel"]')).toHaveAttribute('id', 'settings-tabpanel-about');
  });

  test('every tab renders its own panel', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    // Replaces "clicking Accessibility tab shows placeholder content", which
    // asserted a `PlaceholderTab` and the string "Accessibility settings coming
    // soon" — neither of which exists anywhere in the tree. The invariant that
    // test was reaching for does exist and is worth holding: selecting a
    // section shows THAT section, for all thirteen, with content in it.
    const dialog = settingsDialog(page);
    for (const label of SETTINGS_TABS) {
      const tab = dialog.locator('button[role="tab"]:visible', { hasText: new RegExp(`^${label}$`) });
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');

      const panel = dialog.locator('[role="tabpanel"]');
      await expect(panel).toHaveAttribute('id', `settings-tabpanel-${label.toLowerCase()}`);
      // A tab that selects but renders nothing is the failure mode the old
      // placeholder test was, in its way, guarding against.
      await expect(panel).not.toBeEmpty();
      // And a tab that takes the app to the error boundary is the failure mode
      // this loop actually found on its first run. The boundary replaces the
      // whole tree, so the assertions above already go red — but they go red
      // saying "tab not found", which reads like a spec bug. Name it directly.
      await expect(
        page.getByText('Something went wrong', { exact: false }),
        `opening the ${label} settings section crashed the app`,
      ).toHaveCount(0);
    }
  });

  test('the Capabilities section exposes capability toggles', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    // Was "clicking Tools tab shows global toggle switch". There is no Tools
    // tab; Capabilities is where the tool/memory/web-search switches live.
    const dialog = settingsDialog(page);
    await dialog.locator('button[role="tab"]:visible', { hasText: 'Capabilities' }).click();

    const panel = dialog.locator('[role="tabpanel"]');
    await expect(panel.locator('[role="switch"]').first()).toBeVisible({ timeout: 5_000 });
    // Named, so a rename of the capability is a failing test rather than a
    // silently-satisfied `[role="switch"]` count.
    await expect(panel.locator('[role="switch"][aria-label="Toggle web search"]')).toHaveCount(1);
  });
});

// ---------------------------------------------------------------------------
// Tests: Responsive Layout
//
// The old versions of these three asserted `.settings-sidebar` and
// `.settings-content`, which are not classes this component has ever emitted,
// and they never changed the viewport — so a "responsive layout" describe block
// measured exactly one width. The breakpoints are declared in
// settings-dialog.tsx's `settingsResponsiveStyles`: <640 full-screen with
// horizontal tabs, 640-899 centred modal with horizontal tabs, >=900 sidebar.
// ---------------------------------------------------------------------------

test.describe('Feature: Settings -- Responsive Layout', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
  });

  test('settings dialog uses the settings-dialog-container layout box', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    const container = settingsDialog(page).locator('.settings-dialog-container, :scope.settings-dialog-container');
    await expect(container).toBeVisible();
  });

  test('at >=900px the vertical sidebar carries the tabs and the horizontal strip is hidden', async ({ page }) => {
    await page.setViewportSize(WIDE);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    const dialog = settingsDialog(page);
    await expect(dialog.locator('.settings-sidebar-nav')).toBeVisible();
    await expect(dialog.locator('.settings-horizontal-tabs')).toBeHidden();
    // The wide layout moves the title into the sidebar and puts the active
    // section's name in the header instead.
    await expect(dialog.locator('.settings-header-tab-title')).toBeVisible();
    await expect(dialog.locator('.settings-header-title')).toBeHidden();
  });

  test('below 640px the sidebar is gone and the horizontal tab strip takes over', async ({ page }) => {
    await page.setViewportSize(NARROW);
    await page.goto('/');
    await waitForAppReady(page);
    await openSettingsDialog(page);

    const dialog = settingsDialog(page);
    await expect(dialog.locator('.settings-sidebar-nav')).toBeHidden();
    await expect(dialog.locator('.settings-horizontal-tabs')).toBeVisible();
    await expect(dialog.locator('.settings-header-title')).toBeVisible();
    await expect(dialog.locator('.settings-header-tab-title')).toBeHidden();
    // Same thirteen sections, still reachable at phone width.
    await expect(visibleTabs(page)).toHaveText([...SETTINGS_TABS]);
  });
});
