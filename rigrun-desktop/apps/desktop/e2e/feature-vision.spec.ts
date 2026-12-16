// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';
import { routeAuthenticated, routePublic, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature: Vision — the attachment preview strip above the composer
//
// ---------------------------------------------------------------------------
// FINISH.md P0-261 — FIVE TESTS ASSERTED ABSENCE, ONE ASSERTED THE FIXTURE
// ---------------------------------------------------------------------------
//
// Measured at HEAD: 6 tests. Five of them attached nothing and then asserted
// `toHaveCount(0)` on `attachment-preview-strip`, `attachment-clear-all`,
// `attachment-error` and `[role="list"][aria-label="Attached files"]` — all
// four of which render only when `attachments.length > 0`. Those five pass
// against a deleted component. The sixth fetched `/v1/models` from inside
// `page.evaluate` and asserted the array the spec had configured, which the
// file's own P0-251 comment already said was not evidence.
//
// The spec's header explained the gap honestly — *"Since we cannot inject store
// state without app support, we verify the component's structural selectors
// exist in the build"* — and it was wrong about the premise. No store injection
// is needed: `rich-input-container.tsx:957` renders a real hidden
// `<input type="file" data-testid="file-input">` wired to
// `attachmentStore.addFiles`, so `setInputFiles` drives the whole product path,
// signature check included. That is what every test below does.
//
// The strip's empty state is still worth one assertion — but only as the
// BEFORE half of a test whose AFTER half makes it appear.
// ---------------------------------------------------------------------------

/**
 * A real 1x1 PNG.
 *
 * `addFiles` runs `validateAttachmentsWithSignatures`, which reads magic bytes
 * and removes anything whose content does not match its declared type. A
 * fixture of `Buffer.from('not a png')` is accepted synchronously and then
 * vanishes a tick later, which would make these tests flaky for a reason that
 * has nothing to do with the strip.
 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** Mock all /v1/* API routes so tests never depend on a live backend. */
async function mockAllApis(page: Page, opts?: { visionCapable?: boolean }) {
  const visionCapable = opts?.visionCapable ?? true;

  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routeAuthenticated(page, '**/v1/models', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: visionCapable ? 'gpt-4-vision-preview' : 'gpt-3.5-turbo',
          name: visionCapable ? 'GPT-4 Vision' : 'GPT-3.5 Turbo',
          provider: 'openai',
          capabilities: visionCapable ? ['chat', 'vision'] : ['chat'],
          max_tokens: 4096,
        },
      ]),
    }),
  );

  await routeAuthenticated(page, '**/v1/conversations**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ conversations: [], total: 0, has_more: false }),
    }),
  );

  await routePublic(page, '**/v1/auth/**', 'covers /v1/auth/login and /v1/auth/refresh, both in publicPaths; these specs never exercise the authenticated /v1/auth/sessions surface', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );

  await routeAuthenticated(page, '**/v1/config**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        classification: 'UNCLASSIFIED',
        features: { vision: true, tools: true, artifacts: true },
      }),
    }),
  );

  await routeAuthenticated(page, '**/v1/upload', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'uploaded-1', thumbnail_url: null }),
    }),
  );

  // Catch-all for any other /v1/ routes
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (url.includes('/v1/models') || url.includes('/v1/conversations') ||
        url.includes('/v1/auth') || url.includes('/v1/config') ||
        url.includes('/v1/upload')) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

function strip(page: Page) {
  return page.getByTestId('attachment-preview-strip');
}

