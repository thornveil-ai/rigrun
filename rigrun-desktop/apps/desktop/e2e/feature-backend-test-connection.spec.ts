// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';
import { routeAuthenticated, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature: Backend Settings — Test Connection
//
// Verifies the Settings > Backend tab test-connection flow. In browser mode
// (Playwright) the fetch fallback is used; the IPC path is exercised only
// inside Electron. These tests confirm the UI wiring, status feedback, and
// error handling are correct.
// ---------------------------------------------------------------------------

async function mockCoreApis(page: Page) {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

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
  await routeAuthenticated(page, '**/v1/models', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await routeAuthenticated(page, '**/v1/tools', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await routeAuthenticated(page, '**/v1/memory/profile', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  // Routing config used by SidebarFooter paranoid mode check
  await routeAuthenticated(page, '**/routing/config**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ paranoid_mode: false }),
    }),
  );
  // Health check endpoint used by startup
  await routeAuthenticated(page, '**/health', (route) => {
    // Only mock the default backend health — named backends handled per-test
    const url = route.request().url();
    if (url.includes('localhost:8787')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ok', version: '0.0.0-test' }),
      });
    }
    return route.fallback();
  });
  // Catch-all for any other /v1/ requests so the page doesn't hang
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (
      url.includes('/v1/models') || url.includes('/v1/tools') ||
      url.includes('/v1/memory') || url.includes('/v1/conversations') ||
      url.includes('/v1/config')
    ) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  // Catch-all for /api/v1/ prefix
  await routeAuthenticated(page, '**/api/v1/**', (route) => {
    const url = route.request().url();
    if (url.includes('/conversations') || url.includes('/config')) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

/**
 * Open Settings -> Backend.
 *
 * FINISH.md P3-21. This used to return false on each of its three failure
 * paths, and all four callers answered with a bare `test.skip()` — no reason,
 * so the report would have read "skipped" with nothing after it. Worse than
 * unreadable: a Settings dialog that will not open, or a Backend tab that
 * renders nothing, is a PRODUCT FAILURE, and every one of these four tests
 * would have reported success while the feature they cover was gone. That is
 * the exact `if (count === 0) test.skip()` shape Wave 13A deleted ten tests
 * for in feature-sidebar-shell.spec.ts.
 *
 * Each step now asserts. `expect(...)` with a message says which step failed,
 * which is what a reader needs and what "skipped" never gave them.
 */
async function openSettingsBackendTab(page: Page): Promise<void> {
  // The sidebar footer has a Settings button with title="Settings"
  const settingsBtn = page.locator('button[title="Settings"]').last();
  await expect(settingsBtn, 'no Settings button in the sidebar footer').toBeVisible({
    timeout: 10_000,
  });
  await settingsBtn.click();

  // Wait for the dialog — motion/react may animate it in
  await expect(
    page.locator('[role="dialog"]').first(),
    'Settings did not open a dialog',
  ).toBeVisible({ timeout: 5_000 });

  // Click the Backend tab (could be in sidebar nav or horizontal tabs)
  const backendTab = page.locator('button:has-text("Backend")').first();
  await expect(backendTab, 'Settings has no Backend tab').toBeVisible({ timeout: 3_000 });
  await backendTab.click();

  // Wait for the backend settings form to render
  await expect(
    page.locator('text=Backend Connection').first(),
    'the Backend tab rendered without its connection form',
  ).toBeVisible({ timeout: 3_000 });
}

test.describe('Feature: Backend — Test Connection', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockCoreApis(page);
  });

  test('Test Connection button is disabled when URL is empty', async ({
    page,
  }) => {
    await page.goto('/');
    await waitForAppReady(page);


    await openSettingsBackendTab(page);

    // Clear the URL field
    const urlInput = page.locator('input[placeholder*="localhost:8787"]');
    await urlInput.fill('');

    const testBtn = page.getByRole('button', { name: /Test Connection/i });
    await expect(testBtn).toBeDisabled();
  });

  test('successful connection shows green status', async ({ page }) => {
    // Mock the health endpoint for a fake backend
    await routeAuthenticated(page, '**/health', (route) => {
      const url = route.request().url();
      if (url.includes('test-backend.example.com')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'ok', version: '1.2.3' }),
        });
      }
      return route.fallback();
    });

    await page.goto('/');
    await waitForAppReady(page);

    await openSettingsBackendTab(page);

    // Switch to Remote mode
    const remoteLabel = page.locator('label:has-text("Remote")');
    await remoteLabel.click();

    // Fill in the test URL
    const urlInput = page.locator(
      'input[placeholder*="rigrun.example.com"]',
    );
    await urlInput.fill('https://test-backend.example.com:4443');

    // Click Test Connection
    const testBtn = page.getByRole('button', { name: /Test Connection/i });
    await testBtn.click();

    // Should show success status
    const status = page.locator('span[role="status"]');
    await expect(status).toContainText('Connected', { timeout: 10_000 });
  });

  test('401 response shows auth error message', async ({ page }) => {
    await routeAuthenticated(page, '**/health', (route) => {
      const url = route.request().url();
      if (url.includes('auth-test.example.com')) {
        return route.fulfill({ status: 401, body: 'Unauthorized' });
      }
      return route.fallback();
    });

    await page.goto('/');
    await waitForAppReady(page);

    await openSettingsBackendTab(page);

    const remoteLabel = page.locator('label:has-text("Remote")');
    await remoteLabel.click();

    const urlInput = page.locator(
      'input[placeholder*="rigrun.example.com"]',
    );
    await urlInput.fill('https://auth-test.example.com:4443');

    const testBtn = page.getByRole('button', { name: /Test Connection/i });
    await testBtn.click();

    const status = page.locator('span[role="status"]');
    await expect(status).toContainText('Authentication failed', {
      timeout: 10_000,
    });
  });

  test('unreachable server shows timeout/network error', async ({ page }) => {
    await routeAuthenticated(page, '**/health', (route) => {
      const url = route.request().url();
      if (url.includes('unreachable.example.com')) {
        return route.abort('connectionrefused');
      }
      return route.fallback();
    });

    await page.goto('/');
    await waitForAppReady(page);

    await openSettingsBackendTab(page);

    const remoteLabel = page.locator('label:has-text("Remote")');
    await remoteLabel.click();

    const urlInput = page.locator(
      'input[placeholder*="rigrun.example.com"]',
    );
    await urlInput.fill('https://unreachable.example.com:4443');

    const testBtn = page.getByRole('button', { name: /Test Connection/i });
    await testBtn.click();

    const status = page.locator('span[role="status"]');
    await expect(status).toContainText(/Failed/, { timeout: 10_000 });
  });
});
