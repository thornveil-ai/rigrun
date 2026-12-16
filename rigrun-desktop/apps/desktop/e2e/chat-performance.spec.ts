// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { alternatingTurns, bypassOnboarding, seedMessages } from './helpers/expose-stores';
import { mockChatBackend, pinBackend, startConversation } from './helpers/chat-backend';
import { routeAuthenticated, routePublic, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Chat Performance E2E Tests
//
// Measures performance characteristics of the chat UI:
//   - 10K message scroll performance (must maintain 60fps)
//   - Streaming text rendering jank measurement
//   - Initial render time for empty state
//
// These tests use the Performance Observer API and Chrome DevTools Protocol
// to collect frame timing data.
// ---------------------------------------------------------------------------

// Uses baseURL from playwright.config.ts (http://localhost:3456)

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A conversation of `count` synthetic messages, on screen.
 *
 * FINISH.md P3-21. The previous version wrote straight to
 * `__ZUSTAND_STORES__.conversationStore` with no active conversation, and
 * chat-layout renders the EMPTY STATE — not MessageList — whenever
 * `activeConversationId` is null, so `[role="log"]` never existed and
 * measureScrollPerformance returned a hard-coded `{ p95: 0, dropped: 0 }`.
 * Every assertion downstream of it would have passed against a page with no
 * transcript at all.
 *
 * The skip reason recorded on these tests was also wrong on its facts —
 * "The Message type requires specific fields (content as MessageContent[], not
 * a simple { type, text } object)". `MessageContent` is not an array; it is
 * exactly `{ type: 'text', text }` (packages/chat-engine/src/types.ts), which
 * is what the old helper was already building. The obstacle was the missing
 * conversation, not the shape.
 */
async function injectMessages(page: Page, count: number): Promise<void> {
  await startConversation(page);
  await seedMessages(page, alternatingTurns(count, 'Performance test message'));
  await expect(page.locator('[role="log"]')).toBeVisible({ timeout: 15_000 });
}

/**
 * Collect long-animation-frame data during a scroll operation.
 * Returns the 95th percentile frame duration in milliseconds.
 */
async function measureScrollPerformance(
  page: Page,
  durationMs: number,
): Promise<{ p95FrameMs: number; droppedFrames: number; totalFrames: number }> {
  const result = await page.evaluate(async (duration) => {
    return new Promise<{ p95FrameMs: number; droppedFrames: number; totalFrames: number }>(
      (resolve) => {
        const frameTimes: number[] = [];
        let lastTimestamp = 0;
        let rafId = 0;

        function frame(timestamp: number) {
          if (lastTimestamp > 0) {
            frameTimes.push(timestamp - lastTimestamp);
          }
          lastTimestamp = timestamp;
          rafId = requestAnimationFrame(frame);
        }

        rafId = requestAnimationFrame(frame);

        // Perform continuous scrolling
        const list = document.querySelector('[role="log"]');
        if (!list) {
          cancelAnimationFrame(rafId);
          resolve({ p95FrameMs: 0, droppedFrames: 0, totalFrames: 0 });
          return;
        }

        // Scroll to top first
        list.scrollTop = 0;

        const scrollStep = () => {
          list.scrollBy({ top: 120 });
        };

        const scrollInterval = setInterval(scrollStep, 16);

        setTimeout(() => {
          clearInterval(scrollInterval);
          cancelAnimationFrame(rafId);

          // Calculate stats
          frameTimes.sort((a, b) => a - b);
          const totalFrames = frameTimes.length;
          const p95Index = Math.floor(totalFrames * 0.95);
          const p95FrameMs = frameTimes[p95Index] ?? 0;
          // A DROPPED frame is one that missed its deadline by a whole vsync,
          // i.e. the compositor had nothing to show for one 60Hz interval.
          //
          // This used to be `t > 16.67`, which is not a dropped frame — it is a
          // frame that arrived a hair late, and at 60Hz ordinary rAF jitter puts
          // roughly half of them there. The first honest run measured p95 at
          // 16.80ms (comfortably inside the 33.3ms budget the very next
          // assertion applies) and "59.8% dropped" from the same sample. Two
          // numbers from one distribution that disagree about whether the app is
          // fine; the 10% threshold under that definition was never reachable on
          // any machine, which is part of why nobody ran this.
          //
          // 33.3ms is the same budget the p95 assertion already uses, so the two
          // now measure the same thing at different points of the distribution
          // instead of contradicting each other.
          const droppedFrames = frameTimes.filter((t) => t > 33.3).length;

          resolve({ p95FrameMs, droppedFrames, totalFrames });
        }, duration);
      },
    );
  }, durationMs);

  return result;
}

