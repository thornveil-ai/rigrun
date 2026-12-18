// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-182 — the export surface at the e2e tier.
//
// WHAT THE GAP ACTUALLY WAS
// -------------------------
// The row says no e2e spec touches export or share. That is not quite right,
// and the difference is the whole point: `helpers/surfaces.ts` declares four
// driven surfaces here — the export dialog, the export dialog at CUI, its
// passphrase pair, and the share dialog with its password branch — and
// reachability.spec.ts drives every one of them. What they assert is that some
// testids appeared.
//
// So the gap is narrower and sharper than "no coverage": NOBODY HAD EVER LOOKED
// AT WHAT THE DIALOG SAYS. A preview pane that rendered the wrong conversation,
// or dropped the classification marking, or showed a digest of a file the
// product does not actually write, passes a testid census perfectly. P3-146
// records that this exact thing already happened once — `generateExportPreview`
// showed a "[User] ..." digest no export format produced, beside a Download
// button that could not write a file at all, so "the pane resembled neither the
// file nor a failure."
//
// This asserts the pane's CONTENT: the conversation's own message text, its
// title, and its marking. `classificationBanner` throws rather than defaulting,
// so a missing marking here means the marking stopped being written — not that
// the conversation was unmarked.
//
// WHAT IS STILL NOT COVERED, STATED RATHER THAN IMPLIED
// ----------------------------------------------------
// Clicking Download. 37D wrote that test, ran it, and could not make it pass:
// no download event, the P0-103 audit POST never on the wire, and two same-URL
// navigations in the main frame. It offered two readings — export silently dead
// outside Electron, or an artefact of the harness — and declined to pick one.
//
// P0-149 settled it. BOTH SYMPTOMS WERE THE HARNESS, AND NEITHER IS A PRODUCT
// DEFECT.
//
//   The dead click was THIS FILE'S FIXTURE IDS. helpers/seed.ts minted
//   `conv_seed_aaaaaaaaaaaa`, and validateConversationId() takes a UUID or
//   `conv_` + 16 HEX. sanitizeConversationIdForAPI() throws on the line ABOVE
//   the fetch in recordExport(), so the export died inside the client: no
//   request, no file, and an error sentence about a regex. The ids are hex now
//   and p0-149-fixture-ids.test.ts holds them there.
//
//   The two navigations are Next's App Router. conversationStore pushState()s
//   /c/{id}/; Next patches pushState and mirrors its own state back out with a
//   replaceState to the same url a tick later. Playwright reports both as
//   framenavigated. Nothing unmounts — instrumented in Chromium, the dialog
//   survived the click and auto-closed on success.
//
// Export works in a plain browser. Proven live under `next dev` pointed at
// tools/qa/stub-backend.mjs: the stub's own hit log recorded
// `POST /api/v1/conversations/conv_a1b2c3d4e5f60718/export/record` and the
// page fired a download for `p0149-stub-conversation.json`.
//
// SO WHY IS THE DOWNLOAD TEST STILL NOT HERE
//
// Because it does not belong in THIS config, and that is a safety property
// rather than a preference. helpers/seed.ts deliberately passes non-GETs
// through (`A seeded POST would fabricate a success`), and playwright.config.ts
// runs `next dev` with RIGRUN_SERVER_URL unset — which next.config.mjs rewrites
// to http://localhost:8787. A Download click in this suite therefore writes a
// REAL audit-chain record into whatever backend is running on the developer's
// machine. The download test belongs on playwright.backend-isolation.config.ts
// (port 3461, proxied to the stub on 8796), where the POST lands somewhere that
// can be asserted on and nothing durable is written. Left out deliberately, and
// not as a skip: a skipped test is a file name implying coverage, which is the
// same defect one level up.
//
// P0-156 CLOSED THE HAZARD THIS PARAGRAPH DESCRIBES — read the paragraph as
// history, not as the current state of the harness.
//
// The reasoning above was right and the conclusion did not scale: it is a rule
// about the NEXT FILE, kept in a header the person adding that file has not
// read, and this config is the obvious home for a new e2e spec. So the property
// was moved off the spec and onto the server. playwright.config.ts now starts
// tools/qa/write-guard.mjs and points its `next dev` at it with
// RIGRUN_SERVER_URL; the guard forwards GET and HEAD to the real backend
// untouched and answers every other method with 405. A Download click here can
// no longer reach :8787 at all, whoever writes it and whether or not they knew.
//
// Three things hold that: scripts/e2e-write-gate.mjs (every config on disk is
// pinned, enumerated rather than listed), tools/qa/ports.json (nothing else may
// claim the guard's port), and guardsWrites() in tools/qa/warm-dev.mjs, which
// asks the RUNNING dev server whether a guard answers through its own rewrites
// — the `reuseExistingServer` case no static check can see.
//
// The download test still belongs on playwright.backend-isolation.config.ts,
// for the reason that was always the better one: there the POST LANDS somewhere
// whose request log can be asserted on. Here it would now be refused, and a
// test that asserts a refusal it caused itself proves nothing about export.
//
// The export surface DOES have dense component-level coverage —
// export-roundtrip, export-pdf, export-audit-and-attachments,
// p3-145-export-follows-the-branch, share-reachability. Every one of those
// calls the export functions directly. None proves the button is wired to them,
// and neither does this file; it proves the PANE is.

