// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Two accessibility defects the reachability crawl tripped over, held closed by
// a keyboard, because a keyboard is the only thing that can prove either one.
//
// P3-9. The Connectors overlays were `fixed inset-0 z-[10000]` and nothing
// else: no role, no Escape, no focus trap. Asserting that the attributes are
// present would prove nothing — an attribute is not an escape route. So this
// drives the keyboard: Tab thirty times and check focus never leaves the
// overlay, then press Escape and check the overlay closed AND Settings did not.
// The second half matters as much as the first. The only reason the crawl ever
// got out was that Escape reached the Settings dialog's own window listener and
// collapsed the whole stack; a fix that still does that has moved the accident,
// not removed it.
//
// P3-10. Both confirm buttons in the Account tab rewrote their own aria-label
// on arm, so "Sign out of all sessions" became "Confirm sign out of all
// sessions" and anything driving by accessible name saw two controls. The
// crawler's de-duplication hashed the two names to different keys and pressed
// the button twice, 250ms apart, well inside the four-second window — which is
// how a read-only crawl signed itself out of the app. The check is therefore
// the accessible name across the arm transition, not the attribute.
import { test, expect, type Page } from '@playwright/test';
import { clearOnboarding } from './helpers/crawl';

async function openSettingsTab(page: Page, tab: RegExp): Promise<void> {
  await page.goto('/');
  await clearOnboarding(page);
  await page.getByRole('button', { name: /^settings$/i }).first().click();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('tab', { name: tab }).first().click();
}

test.describe('P3-9: the Connectors overlays are real dialogs', () => {
  for (const overlay of [
    { trigger: /browse connectors/i, name: 'Browse Connectors' },
    { trigger: /add custom connector|custom connector/i, name: 'Add Custom Connector' },
  ]) {
    test(`${overlay.trigger.source} — role, focus trap, and Escape`, async ({ page }) => {
      test.setTimeout(90_000);
      await openSettingsTab(page, /^connectors$/i);

      const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
      await page.getByRole('button', { name: overlay.trigger }).first().click();

      // Located by accessible name, not by text: the Settings dialog contains
      // the trigger button's text too, so a text filter matches it and the
      // "overlay closed" assertion silently checks the wrong element.
      const overlayDialog = page.getByRole('dialog', { name: overlay.name });
      await expect(overlayDialog).toBeVisible();
      await expect(overlayDialog).toHaveAttribute('aria-modal', 'true');

      // Focus trap: thirty Tabs is more than either overlay has focusable
      // controls, so an untrapped overlay leaks into Settings behind it well
      // before the loop ends.
      for (let i = 0; i < 30; i += 1) {
        await page.keyboard.press('Tab');
        const inside = await overlayDialog.evaluate(
          (dialog) => dialog.contains(document.activeElement) || document.activeElement === dialog,
        );
        expect(inside, `focus left the overlay after ${i + 1} Tab press(es)`).toBe(true);
      }

      // Escape closes THIS dialog and leaves the one underneath alone.
      await page.keyboard.press('Escape');
      await expect(overlayDialog).toBeHidden();
      await expect(settingsDialog, 'Escape collapsed the whole stack again').toBeVisible();
    });
  }
});

test.describe('P3-10: a two-step confirm keeps one accessible name', () => {
  for (const button of [
    { name: 'Sign out of all sessions', hint: 'sign-out-all-confirm-hint' },
    { name: 'Delete all conversations', hint: 'delete-all-confirm-hint' },
  ]) {
    test(`"${button.name}" does not rename itself on arm`, async ({ page }) => {
      test.setTimeout(90_000);
      await openSettingsTab(page, /^account$/i);

      const control = page.getByRole('button', { name: button.name, exact: true });
      await expect(control).toBeVisible();

      const hint = page.locator(`#${button.hint}`);
      await expect(hint).toHaveAttribute('role', 'status');
      await expect(control).toHaveAttribute('aria-describedby', button.hint);
      await expect(hint).toHaveText('');

      // Arm it. One press only: the second press is the destructive one, and
      // the state auto-clears after four seconds.
      await control.click();

      // The name is the identity of the control and must survive the state
      // change. If this regresses, a crawler sees two controls again.
      await expect(
        page.getByRole('button', { name: button.name, exact: true }),
        'the armed button answers to a different accessible name',
      ).toBeVisible();
      await expect(control).toHaveAttribute('aria-label', button.name);

      // The state is announced instead, through the live region.
      await expect(hint).toHaveText(/press again to confirm/i);

      // And nothing destructive happened on one press: Settings is still open,
      // which is exactly what the crawl lost when this button renamed itself.
      await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    });
  }
});
