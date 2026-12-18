// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';
import { routeAuthenticated, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature: Artifacts -- the cross-conversation gallery at /artifacts
//
// ---------------------------------------------------------------------------
// FINISH.md P0-261 — THIS SPEC MEASURED ITS OWN FIXTURE, THROUGH THE WRONG
// ENDPOINT, IN A SHAPE THE SERVER DOES NOT PRODUCE
// ---------------------------------------------------------------------------
//
// Measured at HEAD: 6 tests. Four of them were
// `page.evaluate(() => fetch('/v1/conversations/conv-1/artifacts'))` followed by
// assertions on the body the spec itself had configured; the other two asserted
// that a selector was absent on a page where nothing had been loaded.
// Not one of them looked at anything the product rendered, and the file's own
// header said so in a comment added by P0-251.
//
// Three separate problems, each hidden by that:
//
// 1. WRONG ENDPOINT FOR THE SURFACE. The gallery — `src/app/artifacts/page.tsx`,
//    reachable from the sidebar's "Artifacts" nav item — reads
//    **GET /v1/artifacts**, not `/v1/conversations/{id}/artifacts`. With this
//    spec's mocks in place the gallery fell through to the catch-all's `{}` and
//    rendered "0 artifacts" for the whole run, and no test noticed, because no
//    test looked.
// 2. AN INVENTED FIELD. `MOCK_ARTIFACTS[0]` carried a top-level `language:
//    'typescript'`, and "code artifact language class follows language-{lang}
//    pattern" asserted `a.language`. `chat.Artifact` (go-server/internal/chat/
//    artifact.go:60) has no such field — `Language` is on `ArtifactVersion`.
//    So the fixture invented a field and the test verified the invention, which
//    is [[P3-370]] verbatim, one layer out from where P3-68 already found it in
//    this same file.
// 3. THE JOIN FIELDS WERE MISSING. The gallery handler wraps each artifact in a
//    `galleryRow` that adds `conversation_title` (and `conversation_id_join`);
//    the fixture had neither, so every card would have read "(untitled
//    conversation)".
//
// The fixture below is the gallery handler's shape — embedded `chat.Artifact`
// json tags plus the two join fields — and every assertion is on the rendered
// page.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Mock data — GET /v1/artifacts, as handleListAllArtifacts writes it.
// ---------------------------------------------------------------------------

const MOCK_GALLERY_ARTIFACTS = [
  {
    id: 'art-1',
    conversation_id: 'conv-1',
    conversation_id_join: 'conv-1',
    conversation_title: 'Search algorithms',
    type: 'code',
    title: 'Binary Search Implementation',
    current_version: 1,
    versions: [
      {
        id: 'art-1-v1',
        version: 1,
        content: [
          'function binarySearch(arr: number[], target: number): number {',
          '  let lo = 0, hi = arr.length - 1;',
          '  return -1;',
          '}',
        ].join('\n'),
        language: 'typescript',
        title: 'Binary Search Implementation',
        created_at: '2026-02-22T10:00:00Z',
        message_id: 'msg-1',
      },
    ],
    created_at: '2026-02-22T10:00:00Z',
    classification: 'unclassified',
    updated_at: '2026-02-22T10:00:00Z',
  },
  {
    id: 'art-2',
    conversation_id: 'conv-2',
    conversation_id_join: 'conv-2',
    conversation_title: 'Architecture review',
    type: 'document',
    title: 'Project Architecture Overview',
    current_version: 2,
    versions: [
      {
        id: 'art-2-v1',
        version: 1,
        content: 'Architecture v1. Initial draft, superseded.',
        title: 'Project Architecture Overview',
        created_at: '2026-02-22T09:00:00Z',
        message_id: 'msg-2',
      },
      {
        id: 'art-2-v2',
        version: 2,
        content: 'Architecture v2. Revised with IL5 compliance requirements.',
        title: 'Project Architecture Overview',
        created_at: '2026-02-22T10:30:00Z',
        message_id: 'msg-3',
      },
    ],
    created_at: '2026-02-22T09:00:00Z',
    classification: 'cui',
    updated_at: '2026-02-22T10:30:00Z',
  },
  {
    id: 'art-3',
    conversation_id: 'conv-3',
    conversation_id_join: 'conv-3',
    conversation_title: 'Routing design',
    type: 'mermaid',
    title: 'System Flow Diagram',
    current_version: 1,
    versions: [
      {
        id: 'art-3-v1',
        version: 1,
        content: 'graph TD\n  A[User] --> B[Router]',
        title: 'System Flow Diagram',
        created_at: '2026-02-22T11:00:00Z',
        message_id: 'msg-4',
      },
    ],
    created_at: '2026-02-22T11:00:00Z',
    classification: 'unclassified',
    updated_at: '2026-02-22T11:00:00Z',
  },
];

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
        { id: 'claude-3-opus', name: 'Claude 3 Opus', provider: 'anthropic', capabilities: ['chat', 'artifacts'], max_tokens: 4096 },
      ]),
    }),
  );

  // The gallery's endpoint. `**` after the path so the `?type=` variant matches.
  await routeAuthenticated(page, '**/v1/artifacts**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        artifacts: MOCK_GALLERY_ARTIFACTS,
        total: MOCK_GALLERY_ARTIFACTS.length,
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
        features: { vision: true, tools: true, artifacts: true },
      }),
    }),
  );

  // Catch-all
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (url.includes('/v1/models') || url.includes('/v1/conversations') ||
        url.includes('/v1/artifacts') || url.includes('/v1/config')) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