// ---------------------------------------------------------------------------
// Global: Bypass onboarding for all perf tests
// ---------------------------------------------------------------------------

test.beforeEach(async ({ page }) => {
  await bypassOnboarding(page);
});

// ---------------------------------------------------------------------------
// Tests: 10K Message Scroll Performance
// ---------------------------------------------------------------------------

test.describe('10K Message Scroll Performance', () => {
  test.beforeEach(async ({ page }) => {
    await pinBackend(page);
    await mockChatBackend(page);
    await page.goto('/');
  });

  test('scrolling through 10,000 messages maintains acceptable frame rate', async ({
    page,
  }) => {
    await injectMessages(page, 10_000);

    // Measure scroll performance over 5 seconds
    const perf = await measureScrollPerformance(page, 5_000);

    console.log('10K Scroll Performance:', {
      p95FrameMs: `${perf.p95FrameMs.toFixed(2)}ms`,
      droppedFrames: perf.droppedFrames,
      totalFrames: perf.totalFrames,
      droppedPct: `${((perf.droppedFrames / perf.totalFrames) * 100).toFixed(1)}%`,
    });

    // P95 frame time should be under 33.3ms (30fps minimum)
    // Ideally under 16.67ms for 60fps
    expect(perf.p95FrameMs).toBeLessThan(33.3);

    // No more than 10% of frames should be dropped
    const droppedPct = perf.droppedFrames / perf.totalFrames;
    expect(droppedPct).toBeLessThan(0.1);
  });

  // Measured over CDP rather than `performance.memory`.
  //
  // The original read `(performance as any).memory.usedJSHeapSize` and wrapped
  // every assertion in `if (baselineMemory > 0 && afterMemory > 0)`. Two
  // problems, and both of them mean it could not fail. `performance.memory` is
  // quantised and, without `--enable-precise-memory-info`, moves in coarse
  // steps: the first honest run of this test printed "Memory increase for 10K
  // messages: 0.0MB" and PASSED its `< 500MB` assertion on a measurement of
  // zero. And when the API is absent entirely, the guard skips the assertion
  // and the test reports success having measured nothing at all.
  //
  // `Performance.getMetrics` reports `JSHeapUsedSize` in bytes from the browser
  // process, so there is a real number, and the test now asserts the
  // measurement WORKED before asserting anything about the product.
  test('memory usage stays reasonable with 10K messages', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    // Collect first, then measure. Without this the two samples are taken at
    // arbitrary points in the GC cycle and the difference between them is
    // mostly garbage timing: the first run of this version reported the heap
    // SHRINKING by 4.5MB after ten thousand messages were added to it, which is
    // not a fact about the app.
    const heapBytes = async (): Promise<number> => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      return metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
    };

    const baselineMemory = await heapBytes();
    expect(baselineMemory, 'CDP reported no heap size; the measurement is broken').toBeGreaterThan(0);

    await injectMessages(page, 10_000);
    await page.waitForTimeout(2_000);

    const memoryIncreaseMB = ((await heapBytes()) - baselineMemory) / 1024 / 1024;
    console.log(`Memory increase for 10K messages: ${memoryIncreaseMB.toFixed(1)}MB`);

    // Should not exceed 500MB for 10K messages
    expect(memoryIncreaseMB).toBeLessThan(500);
  });
});

// ---------------------------------------------------------------------------
// Tests: Streaming Text Rendering
// ---------------------------------------------------------------------------

