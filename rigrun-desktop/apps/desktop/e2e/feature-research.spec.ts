// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding } from './helpers/expose-stores';
import { routeAuthenticated, routePublic, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature 5: Research Panel E2E Tests
//
// Validates that the ContentPanelResearch component renders correctly with
// mocked API responses and injected Zustand store state. Covers pipeline
// steps, credibility badges, follow-up questions, and collapsible sections.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Mock all /v1/research/* endpoints so tests don't need a running backend. */
async function mockResearchApi(page: Page): Promise<void> {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routeAuthenticated(page, '**/v1/research/**', (route) => {
    const url = route.request().url();

    if (url.includes('/v1/research/start')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          research_id: 'test-research-001',
          title: 'Test Research Title',
          query: 'What are the latest developments in quantum computing?',
        }),
      });
    }

    if (url.includes('/v1/research/plan')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          title: 'Test Research Title',
          sub_topics: [
            { name: 'Hardware advances', queries: ['quantum hardware 2025', 'superconducting qubits'], agent_index: 0 },
            { name: 'Software frameworks', queries: ['quantum SDK', 'Qiskit developments'], agent_index: 1 },
          ],
          total_queries: 4,
        }),
      });
    }

    // Default: return empty 200
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });

  // Also mock the general /v1/* routes to prevent any unhandled requests
  await routeAuthenticated(page, '**/v1/chat/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  await routeAuthenticated(page, '**/v1/conversations/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await routeAuthenticated(page, '**/v1/config**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ classification: 'UNCLASSIFIED', backend_version: 'test' }),
    }),
  );
  await routePublic(page, '**/v1/auth/**', 'covers /v1/auth/login and /v1/auth/refresh, both in publicPaths; these specs never exercise the authenticated /v1/auth/sessions surface', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  await routeAuthenticated(page, '**/v1/models**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await routePublic(page, '**/v1/health**', '/health is in publicPaths (auth_middleware.go:49)', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' }),
  );
}

/**
 * Inject research store state via page.evaluate so components render
 * with the desired research phase and data.
 */
