// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';
import { routeAuthenticated, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature: Projects -- ProjectDashboard & ProjectCard E2E Tests
//
// Tests the project dashboard grid, project cards (active indicator,
// classification badge, color stripe), card selection toggle, new-project
// button, context menu, sidebar filter behavior, and manage-context button.
//
// The projectStore calls fetchProjects() on mount, which hits GET /v1/projects.
// By mocking that endpoint we can populate the dashboard with test data.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const MOCK_PROJECTS = [
  {
    id: 'proj-1',
    name: 'ThermalHawk ML',
    description: 'CVPR 2025 thermal drone detection pipeline with FCOS + ConvNeXt-Tiny backbone',
    icon: 'lightning',
    color: '#ef4444',
    classification_floor: 'CUI',
    custom_instructions: 'Focus on model accuracy and compliance review.',
    system_prompt_prefix: '',
    settings: { default_model: 'claude-3-opus', thinking_enabled: true },
    created_at: '2026-01-15T08:00:00Z',
    updated_at: '2026-02-22T14:30:00Z',
    archived_at: null,
  },
  {
    id: 'proj-2',
    name: 'RigRun Desktop',
    description: 'IL5-compliant agentic RAG desktop application',
    icon: 'code',
    color: '#6366f1',
    classification_floor: 'UNCLASSIFIED',
    custom_instructions: '',
    system_prompt_prefix: '',
    settings: {},
    created_at: '2026-02-01T10:00:00Z',
    updated_at: '2026-02-22T16:00:00Z',
    archived_at: null,
  },
  {
    id: 'proj-3',
    name: 'Mapping Telemetry',
    description: 'Armed counter-UAS platform integration with TAK server',
    icon: 'shield',
    color: '#f59e0b',
    classification_floor: 'CLASSIFIED',
    custom_instructions: 'All outputs must be reviewed for classification markings.',
    system_prompt_prefix: 'You are assisting with a classified defense project.',
    settings: { tools_enabled: true },
    created_at: '2025-11-20T12:00:00Z',
    updated_at: '2026-02-20T09:00:00Z',
    archived_at: null,
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function mockAllApis(page: Page) {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  // Commit 02481b2a (Wave 71, P3-130) updated projectStore.fetchProjects() to
  // request `/projects?include_archived=true`. Match on pathname so the query
  // string does not bypass the route mock.
  await routeAuthenticated(page, (url) => /\/v1\/projects$/.test(url.pathname), (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MOCK_PROJECTS),
      });
    }
    if (method === 'POST') {
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'proj-new',
          name: 'New Project',
          description: '',
          icon: 'folder',
          color: '#6366f1',
          classification_floor: 'UNCLASSIFIED',
          custom_instructions: '',
          system_prompt_prefix: '',
          settings: {},
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          archived_at: null,
        }),
      });
    }
    return route.fulfill({ status: 200, body: '{}' });
  });

  await routeAuthenticated(page, '**/v1/projects/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{}',
    }),
  );

  await routeAuthenticated(page, '**/v1/models', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: 'claude-3-opus',
          name: 'Claude 3 Opus',
          provider: 'anthropic',
          capabilities: ['chat'],
          max_tokens: 4096,
        },
      ]),
    }),
  );

  await routeAuthenticated(page, '**/v1/conversations**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        conversations: [
          { id: 'c1', project_id: 'proj-1', title: 'Model training run', preview: '' },
          { id: 'c2', project_id: 'proj-1', title: 'Accuracy analysis', preview: '' },
          { id: 'c3', project_id: 'proj-2', title: 'Store architecture', preview: '' },
        ],
        total: 3,
        has_more: false,
      }),
    }),
  );

  await routeAuthenticated(page, '**/v1/config**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        classification: 'UNCLASSIFIED',
        features: { vision: true, tools: true, artifacts: true, projects: true },
      }),
    }),
  );

  // Catch-all
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (url.includes('/v1/projects') || url.includes('/v1/models') ||
        url.includes('/v1/conversations') || url.includes('/v1/config')) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