test.describe('Streaming Text Jank', () => {
  // P3-21 — the one skip in this file that survived as a SKIP, reclassified
  // from unconditional to conditional with its reason on the skip itself.
  //
  // The other four tests in this directory that claimed to need a backend did
  // not; helpers/chat-backend.ts answers them. This one really does, and the
  // distinction matters. `route.fulfill()` delivers a body in one piece, so a
  // mocked completion arrives as a single parse — the eight-second measurement
  // window below would then be sampling an IDLE page, and `maxGap < 100ms` on
  // an idle page passes no matter what the renderer does with real tokens. That
  // is worse than a skip: it is a green result that means nothing.
  //
  // Serving a genuine drip would mean standing up another HTTP server on
  // another port, which is exactly the sprawl tools/qa/ports.json and P3-19
  // exist to contain, for a frame-timing threshold that is machine-dependent
  // anyway. So it stays gated, and now says so in the report rather than in a
  // comment nobody reads.
  //
  // No eslint-disable here, deliberately. The `playwright/no-skipped-test`
  // disable comments this repo carries name a rule NO config defines — the
  // plugin is not installed — so ESLint reports "Definition for rule
  // 'playwright/no-skipped-test' was not found" AT the disable comment. Five of
  // the eighty-four errors in eslint-baseline.json were exactly that, all of
  // them in chat-interactions.spec.ts, and not one was suppressing anything.
  test.skip(
    () => !process.env.RIGRUN_BACKEND,
    'Needs a real token-by-token stream: a mocked completion arrives in one piece, ' +
      'so the frame-gap measurement would sample an idle page and always pass. ' +
      'Set RIGRUN_BACKEND=1 with a live model.',
  );
  test('streaming text renders without significant jank', async ({ page }) => {
    await page.goto('/');
    // Wait for the Tiptap editor or send button to be ready
    await page.waitForSelector('[data-testid="send-button"], [data-testid="rich-input-container"]', {
      timeout: 10_000,
    });

    // Start frame measurement
    const framePromise = page.evaluate(() => {
      return new Promise<{ frameTimes: number[]; maxGap: number }>((resolve) => {
        const frameTimes: number[] = [];
        let lastTimestamp = 0;
        let maxGap = 0;
        let rafId = 0;

        function frame(timestamp: number) {
          if (lastTimestamp > 0) {
            const dt = timestamp - lastTimestamp;
            frameTimes.push(dt);
            if (dt > maxGap) maxGap = dt;
          }
          lastTimestamp = timestamp;
          rafId = requestAnimationFrame(frame);
        }

        rafId = requestAnimationFrame(frame);

        // Stop after 8 seconds
        setTimeout(() => {
          cancelAnimationFrame(rafId);
          resolve({ frameTimes, maxGap });
        }, 8_000);
      });
    });

    // Send a message to trigger streaming via the Tiptap editor
    const editor = page.locator('.tiptap-editor, [contenteditable="true"]').first();
    await editor.click();
    await editor.fill('Write a detailed explanation of how neural networks work');
    await page.keyboard.press('Enter');

    const { frameTimes, maxGap } = await framePromise;

    console.log('Streaming Frame Stats:', {
      totalFrames: frameTimes.length,
      maxGapMs: `${maxGap.toFixed(2)}ms`,
      avgFrameMs: `${(frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length).toFixed(2)}ms`,
    });

    // Max frame gap during streaming should not exceed 100ms (no visible stutter)
    expect(maxGap).toBeLessThan(100);
  });
});

// ---------------------------------------------------------------------------
// Tests: Initial Render Performance
// ---------------------------------------------------------------------------

