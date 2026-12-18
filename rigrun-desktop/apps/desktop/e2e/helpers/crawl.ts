// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The crawl primitives, in one place.
//
// Three specs need to drive this app the same way — get past the wizard,
// enumerate what is on screen right now, and refuse to click the things that
// destroy work. Each had grown its own copy, and the copies had already
// drifted: two different wizard timeouts, and only one of them had learned the
// lesson that bailing before React paints produces a confident wrong answer.
//
// A crawler that behaves differently in each spec is not one measurement taken
// three ways, it is three measurements that cannot be compared.
import type { Page } from '@playwright/test';

/** How long to let the app react to a click before measuring. */
export const SETTLE_MS = 400;

// Controls a crawler must never click.
//
// Not convenience: a build is up to ninety minutes of three models on one card,
// and clicking "Stop" throws that away. Same for anything that destroys a
// user's work or spends money.
export const NEVER_CLICK = [
  /^stop$/i,
  /\bdelete\b/i,
  /^discard/i,
  /remove/i,
  /^clear/i,
  /trash/i,
  /archive/i,
  // Unanchored, and that is the whole point. `/^sign ?out$/i` looked like it
  // covered this and covered nothing: the crawler names a control by its
  // aria-label first, and the Account tab's button is labelled "Sign out of
  // all sessions". The guard never matched, the crawler pressed it, and
  // FINISH.md P1-37 followed from there. See the note on /^confirm/ below.
  /\bsign ?out\b/i,
  /\blog ?out\b/i,
  /^reset/i,
  /^send message$/i,
  /^run \d+ task/i,
  /^regenerate$/i,
  /^retry$/i,
  /^skip to content$/i, // jumps the crawler out of the region under test

  // A two-step confirm changes its own accessible name when it arms, and that
  // defeats BOTH of this crawler's safety mechanisms at once.
  //
  // This is the mechanism behind FINISH.md P1-37, and it is worth spelling out
  // because nothing about it is visible from either half. The Account tab's
  // sign-out button is `aria-label="Sign out of all sessions"` until it is
  // pressed, and `aria-label="Confirm sign out of all sessions"` for four
  // seconds afterwards. So: the first press slips past a NEVER_CLICK entry
  // anchored to the unarmed wording, and the armed wording then hashes to a
  // DIFFERENT `key` in the sweep's `tested` set — so the de-duplication that
  // is supposed to click each control once clicks this one twice, 250ms apart,
  // well inside the four-second arming window. The second press is the
  // confirmation. It calls logout() -> resetAllStores(), sidebarStore's reset
  // sets `settingsOpen: false`, and the Settings dialog the crawl was midway
  // through vanishes — taking the eight tabs after Account with it.
  //
  // Guarding the armed wording as a class is the durable fix: a control whose
  // name begins with "Confirm" is by construction the second half of something
  // the crawler either already declined to start, or should not finish.
  //
  // FINISH.md P3-10 has since fixed the app side: settings-account-tab.tsx no
  // longer rewrites its own aria-label on arm, so both of those buttons keep
  // one accessible name and the sweep de-duplicates them correctly. This entry
  // stays anyway. The pattern is easy to reintroduce, the crawler cannot tell
  // an armed confirm from a fresh control, and a guard that costs one unclicked
  // button is cheaper than another run that signs itself out.
  /^confirm\b/i,

  // Revoking a session is not reversible and the session is real — the crawl
  // runs against whatever backend is up, so this signs a live device out.
  /^revoke\b/i,

  // Settings → Elite (FINISH.md P1-6). These do not destroy a document, they
  // reconfigure the machine the app is running on, and they are the first
  // controls of that kind the crawler can reach.
  //
  // Not hypothetical. The first crawl run after the Elite tab was wired
  // pressed "Start Test" with the panel's defaults and left a live A/B test
  // on the backend — real traffic split 80/20 onto a model that does not
  // exist — which was still active when the run finished. "Switch to Train"
  // is worse: it unloads every model from VRAM, so a crawl would stop chat
  // working for whoever was using the app at the time. The panels still get
  // reached and measured; the tabs that reveal them are ordinary clicks.
  /^start test$/i,
  /^promote winner$/i,
  /^switch to (train|chat)$/i,
  /^start training$/i,
  /^build dataset$/i,
  /^evict$/i,
  /^load$/i,
];