// ---------------------------------------------------------------------------
// FINISH.md P0-261 — THESE TESTS ASSERTED THE FIXTURE, NOT THE PRODUCT
// ---------------------------------------------------------------------------
//
// Measured at HEAD, in this file: 8 tests, of which
//   - 2 read the mock back through `page.evaluate(() => fetch('/v1/projects'))`
//     and asserted the array the spec itself had just configured,
//   - 2 contained NO `expect` at all ("project card click toggles active state"
//     and "context menu has Settings, Archive, and Delete actions" both ended
//     in a comment where the assertion should have been),
//   - 3 more wrapped every assertion in `if (count > 0)`, and the count was 0.
//
// The dashboard was never opened. It is not the default sidebar view: it
// renders behind the "Projects" item in SidebarNav, so `page.goto('/')` alone
// leaves `[role="button"][aria-label^="Project:"]` at zero forever and each
// guard closed.
//
// So every one of these now drives the real path — sidebar nav -> dashboard ->
// `projectStore.fetchProjects()` -> GET /v1/projects -> cards — and asserts on
// the DOM. Verified reachable before rewriting: with the fixture below, the
// dashboard renders `aria-label="Project: ThermalHawk ML"`,
// `"Project: RigRun Desktop"` and `"Project: Mapping Telemetry"`.
// ---------------------------------------------------------------------------

/** Open the sidebar's Projects view. Throws rather than reporting failure. */
async function openProjectDashboard(page: Page) {
  const nav = page.locator('nav button:has-text("Projects")').first();
  try {
    await nav.waitFor({ state: 'visible', timeout: 20_000 });
  } catch {
    const labels = await page
      .locator('nav button')
      .evaluateAll((els) => els.map((e) => e.textContent?.trim()));
    throw new Error(
      'No Projects nav item. Sidebar nav buttons present: ' +
        JSON.stringify(labels) +
        '. If this is the onboarding wizard, the spec is missing bypassOnboarding().',
    );
  }
  await nav.click();
  // The dashboard's own create affordance — present whether or not any project
  // loaded, so waiting on it separates "dashboard did not open" from "fetch
  // returned nothing", which are different defects.
  await page.locator('button[aria-label="Create new project"]').waitFor({ state: 'visible', timeout: 15_000 });
}

function projectCards(page: Page) {
  return page.locator('[role="button"][aria-label^="Project:"]');
}

// ---------------------------------------------------------------------------
// Tests: ProjectDashboard
// ---------------------------------------------------------------------------