/** Attach files through the product's own file input. */
async function attach(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  await page.getByTestId('file-input').setInputFiles(files);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Feature: Vision -- Attachment Preview Strip', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
    await page.goto('/');
    await waitForAppReady(page);
    await page.getByTestId('file-input').waitFor({ state: 'attached', timeout: 20_000 });
  });

  test('the strip is absent with no attachments and appears when one is added', async ({ page }) => {
    // The before-half is the whole of what five old tests asserted.
    await expect(strip(page)).toHaveCount(0);
    await expect(page.locator('[role="region"][aria-label="Attachments"]')).toHaveCount(0);

    await attach(page, [{ name: 'test-image.png', mimeType: 'image/png', buffer: PNG_1X1 }]);

    await expect(strip(page)).toBeVisible();
    await expect(page.locator('[role="list"][aria-label="Attached files"]')).toBeVisible();
    await expect(page.locator('[role="listitem"]')).toHaveCount(1);
  });

  test('a thumbnail shows the file name and its formatted size', async ({ page }) => {
    await attach(page, [{ name: 'vacation-photo.png', mimeType: 'image/png', buffer: PNG_1X1 }]);

    const item = page.locator('[role="listitem"]').first();
    await expect(item).toBeVisible();
    // The name is truncated in the middle for display and carried in full on
    // `title`, which is the accessible copy and the one worth pinning.
    await expect(item.locator('[title="vacation-photo.png"]')).toBeVisible();
    // `formatSize`: < 1024 bytes renders as "{n} B". PNG_1X1 is 70 bytes.
    await expect(item).toContainText(`${PNG_1X1.length} B`);
  });

  test('clear-all appears only once a second attachment is added, and empties the strip', async ({ page }) => {
    await attach(page, [{ name: 'one.png', mimeType: 'image/png', buffer: PNG_1X1 }]);
    await expect(page.locator('[role="listitem"]')).toHaveCount(1);
    // `attachments.length > 1` is the render condition; with exactly one, no button.
    await expect(page.getByTestId('attachment-clear-all')).toHaveCount(0);

    await attach(page, [{ name: 'two.png', mimeType: 'image/png', buffer: PNG_1X1 }]);
    await expect(page.locator('[role="listitem"]')).toHaveCount(2);

    const clearAll = page.getByTestId('attachment-clear-all');
    await expect(clearAll).toBeVisible();
    await expect(clearAll).toHaveAttribute('aria-label', 'Clear all attachments');
    await clearAll.click();
    await expect(strip(page)).toHaveCount(0);
  });

  test('removing the only attachment takes the strip away', async ({ page }) => {
    await attach(page, [{ name: 'solo.png', mimeType: 'image/png', buffer: PNG_1X1 }]);
    const item = page.locator('[role="listitem"]').first();
    await expect(item).toBeVisible();

    // The remove button renders behind `isHovered`, so the hover is the test,
    // not scaffolding around it: a remove affordance that never appears is the
    // failure this would catch.
    await item.hover();
    await page.locator('button[aria-label="Remove solo.png"]').click();
    await expect(strip(page)).toHaveCount(0);
  });

  test('a rejected file raises the alert banner and is not attached', async ({ page }) => {
    // Was "error state renders alert with role=alert", which asserted the
    // banner was ABSENT on a page where nothing had been attached. The banner
    // exists for `attachmentStore.error`, and a file type the validator refuses
    // is the cheapest honest way to set it.
    //
    // THE VALID ATTACHMENT FIRST IS NOT CONVENIENCE — IT IS A DEFECT, REPORTED.
    // The banner is rendered INSIDE attachment-preview-strip.tsx, which returns
    // `null` at `attachments.length === 0` (line 44) before it ever reaches the
    // `{error && ...}` branch. So a user who attaches ONE unsupported file and
    // nothing else sees no banner, no thumbnail and no message: the file simply
    // vanishes. `features/chat` is another agent's lane this wave, so this is
    // named in the report rather than fixed here, and the test below is written
    // against the case that does work so it keeps passing once it is.
    await attach(page, [{ name: 'good.png', mimeType: 'image/png', buffer: PNG_1X1 }]);
    await expect(page.locator('[role="listitem"]')).toHaveCount(1);

    await attach(page, [
      { name: 'payload.exe', mimeType: 'application/x-msdownload', buffer: Buffer.from('MZ') },
    ]);

    const banner = page.getByTestId('attachment-error');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('role', 'alert');
    await expect(banner).toContainText('payload.exe');
    // The refused file did not join the list.
    await expect(page.locator('[role="listitem"]')).toHaveCount(1);
  });
});

// ---------------------------------------------------------------------------
// DELETED: "non-vision model mock returns model without vision capability".
//
// It fetched `/v1/models` from inside the test and asserted the array the spec
// had configured — the exact case this file's own P0-251 comment flagged as
// "not evidence about the product". Repairing it into a DOM assertion is not
// possible here and the reason is worth writing down: the composer's model
// picker does NOT read `/v1/models`. It reads `/v1/models/local` and
// `/v1/models/cloud` (the bare path is the OpenAI-compatible catalogue,
// per lib/demo-fetch-interceptor.ts:717), and with those unmocked the picker
// renders "No local models found — check Ollama connection" no matter what
// this spec's `visionCapable` flag says. So the fixture has never described
// anything this page renders.
//
// The surface that DOES render a model catalogue is Settings -> Models, which
// is another agent's lane this wave. Filing a vision-capability assertion
// against it belongs with that work, not here.
// ---------------------------------------------------------------------------