import { test, expect, type Page } from '@playwright/test';
import { clearOnboarding } from './helpers/crawl';
import { seed, CONV_A_TITLE, CONV_B_TITLE } from './helpers/seed';

/** Land on the app shell with the sidebar open, or fail saying which. */
async function shell(page: Page): Promise<void> {
  await page.goto('/');
  await clearOnboarding(page);
  await expect(
    page.locator('[data-testid="message-textarea"]').first(),
    'the app shell never rendered — next dev still compiling, not a product failure',
  ).toBeVisible({ timeout: 90_000 });
  const expand = page.getByRole('button', { name: /expand sidebar/i }).first();
  if (await expand.isVisible().catch(() => false)) {
    await expand.click({ timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(700);
  }
}

test.describe('P3-182: the export preview shows the file that would be written', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('rigrun_onboarding_completed', 'true');
    });
    await seed(page, 'populated');
  });

  test('carries the conversation own messages, title and classification marking', async ({
    page,
  }) => {
    test.setTimeout(4 * 60_000);
    await shell(page);

    const row = page.getByText(CONV_A_TITLE, { exact: false }).first();
    await row.waitFor({ state: 'visible', timeout: 30_000 });

    // ACTIVATE it first. helpers/surfaces.ts notes the preview "needs the
    // conversation active", and export-dialog's own handler opens with
    // `if (!exportableConversation || !conversationId) return` — so a dialog
    // opened from the row alone renders and then does nothing, silently.
    await row.click({ timeout: 15_000 });
    await expect(page.locator('[data-testid="message-textarea"]').first()).toBeVisible({
      timeout: 30_000,
    });
    await page.waitForTimeout(1_500);

    await row.click({ button: 'right', timeout: 15_000 });
    await page
      .getByRole('menu', { name: /conversation actions/i })
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByRole('menuitem', { name: /^export$/i }).first().click({ timeout: 15_000 });

    const dialog = page.locator('[data-testid="export-dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 30_000 });

    const preview = page.locator('[data-testid="export-preview"]');
    await expect(preview, 'the export dialog opened with no preview pane').toBeVisible({
      timeout: 30_000,
    });

    const text = await preview.innerText();

    // The conversation's OWN content, not a digest and not another row's. The
    // `byId` fixture in helpers/seed.ts exists because the item route used to
    // answer CONVERSATION_A for every id — and a preview showing the wrong
    // conversation would have looked exactly like this test passing.
    expect(text, 'the preview does not contain the conversation it was opened on').toContain(
      'Debug this code and explain the issue',
    );
    expect(text, 'the preview does not name the conversation it was opened on').toContain(
      CONV_A_TITLE,
    );
    expect(text, 'the preview does not carry the conversation classification').toContain(
      'unclassified',
    );

    // Commit 905e3b59 (Wave 75: the export dialog's marking, and the rule for
    // hiding one): on a public build, UNCLASSIFIED is the absence of a marking
    // so the dialog deliberately omits the classification banner, while CUI and
    // above always display it.
    const bannerEl = dialog.locator('[data-testid="export-classification-banner"]');
    await expect(
      bannerEl,
      'an UNCLASSIFIED conversation on a public build should not display an export classification banner (commit 905e3b59)',
    ).toHaveCount(0);

    // The Download button must be ENABLED beside it. Its `canDownload`
    // predicate is what P3-149 was about, and a live preview beside a dead
    // button is the P3-146 state this file sits downstream of.
    await expect(
      page.locator('[data-testid="export-download-button"]'),
      'the preview rendered beside a Download button that cannot do anything',
    ).toBeEnabled({ timeout: 15_000 });

    // Close the UNCLASSIFIED dialog and open Export on CONV_B (CUI) to verify
    // that marked content DOES show the classification banner.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const cuiRow = page.getByText(CONV_B_TITLE, { exact: false }).first();
    await cuiRow.waitFor({ state: 'visible', timeout: 30_000 });
    await cuiRow.click({ timeout: 15_000 });
    await page.waitForTimeout(1_000);
    await cuiRow.click({ button: 'right', timeout: 15_000 });
    await page
      .getByRole('menu', { name: /conversation actions/i })
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByRole('menuitem', { name: /^export$/i }).first().click({ timeout: 15_000 });

    await dialog.waitFor({ state: 'visible', timeout: 30_000 });
    await expect(bannerEl, 'a CUI conversation must display its classification marking in the export dialog').toBeVisible({
      timeout: 15_000,
    });
    expect(
      (await bannerEl.innerText()).trim(),
      'the CUI marking element is present but did not render CUI',
    ).toBe('CUI');
  });
});