test.describe('Feature: Projects -- Dashboard', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockAllApis(page);
  });

  test('the dashboard renders a card per project returned by GET /v1/projects', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openProjectDashboard(page);

    // Was `page.evaluate(() => fetch('/v1/projects'))` followed by assertions
    // on the parsed body — i.e. the spec asserting its own fixture. This asserts
    // the same three names on the rendered cards, so it fails if the store's
    // wire mapping, the fetch, or the card breaks.
    await expect(projectCards(page)).toHaveCount(MOCK_PROJECTS.length);
    for (const p of MOCK_PROJECTS) {
      await expect(page.locator(`[role="button"][aria-label="Project: ${p.name}"]`)).toBeVisible();
    }
  });

  test('each card shows its project description and hides classification floor on public builds', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openProjectDashboard(page);

    // Commits 923e2c91 (Wave 72) and ec327fa0 (L9: compliance toolkit carve-out)
    // gate the classification floor badge behind HAS_DOD_POSTURE && showExperimental
    // so public builds do not stamp every project card with a classification pill.
    for (const p of MOCK_PROJECTS) {
      const card = page.locator(`[role="button"][aria-label="Project: ${p.name}"]`);
      await expect(card).toContainText(p.description.slice(0, 30));
      await expect(card).toContainText(/\d+ chats/);
      await expect(card.locator('[data-classification-known]')).toHaveCount(0);
    }
  });

  test('no project is active on first load', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openProjectDashboard(page);

    await expect(projectCards(page)).toHaveCount(MOCK_PROJECTS.length);
    await expect(page.locator('[aria-label*="(active)"]')).toHaveCount(0);
    // The two affordances that only exist with an active project.
    await expect(page.locator('button:has-text("Clear Project Filter")')).toHaveCount(0);
    await expect(page.locator('button:has-text("Manage Context")')).toHaveCount(0);
  });

  test('clicking a card makes it the active project, and clicking it again clears it', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openProjectDashboard(page);

    // Was a test with no `expect` in it at all: it clicked a card behind
    // `if (count > 0)`, read localStorage into a variable, and ended on the
    // comment "The exact behavior depends on whether the dashboard closes on
    // select".
    //
    // It does close, and the old test's refusal to find out is why it asserted
    // nothing. `handleSelectProject` (project-dashboard.tsx:64) ALWAYS calls
    // `onClose?.()`, and sidebar.tsx's handler drops back to the Chats view. So
    // selection is observable in three places and none of them is the card that
    // was just clicked: the sidebar nav pill, localStorage, and — on reopening
    // the dashboard — the "(active)" card and its two affordances.
    const target = MOCK_PROJECTS[0];
    await page.locator(`[role="button"][aria-label="Project: ${target.name}"]`).click();

    // 1. The dashboard closed and the nav item now carries the active project.
    await expect(page.locator('button[aria-label="Create new project"]')).toHaveCount(0);
    await expect(page.locator('nav button:has-text("Projects")')).toContainText(target.name);
    // 2. setActiveProject persisted it.
    expect(await page.evaluate(() => localStorage.getItem('rigrun:activeProjectId'))).toBe(target.id);

    // 3. Reopening shows the card as active, with the affordances that only
    //    exist when a project is selected.
    await openProjectDashboard(page);
    const active = page.locator(`[role="button"][aria-label="Project: ${target.name} (active)"]`);
    await expect(active).toBeVisible();
    await expect(page.locator('[aria-label*="(active)"]')).toHaveCount(1);
    await expect(page.locator('button:has-text("Clear Project Filter")')).toBeVisible();
    await expect(page.getByText(`Active: ${target.name}`)).toBeVisible();

    // Clicking the active card toggles it back off (and closes again).
    await active.click();
    expect(await page.evaluate(() => localStorage.getItem('rigrun:activeProjectId'))).not.toBe(
      target.id,
    );
    await openProjectDashboard(page);
    await expect(page.locator('[aria-label*="(active)"]')).toHaveCount(0);
  });

  test('the new-project button is visible, labelled, and opens the create dialog', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openProjectDashboard(page);

    const newProjectBtn = page.locator('button[aria-label="Create new project"]');
    await expect(newProjectBtn).toBeVisible();
    await expect(newProjectBtn).toContainText('New Project');
    // The dashed border was asserted before, inside a guard that never ran. It
    // is an inline style, so it is real and checkable — but what the button is
    // FOR is opening the dialog, so check that too.
    expect(
      await newProjectBtn.evaluate((el) => (el as HTMLElement).style.border),
    ).toContain('dashed');
    await newProjectBtn.click();
    await expect(page.locator('[role="dialog"][aria-label="Create new project"]')).toBeVisible();
  });

  test('a card exposes its actions menu with Settings, Archive and Delete', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await openProjectDashboard(page);

    // Was a test with no `expect` in it: it located `button[aria-label="Project
    // actions"]`, read the count into an unused variable, and ended on the
    // comment "Kebab buttons only appear on hover". They do — so hover, which
    // is the thing the old test declined to do and the reason it asserted
    // nothing.
    const card = page.locator(`[role="button"][aria-label="Project: ${MOCK_PROJECTS[0].name}"]`);
    await card.hover();
    const kebab = card.locator('button[aria-label="Project actions"]');
    await expect(kebab).toBeVisible();
    await kebab.click();

    // Commit fa7ca8f1 (Wave 77: inline armed-action confirmation) gave Archive
    // and Delete fixed accessible names ("Archive project" / "Delete project")
    // so the visible text can switch to "Confirm archive" / "Confirm delete".
    await expect(card.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Archive project', exact: true })).toContainText('Archive');
    await expect(card.getByRole('button', { name: 'Delete project', exact: true })).toContainText('Delete');
  });
});