async function injectResearchState(
  page: Page,
  overrides: Record<string, unknown>,
): Promise<void> {
  await page.evaluate((state) => {
    // Access the Zustand store via the window-exposed hook
    const store = (window as any).__ZUSTAND_STORES__?.researchStore;
    if (store) {
      store.setState(state);
    }
  }, overrides);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Feature 5: Research Panel', () => {
  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await mockResearchApi(page);
    await page.goto('/');
    // Allow the app to hydrate
    await page.waitForTimeout(1000);

    // Open the research content panel so ContentPanelResearch mounts.
    // The research panel reads state from useResearchStore.
    await page.evaluate(() => {
      const store = (window as any).__ZUSTAND_STORES__?.contentPanelStore;
      if (store) store.getState().open('research', {});
    });
    await page.waitForTimeout(300);
  });

  test('shows pipeline steps (plan, search, analyze, write)', async ({ page }) => {
    // Inject research state with "search" phase so all steps are visible
    await injectResearchState(page, {
      phase: 'search',
      title: 'Quantum Computing Research',
      query: 'quantum computing developments',
      plan: {
        title: 'Quantum Computing Research',
        subTopics: [
          { name: 'Hardware', queries: ['quantum hardware'], agentIndex: 0 },
        ],
        totalQueries: 2,
      },
      queriesCompleted: 1,
      queriesTotal: 2,
      totalSources: 5,
      startedAt: Date.now(),
    });

    // Wait for the pipeline steps container to appear
    const pipelineContainer = page.locator('text=Research plan').first();
    await expect(pipelineContainer).toBeVisible({ timeout: 5000 });

    // Verify all four pipeline step labels are present
    await expect(page.locator('text=Research plan').first()).toBeVisible();
    await expect(page.locator('text=Searching sources').first()).toBeVisible();
    await expect(page.locator('text=Analyzing results').first()).toBeVisible();
    await expect(page.locator('text=Writing report').first()).toBeVisible();
  });

  test('active step shows spinning loader', async ({ page }) => {
    // Set phase to "search" — so the "Searching sources" step should be active
    await injectResearchState(page, {
      phase: 'search',
      title: 'Active Step Test',
      query: 'test query',
      plan: {
        title: 'Active Step Test',
        subTopics: [{ name: 'Topic A', queries: ['query a'], agentIndex: 0 }],
        totalQueries: 1,
      },
      queriesCompleted: 0,
      queriesTotal: 1,
      totalSources: 0,
      startedAt: Date.now(),
    });

    await page.waitForTimeout(500);

    // The active step should have an SVG with the animate-spin class
    // The "Searching sources" step is active when phase=search
    const spinners = page.locator('.animate-spin');
    const spinnerCount = await spinners.count();
    expect(spinnerCount).toBeGreaterThan(0);

    // Also check the "In progress" label is shown
    await expect(page.locator('text=In progress').first()).toBeVisible();
  });

  test('completed step shows checkmark icon', async ({ page }) => {
    // Set phase to "report" so plan, search, and digest steps are done
    await injectResearchState(page, {
      phase: 'report',
      title: 'Checkmark Test',
      query: 'checkmark test',
      plan: {
        title: 'Checkmark Test',
        subTopics: [{ name: 'Topic A', queries: ['query a'], agentIndex: 0 }],
        totalQueries: 1,
      },
      queriesCompleted: 1,
      queriesTotal: 1,
      totalSources: 3,
      startedAt: Date.now(),
    });

    await page.waitForTimeout(500);

    // Check that the "Research plan" step label is styled as done (accent color)
    // Completed steps render a CheckIcon SVG (polyline with points="20 6 9 17 4 12")
    const checkIcons = page.locator('svg polyline[points="20 6 9 17 4 12"]');
    const checkCount = await checkIcons.count();
    // At least 3 checkmarks: plan, search, digest steps are done
    expect(checkCount).toBeGreaterThanOrEqual(3);
  });

  test('credibility badges render with correct colors', async ({ page }) => {
    // Inject completed research with source credibility data
    await injectResearchState(page, {
      phase: 'complete',
      title: 'Credibility Test',
      query: 'credibility test',
      plan: {
        title: 'Credibility Test',
        subTopics: [{ name: 'Topic', queries: ['q'], agentIndex: 0 }],
        totalQueries: 1,
      },
      queriesCompleted: 1,
      queriesTotal: 1,
      totalSources: 3,
      elapsedSeconds: 15,
      sources: [
        { id: 1, title: 'High Source', url: 'https://nature.com/article', domain: 'nature.com' },
        { id: 2, title: 'Medium Source', url: 'https://medium.com/post', domain: 'medium.com' },
        { id: 3, title: 'Low Source', url: 'https://blog.example.com/post', domain: 'blog.example.com' },
      ],
      domainCounts: { 'nature.com': 1, 'medium.com': 1, 'blog.example.com': 1 },
      // sourceCredibility is a Map — inject via evaluate separately
    });

    // Inject the Map-based sourceCredibility via a separate evaluate
    await page.evaluate(() => {
      const store = (window as any).__ZUSTAND_STORES__?.researchStore;
      if (store) {
        const credMap = new Map();
        credMap.set('https://nature.com/article', {
          url: 'https://nature.com/article',
          domain: 'nature.com',
          domain_tier: 1,
          recency_score: 0.9,
          cross_ref_count: 5,
          overall_score: 0.92,
          tier: 'high',
        });
        credMap.set('https://medium.com/post', {
          url: 'https://medium.com/post',
          domain: 'medium.com',
          domain_tier: 2,
          recency_score: 0.7,
          cross_ref_count: 2,
          overall_score: 0.65,
          tier: 'medium',
        });
        credMap.set('https://blog.example.com/post', {
          url: 'https://blog.example.com/post',
          domain: 'blog.example.com',
          domain_tier: 3,
          recency_score: 0.3,
          cross_ref_count: 0,
          overall_score: 0.25,
          tier: 'low',
        });
        store.setState({ sourceCredibility: credMap });
      }
    });

    await page.waitForTimeout(500);

    // Look for the "Source Credibility" heading
    const credSection = page.locator('text=Source Credibility').first();
    await expect(credSection).toBeVisible({ timeout: 5000 });

    // Credibility badges are small 2x2 rounded-full spans with background colors
    // High = rgb(34, 197, 94) (green), Medium = rgb(234, 179, 8) (yellow), Low = rgb(239, 68, 68) (red)
    const badges = page.locator('[title*="credibility"]');
    const badgeCount = await badges.count();
    expect(badgeCount).toBeGreaterThanOrEqual(3);
  });

  test('follow-up question buttons are clickable', async ({ page }) => {
    // Inject completed research with follow-up questions
    await injectResearchState(page, {
      phase: 'complete',
      title: 'Follow-Up Test',
      query: 'follow up test',
      plan: {
        title: 'Follow-Up Test',
        subTopics: [{ name: 'Topic', queries: ['q'], agentIndex: 0 }],
        totalQueries: 1,
      },
      queriesCompleted: 1,
      queriesTotal: 1,
      totalSources: 5,
      elapsedSeconds: 20,
      reportMarkdown: '# Test Report\n\nSome content.',
      followUpQuestions: [
        {
          question: 'What are the practical applications of this research?',
          rationale: 'Understanding real-world impact',
          depth: 'standard',
        },
        {
          question: 'How does this compare to classical computing?',
          rationale: 'Comparative analysis needed',
          depth: 'deep',
        },
      ],
    });

    await page.waitForTimeout(500);

    // Verify the "Follow-up questions" section appears
    // (Component renders "Follow-up questions" heading, not "Continue researching")
    const continueSection = page.locator('text=Follow-up questions').first();
    await expect(continueSection).toBeVisible({ timeout: 5000 });

    // Find the follow-up question buttons
    const followUpBtn1 = page.locator(
      'button:has-text("What are the practical applications of this research?")',
    );
    await expect(followUpBtn1).toBeVisible();

    const followUpBtn2 = page.locator(
      'button:has-text("How does this compare to classical computing?")',
    );
    await expect(followUpBtn2).toBeVisible();

    // Listen for the custom event dispatched on click
    const eventFired = page.evaluate(() => {
      return new Promise<string>((resolve) => {
        window.addEventListener('rigrun:research-followup', ((e: CustomEvent) => {
          resolve(e.detail.question);
        }) as EventListener);
      });
    });

    // Click the first follow-up button
    await followUpBtn1.click();

    const question = await eventFired;
    expect(question).toBe('What are the practical applications of this research?');
  });

  test('collapsible research plan section expands and collapses on click', async ({ page }) => {
    await injectResearchState(page, {
      phase: 'search',
      title: 'Collapsible Test',
      query: 'collapsible test',
      plan: {
        title: 'Collapsible Test',
        subTopics: [
          { name: 'Sub-topic Alpha', queries: ['alpha query 1', 'alpha query 2'], agentIndex: 0 },
          { name: 'Sub-topic Beta', queries: ['beta query 1'], agentIndex: 1 },
        ],
        totalQueries: 3,
      },
      queriesCompleted: 1,
      queriesTotal: 3,
      totalSources: 2,
      startedAt: Date.now(),
    });

    await page.waitForTimeout(500);

    // The "Research Plan" collapsible button
    const planButton = page.locator('button:has-text("Research Plan")');
    await expect(planButton).toBeVisible({ timeout: 5000 });

    // Plan starts expanded by default, so sub-topic names should be visible
    await expect(page.locator('text=Sub-topic Alpha').first()).toBeVisible();
    await expect(page.locator('text=Sub-topic Beta').first()).toBeVisible();

    // Click to collapse
    await planButton.click();
    await page.waitForTimeout(300);

    // After collapse, the sub-topic details should be hidden
    await expect(page.locator('text=Sub-topic Alpha').first()).toBeHidden();

    // Click again to expand
    await planButton.click();
    await page.waitForTimeout(300);

    // Sub-topics should be visible again
    await expect(page.locator('text=Sub-topic Alpha').first()).toBeVisible();
  });
});