// Card button aria-label was updated in commit d0b7ebba (B48: open clicked
// Artifacts gallery card directly in the chat artifact panel).
function card(page: Page, title: string) {
  return page.locator(`button[aria-label="Open artifact ${title}"]`);
}

function allCards(page: Page) {
  return page.locator('button[aria-label^="Open artifact "]');
}

/**
 * Reach the gallery the way a user does: the sidebar's Artifacts nav item.
 *
 * Commit 98222f4a (Wave 80: PARITY 6.8) moved the gallery into the shell's main
 * pane (`[data-testid="artifacts-gallery"]`) so clicking Artifacts keeps the
 * sidebar mounted instead of navigating away to `/artifacts`.
 */
async function openGalleryViaSidebar(page: Page) {
  const nav = page.locator('nav button:has-text("Artifacts")').first();
  try {
    await nav.waitFor({ state: 'visible', timeout: 20_000 });
  } catch {
    const labels = await page
      .locator('nav button')
      .evaluateAll((els) => els.map((e) => e.textContent?.trim()));
    throw new Error('No Artifacts nav item. Sidebar nav buttons: ' + JSON.stringify(labels));
  }
  await nav.click();
  await expect(page.getByTestId('artifacts-gallery')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible({ timeout: 20_000 });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Feature: Artifacts -- gallery', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
  });

  test('the sidebar reaches the gallery and it renders one card per artifact', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openGalleryViaSidebar(page);

    // Replaces "artifacts API returns mock artifacts with type and title",
    // which fetched the endpoint from the test and asserted the parsed body.
    await expect(allCards(page)).toHaveCount(MOCK_GALLERY_ARTIFACTS.length);
    await expect(page.getByText(`${MOCK_GALLERY_ARTIFACTS.length} artifacts`)).toBeVisible();
    for (const a of MOCK_GALLERY_ARTIFACTS) {
      await expect(card(page, a.title)).toBeVisible();
      // The join field the old fixture omitted entirely.
      await expect(card(page, a.title)).toContainText(a.conversation_title);
    }
  });

  test('a card previews its LATEST version, not its first', async ({ page }) => {
    await page.goto('/artifacts');
    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible({ timeout: 20_000 });

    // Replaces "multi-version artifact has version > 1", which asked the
    // endpoint for `current_version` and compared it to the number the spec had
    // written there. The product behaviour worth pinning is the one line of
    // real logic on the card: `const latest = a.versions[a.versions.length - 1]`.
    // A regression to `versions[0]` shows the superseded draft, and only a DOM
    // assertion can see that.
    const multi = MOCK_GALLERY_ARTIFACTS[1];
    const c = card(page, multi.title);
    await expect(c).toContainText('Revised with IL5 compliance requirements');
    await expect(c).not.toContainText('superseded');
  });

  test('the language badge comes from the latest VERSION, and only code has one', async ({ page }) => {
    await page.goto('/artifacts');
    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible({ timeout: 20_000 });

    // Replaces "code artifact language class follows language-{lang} pattern",
    // which asserted a top-level `a.language` the server never sends. The badge
    // reads `latest.language`, so this fails if anyone reintroduces the
    // top-level read.
    await expect(card(page, MOCK_GALLERY_ARTIFACTS[0].title)).toContainText('typescript');
    await expect(card(page, MOCK_GALLERY_ARTIFACTS[1].title)).not.toContainText('typescript');
  });

  test('a non-unclassified artifact shows its classification badge and the others do not', async ({ page }) => {
    await page.goto('/artifacts');
    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible({ timeout: 20_000 });

    // `classificationDisplay` upper-cases and replaces underscores, and the
    // badge is suppressed for 'unclassified'. Both halves are product rules.
    await expect(card(page, MOCK_GALLERY_ARTIFACTS[1].title)).toContainText('CUI');
    await expect(card(page, MOCK_GALLERY_ARTIFACTS[0].title)).not.toContainText('UNCLASSIFIED');
  });

  test('the type filter narrows the grid to that type', async ({ page }) => {
    await page.goto('/artifacts');
    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible({ timeout: 20_000 });
    await expect(allCards(page)).toHaveCount(3);

    // Replaces "artifact type labels map correctly", which mapped the fixture's
    // own `type` values onto themselves. The filter is where `type` is actually
    // load-bearing in the UI.
    await page.getByRole('button', { name: 'Code', exact: true }).click();
    await expect(allCards(page)).toHaveCount(1);
    await expect(card(page, 'Binary Search Implementation')).toBeVisible();

    await page.getByRole('button', { name: 'Diagram', exact: true }).click();
    await expect(allCards(page)).toHaveCount(1);
    await expect(card(page, 'System Flow Diagram')).toBeVisible();

    await page.getByRole('button', { name: 'All', exact: true }).click();
    await expect(allCards(page)).toHaveCount(3);
  });

  test('search narrows by title and reports an empty result honestly', async ({ page }) => {
    await page.goto('/artifacts');
    await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible({ timeout: 20_000 });

    const search = page.getByLabel('Search artifacts');
    await search.fill('Binary');
    await expect(allCards(page)).toHaveCount(1);

    await search.fill('nothing matches this');
    await expect(allCards(page)).toHaveCount(0);
    // The two empty states say different things and the difference matters.
    await expect(page.getByText('No artifacts match the current filter.')).toBeVisible();
  });
});