/**
 * Controls a crawler must never click, identified by `data-testid` rather
 * than by name.
 *
 * THE LANGUAGE PICKER RENAMES EVERY OTHER CONTROL.
 *
 * Measured in the first run of qa-dead-controls that ever got past the
 * sign-in wall: the crawler pressed the onboarding picker's Arabic option,
 * the app switched language, and every control it had already tested came
 * back with a new accessible name and therefore a new `key`. The `tested`
 * set stopped de-duplicating, half the report came out in Arabic, and one
 * `<summary>` is filed twice -- as "Advanced settings" and as its Arabic
 * translation.
 *
 * Structurally the same defect as the `/^confirm\b/i` entry above: not a
 * control that destroys work, but one that defeats the mechanism the crawler
 * uses to know what it has already measured.
 *
 * BY TEST ID, DELIBERATELY. A regex over the five native language names
 * goes stale the day a sixth ships, and it would also match user content
 * containing those words -- which is precisely the mistake qa-capture made
 * with "Continue" and paid for by clicking into a conversation mid-readback.
 * The picker (features/sidebar/language-selector.tsx) stamps every option
 * `language-option-<code>`, so the rule follows the component.
 */
export const NEVER_CLICK_TESTID = [/^language-option-/];

export type Control = {
  key: string;
  name: string;
  role: string;
  testId: string | null;
  disabled: boolean;
  where: string;
};

/** Everything clickable that is actually on screen right now. */
export async function visibleControls(page: Page): Promise<Control[]> {
  return page.evaluate(() => {
    const selector = [
      'button',
      '[role="button"]',
      '[role="menuitem"]',
      '[role="menuitemcheckbox"]',
      '[role="tab"]',
      '[role="switch"]',
      'a[href]',
      'summary',
    ].join(',');

    const out: Array<Record<string, unknown>> = [];
    const seen = new Set<Element>();
    document.querySelectorAll(selector).forEach((el) => {
      if (seen.has(el)) return;
      seen.add(el);

      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (rect.width === 0 || rect.height === 0) return;
      if (style.visibility === 'hidden' || style.display === 'none') return;

      const name = (
        el.getAttribute('aria-label') ||
        (el as HTMLElement).innerText?.trim() ||
        el.getAttribute('title') ||
        el.getAttribute('name') ||
        '(unnamed)'
      )
        .toString()
        .replace(/\s+/g, ' ')
        .slice(0, 60);

      let where = 'page';
      if (el.closest('[aria-label="Sidebar"]')) where = 'sidebar';
      else if (el.closest('[aria-label="Content preview panel"]')) where = 'panel';
      else if (el.closest('[role="menu"]')) where = 'menu';
      else if (el.closest('[role="dialog"]')) where = 'dialog';
      else if (el.closest('main')) where = 'main';

      const role = el.getAttribute('role') || el.tagName.toLowerCase();
      out.push({
        key: `${where}|${role}|${name}`,
        name,
        role,
        testId: el.getAttribute('data-testid'),
        disabled:
          (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true',
        where,
      });
    });
    return out;
  }) as Promise<Control[]>;
}

/**
 * Get past the first-run wizard.
 *
 * A fresh browser profile lands on a six-step setup wizard behind a
 * government-use acknowledgement, not on the app — which is why the first
 * version of the crawler found two controls and passed. Clicked through rather
 * than seeded, because the wizard is part of the product: if it breaks, a crawl
 * that skipped it would never say so.
 */
export async function clearOnboarding(page: Page): Promise<boolean> {
  const composer = () => page.locator('[data-testid="message-textarea"]').first();

  // Wait for SOMETHING before deciding there is nothing to click.
  //
  // An earlier version bailed on its first pass because the page had not
  // rendered yet — domcontentloaded fires long before this app paints — and a
  // wizard that had simply not appeared yet was read as a wizard that could not
  // be cleared. Being impatient here produces a confident wrong answer.
  await page
    .waitForFunction(() => document.querySelectorAll('button').length > 0, null, { timeout: 20_000 })
    .catch(() => {});

  for (let i = 0; i < 12; i += 1) {
    if (await composer().isVisible().catch(() => false)) return true;

    const forward = page
      .locator('button:not([disabled])')
      .filter({ hasText: /acknowledge|continue|next|get started|begin|skip|finish|done/i })
      .first();

    if (await forward.isVisible().catch(() => false)) {
      await forward.click().catch(() => {});
      await page.waitForTimeout(1100);
      continue;
    }
    // Nothing to click YET. The wizard swaps screens asynchronously, so give it
    // a beat rather than concluding it is stuck.
    await page.waitForTimeout(800);
  }

  await composer().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
  return composer().isVisible().catch(() => false);
}
