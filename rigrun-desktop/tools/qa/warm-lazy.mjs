// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-287 — warm the chunks a FETCH cannot reach.
//
// `warm-dev.mjs` compiles every ROUTE by asking for it over HTTP, and that is
// the right instrument for a route. It is the wrong instrument for a
// `React.lazy` boundary: the chunk behind one is requested by the browser, on
// an interaction, and `next dev` compiles it at that moment. Nothing a `fetch`
// can do crosses it.
//
// The cost is not theoretical and it is not local to the spec that pays it.
// settings-dialog.tsx lazy-loads SIX sections. Under `next dev` the first open
// of each compiles, that compile blocks the ONE dev server all sixteen workers
// share, and every other worker's `page.goto('/')` queues behind it. Measured
// on a cold `.next-e2e`: one or two tests timing out at ~20s apiece, A
// DIFFERENT PAIR EACH RUN, against a warm server that ran all of them in 1-2s.
// A flake whose cause reads as contention is the worst kind, because the fix
// people reach for is a bigger timeout — and a timeout that absorbs a compile
// hides it, then stops absorbing it on a slower machine.
//
// 48H's workaround was a `test.beforeAll` inside feature-settings.spec.ts. It
// works and it is the wrong place: it pays the cost only when THAT file runs,
// only for the boundaries THAT file knows about, and the next lazy surface
// added anywhere in the app gets none of it. This is the general form — it
// drives a browser, which is the only thing that can cross a lazy boundary, and
// it runs once in globalSetup where slowness is only slowness.
//
// NON-FATAL, DELIBERATELY, AND LOUD ABOUT IT.
// A route that will not compile is fatal in warm-dev.mjs because a run against
// a broken server measures nothing. This is different: not warming costs
// SPEED, never correctness, and a warm step that fails the whole suite because
// a button was renamed would be worse than the flake it exists to remove. So
// each step reports pass/fail and the run continues — but the summary always
// prints, because a warm step that silently did nothing is the "gate that
// measures nothing" failure wearing a helpful name.

import { chromium } from '@playwright/test';

/**
 * The localStorage key that skips the onboarding wizard.
 *
 * DUPLICATED from `bypassOnboarding` in apps/desktop/e2e/helpers/expose-stores.ts,
 * because that file is TypeScript and this one is loaded by node as globalSetup.
 * The duplication is PINNED: tools/qa/__tests__/p0-287-warm-lazy-agrees-with-the-
 * harness.test.ts reads the other module's source and fails when the key stops
 * matching, which is the only thing that makes a copied constant safe.
 */
export const ONBOARDING_COMPLETE_KEY = 'rigrun_onboarding_completed';

/**
 * Every settings tab, from settings-dialog.tsx (updated for commit 6f273016,
 * Wave 81: PARITY 7.5 + 7.6, which promoted Skills and reordered tab groups).
 * Six of them are lazy.
 */
const SETTINGS_TABS = [
  'General', 'Capabilities', 'Connectors', 'Skills',
  'Backend', 'Discovery', 'Models', 'Routing', 'Elite', 'Agentic',
  'Account', 'Privacy', 'Usage',
  'About',
];

/** ≥900px, so the vertical tab sidebar is the visible strip. */
const WIDE = { width: 1280, height: 800 };

/**
 * Cross every lazy boundary the suite will cross, once, before any test runs.
 *
 * @param {number} port      the dev server the suite will use
 * @param {number} budgetMs  total wall clock this step may spend
 * @returns {Promise<{crossed: string[], missed: Array<{name: string, why: string}>}>}
 */
export async function warmLazyBoundaries(port, budgetMs = 240_000) {
  const baseURL = `http://localhost:${port}`;
  const crossed = [];
  const missed = [];
  const deadline = Date.now() + budgetMs;

  let browser;
  try {
    browser = await chromium.launch();
  } catch (err) {
    missed.push({ name: 'browser', why: `could not launch chromium: ${err?.message ?? err}` });
    return { crossed, missed };
  }

  const context = await browser.newContext({ baseURL, viewport: WIDE });
  const page = await context.newPage();
  try {
    await page.addInitScript(
      // Serialised and run in the page, so the key has to travel as an argument.
      (key) => localStorage.setItem(key, 'true'),
      ONBOARDING_COMPLETE_KEY,
    );
    await page.goto('/', { timeout: Math.max(1, deadline - Date.now()) });
    await page.waitForFunction(
      () => Boolean(document.querySelector('main#main-content, [data-testid]')),
      null,
      { timeout: 60_000 },
    );

    const settingsBtn = page
      .locator('button[aria-label*="Settings"], button[aria-label*="settings"]')
      .first();
    await settingsBtn.waitFor({ state: 'visible', timeout: 30_000 });
    await settingsBtn.click();
    const dialog = page.locator('[role="dialog"][aria-label="Settings"]');
    await dialog.waitFor({ state: 'visible', timeout: 30_000 });
    crossed.push('settings-dialog');

    for (const label of SETTINGS_TABS) {
      if (Date.now() > deadline) {
        missed.push({ name: label, why: 'warm budget exhausted' });
        continue;
      }
      try {
        await dialog
          .locator('button[role="tab"]:visible', { hasText: new RegExp(`^${label}$`) })
          .click({ timeout: 15_000 });
        await dialog
          .locator(`[role="tabpanel"]#settings-tabpanel-${label.toLowerCase()}`)
          .waitFor({ state: 'visible', timeout: 90_000 });
        crossed.push(label);
      } catch (err) {
        missed.push({ name: label, why: String(err?.message ?? err).split('\n')[0] });
      }
    }
  } catch (err) {
    missed.push({ name: 'settings', why: String(err?.message ?? err).split('\n')[0] });
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  return { crossed, missed };
}

/** Run it and print what happened. Never throws. */
export async function warmLazyAndReport(port, budgetMs) {
  const started = Date.now();
  const { crossed, missed } = await warmLazyBoundaries(port, budgetMs);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `warm-lazy: crossed ${crossed.length} lazy boundary/boundaries in ${secs}s` +
      (crossed.length ? ` — ${crossed.join(', ')}` : ''),
  );
  if (missed.length) {
    // Printed, not thrown. The suite still runs; it just runs colder, and the
    // reason is on screen instead of showing up as a different flaky test.
    console.log(
      `warm-lazy: ${missed.length} NOT warmed — the specs that reach these will pay the ` +
        'compile inside their own timeout:',
    );
    for (const m of missed) console.log(`  ${m.name}: ${m.why}`);
  }
  if (!crossed.length) {
    console.log(
      'warm-lazy: crossed NOTHING. That is not a pass — it means this step measured an ' +
        'empty subject, so treat any timing flake in this run as unexplained.',
    );
  }
  return { crossed, missed };
}
