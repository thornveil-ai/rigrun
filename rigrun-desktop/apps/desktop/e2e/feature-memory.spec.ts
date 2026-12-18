// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';
import { routeAuthenticated, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature: Memory -- the memory surface inside Settings -> Capabilities
//
// The user-visible memory surface is two panels in the Capabilities settings
// section: `MemoryProfileCard` (the context a person WRITES, synced with
// GET/PUT/DELETE /v1/memory/profile) and `MemoryFactsPanel` (what the app
// EXTRACTED, from GET /v1/memory with DELETE /v1/memory/{id}).
//
// ---------------------------------------------------------------------------
// FINISH.md P0-261 — SIX OF SEVEN TESTS HERE ASSERTED THE SPEC'S OWN FIXTURE
// ---------------------------------------------------------------------------
//
// Measured at HEAD: 7 tests. Six of them did
// `page.evaluate(() => fetch('/v1/memory/...'))` and then asserted the body the
// spec had configured two hundred lines above — so they passed whether or not
// the app ever called the endpoint, and two of them asserted nothing but
// `status === 200` from a mock that is a one-line `route.fulfill({status:200})`.
// The seventh nested its assertion inside `if (memoryTabCount > 0)`, where the
// count was 0 and stayed 0.
//
// THREE THINGS THE REWRITE HAD TO CORRECT, ALL INVISIBLE UNTIL NOW
//
// 1. This spec never called `bypassOnboarding`, so its `openSettingsDialog`
//    found no settings button, returned without opening anything, and the one
//    UI assertion was skipped. Same root cause as feature-settings.spec.ts.
// 2. The Memory tab it looked for does not exist. There is no
//    `MemorySettingsTab`; the memory panels live under **Capabilities**.
// 3. `/v1/memory/facts` — the endpoint the "memory facts API" test mocked and
//    asserted — has NO caller anywhere in the client. `MemoryFactsPanel` reads
//    `GET /v1/memory?offset=&limit=` and the response is
//    `{records, total, offset, limit}`, not `{facts, total}`. The old fixture
//    invented an endpoint AND a body shape, and the test then verified the
//    invention. That is [[P3-370]] exactly, and only a DOM assertion catches it:
//    the corrected fixture below is the one the panel can actually read.
//
// DELETED RATHER THAN REPAIRED: "semantic search API returns mock search
// results". `memorySearchStore` does call POST /v1/memory/search, but nothing in
// the settings surface drives it, and the store's request shape and response
// handling are already covered by a test that can fail for a product reason --
// `apps/desktop/src/stores/__tests__/memorySearchStore.test.ts`. Keeping an
// e2e echo of the fixture beside it would add a green light and no evidence.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const MOCK_MEMORY_PROFILE = {
  sections: {
    work_context: 'ML Engineer at Thornveil LLC',
    personal_context: 'Enjoys rock climbing and photography',
    top_of_mind: 'Building an IL5 compliant desktop app',
    communication_style: 'Direct, concise, technical',
  },
  last_updated: '2026-03-01T10:00:00Z',
};

/** The labels memoryProfileStore's DEFAULT_SECTIONS pairs with each key. */
const PROFILE_LABELS: Record<string, string> = {
  work_context: 'Work context',
  personal_context: 'Personal context',
  top_of_mind: 'Top of mind',
  communication_style: 'Communication style',
};

/**
 * GET /v1/memory, in the shape MemoryFactsPanel reads.
 *
 * `records`, not `facts`; `source_type` and `text` and `created_at`, matching
 * the Go MemoryListRecord the panel's own type comment cites. The previous
 * fixture's `{facts: [{id, text, createdAt}]}` was readable by nothing.
 */