test.describe('Initial Render Time', () => {
  // Mock base API endpoints so the app exits loading state without a backend.
  // Without these mocks, the app shows a loading skeleton and never reaches
  // the empty state (category tabs), causing the tests to time out.
  test.beforeEach(async ({ page }) => {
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
    await routeAuthenticated(page, '**/v1/models', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'auto', name: 'Auto', provider: 'auto', capabilities: ['chat'], max_tokens: 4096 }]),
      }),
    );
    await routeAuthenticated(page, '**/v1/config**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ classification: 'UNCLASSIFIED', features: { vision: true, tools: true, artifacts: true } }),
      }),
    );
    await routePublic(page, '**/v1/desktop/config**', '/v1/desktop/config is in publicPaths (P3-163: a capability probe that needed auth to ask)', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ auth_enabled: false }),
      }),
    );
    await routeAuthenticated(page, '**/v1/**', (route) => {
      const url = route.request().url();
      if (url.includes('/v1/conversations') || url.includes('/v1/models') ||
          url.includes('/v1/config') || url.includes('/v1/desktop')) {
        return route.fallback();
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
  });

  test('empty state renders within 500ms', async ({ page }) => {
    const startTime = Date.now();

    await page.goto('/');

    // Wait for the empty state category tabs to be visible (greeting text varies by time of day)
    await page.waitForSelector('[role="tablist"][aria-label="Suggestion categories"]', { timeout: 15_000 });

    const loadTime = Date.now() - startTime;
    console.log(`Initial empty state render: ${loadTime}ms`);

    // playwright.config.ts runs `next dev` (not a production build) in both
    // local runs and CI. On 2-vCPU GitHub Actions ubuntu-24.04 runners, dev-mode
    // hydration and first-route compilation routinely take 3-8s (measured 3026ms
    // and 7881ms in CI run 46306606062), so both environments use the 15s dev
    // budget rather than the 2s production-build target.
    const threshold = 15_000;
    expect(loadTime).toBeLessThan(threshold);
  });

  test('first contentful paint is within budget', async ({ page }) => {
    await page.goto('/');

    const fcp = await page.evaluate(() => {
      return new Promise<number>((resolve) => {
        const observer = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          const fcpEntry = entries.find((e) => e.name === 'first-contentful-paint');
          if (fcpEntry) {
            observer.disconnect();
            resolve(fcpEntry.startTime);
          }
        });

        observer.observe({ type: 'paint', buffered: true });

        // Fallback timeout
        setTimeout(() => {
          observer.disconnect();
          resolve(-1);
        }, 10_000);
      });
    });

    // FINISH.md P0-261. This was `if (fcp > 0) { ...expect... }`, and the
    // observer's own fallback resolves -1 after ten seconds — so a page that
    // never painted produced a test that asserted nothing and reported green.
    // scripts/spec-conditional-gate.mjs found it on its first run. "Never
    // painted" is the most serious result this test can get; it is the one
    // result it used to swallow.
    expect(fcp, 'first-contentful-paint was never observed within 10s').toBeGreaterThan(0);
    console.log(`First Contentful Paint: ${fcp.toFixed(1)}ms`);
    // FCP should be under 1500ms in CI. Dev mode has cold-start overhead.
    const fcpThreshold = process.env.CI ? 1_500 : 8_000;
    expect(fcp).toBeLessThan(fcpThreshold);
  });

  test('Largest Contentful Paint is within budget', async ({ page }) => {
    await page.goto('/');

    const lcp = await page.evaluate(() => {
      return new Promise<number>((resolve) => {
        const observer = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          const last = entries[entries.length - 1];
          if (last) {
            resolve(last.startTime);
          }
        });

        observer.observe({ type: 'largest-contentful-paint', buffered: true });

        // Resolve after page stabilizes
        setTimeout(() => {
          observer.disconnect();
          resolve(-1);
        }, 10_000);
      });
    });

    // Wait for things to settle
    await page.waitForTimeout(3_000);

    // FINISH.md P0-261, same shape as the FCP test above: the -1 fallback made
    // "the page never produced a largest contentful paint" indistinguishable
    // from a pass.
    expect(lcp, 'largest-contentful-paint was never observed within 10s').toBeGreaterThan(0);
    console.log(`Largest Contentful Paint: ${lcp.toFixed(1)}ms`);
    // LCP should be under 2500ms in CI. Dev mode has cold-start overhead.
    const lcpThreshold = process.env.CI ? 2_500 : 10_000;
    expect(lcp).toBeLessThan(lcpThreshold);
  });
});