const MOCK_MEMORY_RECORDS = {
  records: [
    { id: 'fact-1', source_type: 'extraction', source_id: 'conv-1', text: 'User prefers TypeScript over JavaScript', created_at: '2026-02-15T08:00:00Z' },
    { id: 'fact-2', source_type: 'conversation', source_id: 'conv-2', text: 'User works on counter-UAS systems', created_at: '2026-02-20T12:00:00Z' },
    { id: 'fact-3', source_type: 'manual', source_id: 'manual-1', text: 'User is proficient in Go and Rust', created_at: '2026-02-25T09:00:00Z' },
  ],
  total: 3,
  offset: 0,
  limit: 20,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Requests the APP issued, so a test can assert what the product did. */
interface Recorded {
  method: string;
  url: string;
  body: string;
}

async function mockAllApis(page: Page, recorded: Recorded[] = []) {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routeAuthenticated(page, '**/v1/memory/profile', (route) => {
    const req = route.request();
    recorded.push({ method: req.method(), url: req.url(), body: req.postData() ?? '' });
    if (req.method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MOCK_MEMORY_PROFILE),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  // The extracted-facts list. Query string included, so `**/v1/memory?...` and
  // the bare path both match.
  await routeAuthenticated(page, '**/v1/memory**', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.includes('/v1/memory/profile') || url.pathname.includes('/v1/memory/search')) {
      return route.fallback();
    }
    recorded.push({ method: req.method(), url: req.url(), body: req.postData() ?? '' });
    if (req.method() === 'DELETE') {
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(MOCK_MEMORY_RECORDS),
    });
  });

  await routeAuthenticated(page, '**/v1/models', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 'claude-3-opus', name: 'Claude 3 Opus', provider: 'anthropic', capabilities: ['chat'], max_tokens: 4096 },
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

  // The Account section's APIKeyManager needs a JSON ARRAY; see the same note in
  // feature-settings.spec.ts.
  await routeAuthenticated(page, '**/v1/auth/apikeys**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );

  // Catch-all
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (
      url.includes('/v1/memory') || url.includes('/v1/models') ||
      url.includes('/v1/conversations') || url.includes('/v1/config') ||
      url.includes('/v1/auth/apikeys')
    ) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

function settingsDialog(page: Page) {
  return page.locator('[role="dialog"][aria-label="Settings"]');
}

/**
 * Open Settings and select the Capabilities section, where the memory panels
 * live. Throws rather than returning; see feature-settings.spec.ts's note on
 * why the boolean version of this helper was the whole defect.
 */
async function openMemorySettings(page: Page) {
  const settingsBtn = page.locator('button[aria-label*="Settings"], button[aria-label*="settings"]').first();
  try {
    await settingsBtn.waitFor({ state: 'visible', timeout: 20_000 });
  } catch {
    const labels = await page
      .locator('button[aria-label]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    throw new Error(
      'No settings button on the page. Labelled buttons present: ' + JSON.stringify(labels),
    );
  }
  await settingsBtn.click();
  await page.waitForSelector('[role="dialog"][aria-label="Settings"]', { timeout: 10_000 });
  await settingsDialog(page)
    .locator('button[role="tab"]:visible', { hasText: /^Capabilities$/ })
    .click();
  await settingsDialog(page)
    .locator('#settings-tabpanel-capabilities')
    .waitFor({ state: 'visible', timeout: 60_000 });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Feature: Memory -- profile and extracted facts', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
  });

  test('the profile the backend returns is rendered, section by section', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openMemorySettings(page);

    // Replaces both "memory profile API returns mock profile data" and "memory
    // profile sections have expected labels", which fetched /v1/memory/profile
    // from the test and asserted the body back. This drives the product path:
    // MemoryProfileCard mounts -> memoryProfileStore.fetchProfile() ->
    // GET /v1/memory/profile -> merge into DEFAULT_SECTIONS (labels come from
    // the CLIENT, content from the SERVER) -> render.
    const panel = settingsDialog(page).locator('#settings-tabpanel-capabilities');
    await expect(panel.getByText('Memory profile', { exact: true })).toBeVisible({ timeout: 15_000 });

    for (const [key, label] of Object.entries(PROFILE_LABELS)) {
      const content = MOCK_MEMORY_PROFILE.sections[key as keyof typeof MOCK_MEMORY_PROFILE.sections];
      await expect(panel.getByText(label, { exact: true }).first()).toBeVisible();
      await expect(panel.getByText(content, { exact: true }).first()).toBeVisible();
    }
  });

  test('extracted facts from GET /v1/memory render with their source badges', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openMemorySettings(page);

    // Replaces "memory facts API returns mock facts list", which mocked
    // /v1/memory/facts -- an endpoint with no caller -- in a body shape
    // (`{facts: [...]}`) MemoryFactsPanel cannot read. Asserting on the panel
    // is what makes both mistakes impossible to keep.
    const panel = settingsDialog(page).locator('#settings-tabpanel-capabilities');
    for (const rec of MOCK_MEMORY_RECORDS.records) {
      await expect(panel.getByText(rec.text, { exact: true })).toBeVisible({ timeout: 15_000 });
    }
    await expect(panel.locator('button[aria-label="Delete fact"]')).toHaveCount(
      MOCK_MEMORY_RECORDS.records.length,
    );
  });

  test('editing a profile section makes the app PUT that section', async ({ page }) => {
    const recorded: Recorded[] = [];
    await page.unrouteAll();
    await mockAllApis(page, recorded);
    await page.goto('/');
    await waitForAppReady(page);
    await openMemorySettings(page);

    // Replaces "memory profile save (PUT) endpoint responds correctly", which
    // issued its own PUT from `page.evaluate` and asserted the mock's own 200.
    // The product question is whether EDITING sends one, and with what body:
    // `updateSection` debounces 600ms and posts only the changed key.
    const panel = settingsDialog(page).locator('#settings-tabpanel-capabilities');
    await expect(panel.getByText('Memory profile', { exact: true })).toBeVisible({ timeout: 15_000 });
    await panel.getByRole('button', { name: 'View and edit' }).click();

    const field = panel.locator('textarea').first();
    await expect(field).toHaveValue(MOCK_MEMORY_PROFILE.sections.work_context);
    await field.fill('Counter-UAS engineer');

    await expect
      .poll(() => recorded.filter((r) => r.method === 'PUT').length, { timeout: 10_000 })
      .toBeGreaterThan(0);
    const put = recorded.filter((r) => r.method === 'PUT').at(-1)!;
    expect(JSON.parse(put.body)).toEqual({ sections: { work_context: 'Counter-UAS engineer' } });
  });

  test('Reset all memory deletes the profile and empties the card', async ({ page }) => {
    const recorded: Recorded[] = [];
    await page.unrouteAll();
    await mockAllApis(page, recorded);
    await page.goto('/');
    await waitForAppReady(page);
    await openMemorySettings(page);

    // Replaces "memory profile reset (DELETE) endpoint responds correctly",
    // which fetched DELETE itself and asserted the mock returned 200. What the
    // product does is `handleClearMemory` -> `resetProfile()` -> DELETE ->
    // sections back to DEFAULT_SECTIONS, which is empty content, which the card
    // renders as its "no memory saved" state.
    const panel = settingsDialog(page).locator('#settings-tabpanel-capabilities');
    await expect(panel.getByText(MOCK_MEMORY_PROFILE.sections.work_context, { exact: true })).toBeVisible({ timeout: 15_000 });

    await panel.locator('button[aria-label="Reset all memory"]').click();

    // Commit a4416a0f (Wave 70, P0-805) narrowed the empty-profile copy from
    // "No memory saved yet." to "No profile saved yet." because Extracted Facts
    // live directly below this card.
    await expect(panel.getByText('No profile saved yet.', { exact: false })).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByText(MOCK_MEMORY_PROFILE.sections.work_context, { exact: true })).toHaveCount(0);
    expect(
      recorded.some((r) => r.method === 'DELETE' && r.url.includes('/v1/memory/profile')),
    ).toBe(true);
  });
});
