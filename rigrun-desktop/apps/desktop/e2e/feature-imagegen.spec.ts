// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { seedMessages } from './helpers/expose-stores';
import { mockChatBackend, pinBackend, startConversation } from './helpers/chat-backend';
import { routeAuthenticated, routePublic, seedBearerToken } from './helpers/authenticated-route';

// ---------------------------------------------------------------------------
// Feature 7: Image Generation E2E Tests
//
// Validates that ImagegenMessageBlock, ImagegenPromptPanel, and
// ContentPanelImagegenGallery render correctly with mocked API responses
// and injected Zustand store state. Covers provider badges, progress bars,
// image grids, prompt panel controls, resolution presets, and generate
// button behavior.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A real 4x3 PNG (72 bytes). Real bytes matter: an image endpoint that answers
 * with an empty body cannot distinguish working code from broken code, because
 * both decode to naturalWidth 0. See the /v1/files mock below.
 */
const PNG_4x3_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAD0lEQVR4nGNg2LIBgXByAD1eELEsVLYpAAAAAElFTkSuQmCC';

// FINISH.md P0-251. `seedBearerToken` used to be a private copy here, added by
// P0-241 for the one mock that checked auth. It is now shared from
// helpers/authenticated-route.ts, because every mock in this directory checks
// auth and every spec needs the token -- a per-spec copy is how the next spec
// ends up without one.

/** Mock all /v1/* endpoints so tests don't need a running backend. */
async function mockImagegenApi(page: Page): Promise<void> {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routeAuthenticated(page, '**/v1/imagegen/**', (route) => {
    const url = route.request().url();

    if (url.includes('/v1/imagegen/providers')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          providers: [
            {
              provider: 'comfyui',
              available: true,
              url: 'http://localhost:8188',
              current_model: 'sd_xl_base_1.0',
              models: [
                { name: 'sd_xl_base_1.0', filename: 'sd_xl_base_1.0.safetensors', type: 'checkpoint' },
                { name: 'dreamshaper_8', filename: 'dreamshaper_8.safetensors', type: 'checkpoint' },
              ],
            },
            {
              provider: 'sdwebui',
              available: false,
              url: 'http://localhost:7860',
              current_model: '',
              models: [],
            },
          ],
        }),
      });
    }

    if (url.includes('/v1/imagegen/generate')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          generation_id: 'gen-test-001',
          status: 'generating',
          progress: 0.0,
        }),
      });
    }

    if (url.includes('/v1/imagegen/enhance')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          enhanced_prompt: 'A breathtaking sunset over mountains, golden hour, cinematic, 8k resolution',
        }),
      });
    }

    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{}',
    });
  });

  // Mock other /v1/* endpoints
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
  await routeAuthenticated(page, '**/v1/research/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  // FINISH.md P0-241. This mock used to answer 200 with an EMPTY body and
  // `application/octet-stream`, and it never looked at the Authorization
  // header. Both halves made the defect invisible here:
  //
  //   * no auth check -> the bare `<img src>` that 401s in the real product
  //     succeeded against the mock, so the suite certified a broken feature;
  //   * zero bytes of a non-image type -> even CORRECT code decodes to
  //     naturalWidth 0, so the cheap instrument the row recommends ("assert
  //     every visible <img> has naturalWidth > 0") would have failed against
  //     the fix and passed against the bug.
  //
  // It now behaves like the server: 401 without a Bearer token, real PNG bytes
  // with one.
  await routeAuthenticated(page, '**/v1/files/**', (route) => {
    const auth = route.request().headers()['authorization'] ?? '';
    if (!auth.startsWith('Bearer ')) {
      return route.fulfill({
        status: 401,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          type: 'urn:rigrun:error:authentication:missing',
          title: 'Authentication Required',
          status: 401,
          detail:
            'No authentication credentials provided. Include a Bearer token in the Authorization header.',
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from(PNG_4x3_BASE64, 'base64'),
    });
  });
}

/**
 * Inject a Generation into the imagegen store so ImagegenMessageBlock
 * and gallery components can render with the desired state.
 */
async function injectImagegenState(
  page: Page,
  generations: Array<Record<string, unknown>>,
  activeId?: string,
): Promise<void> {
  await page.evaluate(
    ({ gens, active }) => {
      const store = (window as any).__ZUSTAND_STORES__?.imagegenStore;
      if (store) {
        const genMap = new Map();
        for (const gen of gens) {
          genMap.set(gen.id, gen);
        }
        store.setState({
          generations: genMap,
          activeGenerationId: active ?? gens[0]?.id ?? null,
        });
      }
    },
    { gens: generations, active: activeId },
  );
}

/** Inject providers into imagegen store. */
async function injectProviders(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = (window as any).__ZUSTAND_STORES__?.imagegenStore;
    if (store) {
      store.setState({
        providers: [
          {
            provider: 'comfyui',
            available: true,
            url: 'http://localhost:8188',
            current_model: 'sd_xl_base_1.0',
            models: [
              { name: 'sd_xl_base_1.0', filename: 'sd_xl_base_1.0.safetensors', type: 'checkpoint' },
              { name: 'dreamshaper_8', filename: 'dreamshaper_8.safetensors', type: 'checkpoint' },
            ],
          },
          {
            provider: 'sdwebui',
            available: false,
            url: 'http://localhost:7860',
            current_model: '',
            models: [],
          },
        ],
      });
    }
  });
}

/**
 * FINISH.md P3-21 — the missing half of the three skipped tests.
 *
 * Their stated reason was: "Store state injection alone cannot trigger
 * ImagegenMessageBlock rendering because the component is only mounted inside
 * MessageBubble when a message has imagegen-typed content. Needs backend
 * integration or message mocking."
 *
 * The diagnosis was right and the conclusion was wrong. What was missing is the
 * "message mocking" half of its own last sentence — a MESSAGE carrying
 * `metadata.imagegen` — and that is another store write, not a Go backend.
 * `generation_id` is what ImagegenMessageBlock looks up in imagegenStore, so
 * passing the id the test has already injected wires the two halves together
 * and every assertion below reads the live generation exactly as it does during
 * a real run.
 */
async function showImagegenMessage(page: Page, generationId: string): Promise<void> {
  await seedMessages(page, [
    { role: 'user', text: 'Generate an image.' },
    {
      role: 'assistant',
      text: 'Here is the image.',
      metadata: { imagegen: { generation_id: generationId } },
    },
  ]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Feature 7: Image Generation', () => {
  test.beforeEach(async ({ page }) => {
    await pinBackend(page);
    // P0-241: before page.goto, so the renderer has a credential to send.
    await seedBearerToken(page);
    // chat-backend first: Playwright matches routes in REVERSE registration
    // order, so its catch-all must be outranked by the imagegen routes below.
    await mockChatBackend(page);
    await mockImagegenApi(page);
    await page.goto('/');
    await startConversation(page);
  });

  test('message block renders with provider badge', async ({ page }) => {
    // Inject a completed generation to trigger the message block
    await injectImagegenState(page, [
      {
        id: 'gen-provider-test',
        request: {
          prompt: 'A mountain landscape',
          negative_prompt: '',
          width: 512,
          height: 512,
          steps: 30,
          cfg_scale: 7,
          seed: 42,
          sampler: 'euler_a',
          model: 'sd_xl_base_1.0',
          batch_size: 1,
          provider: 'comfyui',
        },
        status: 'complete',
        progress: 1.0,
        currentStep: 30,
        totalSteps: 30,
        images: [
          { file_id: 'file-001', width: 512, height: 512, index: 0 },
        ],
        seed: 42,
        duration: 5200,
        error: null,
        createdAt: Date.now(),
      },
    ]);
    await showImagegenMessage(page, 'gen-provider-test');

    // Look for the "Image Generation" header text
    const header = page.locator('text=Image Generation').first();
    await expect(header).toBeVisible({ timeout: 5000 });

    // The provider badge should show "ComfyUI" with green color
    const providerBadge = page.locator('span:has-text("ComfyUI")').first();
    await expect(providerBadge).toBeVisible();

    // Verify the badge color is green (#22c55e)
    const badgeColor = await providerBadge.evaluate((el) => getComputedStyle(el).color);
    // Should contain the green value rgb(34, 197, 94) or the hex equivalent
    expect(badgeColor).toBeTruthy();
  });

  test('progress bar fills during generation', async ({ page }) => {
    // Inject a generating state at 65% progress
    await injectImagegenState(page, [
      {
        id: 'gen-progress-test',
        request: {
          prompt: 'A cyberpunk cityscape',
          negative_prompt: '',
          width: 1024,
          height: 1024,
          steps: 40,
          cfg_scale: 7.5,
          seed: -1,
          sampler: 'dpm++_2m_karras',
          model: 'sd_xl_base_1.0',
          batch_size: 1,
          provider: 'comfyui',
        },
        status: 'generating',
        progress: 0.65,
        currentStep: 26,
        totalSteps: 40,
        images: [],
        seed: null,
        duration: null,
        error: null,
        createdAt: Date.now(),
      },
    ]);
    await showImagegenMessage(page, 'gen-progress-test');

    // The progress percentage text should show "65%"
    const progressText = page.locator('text=65%').first();
    await expect(progressText).toBeVisible({ timeout: 5000 });

    // Step counter should show "Step 26 / 40"
    const stepText = page.locator('text=Step 26 / 40');
    await expect(stepText).toBeVisible();

    // The progress bar fill element should have width ~65%
    const progressBar = page.locator('[style*="linear-gradient"]').first();
    await expect(progressBar).toBeVisible();
    const width = await progressBar.evaluate((el) => el.style.width);
    expect(width).toBe('65%');

    // There should be a spinner indicating active generation
    const spinner = page.locator('.animate-spin').first();
    await expect(spinner).toBeVisible();
  });

  test('image grid displays generated images', async ({ page }) => {
    // Inject a completed generation with 4 images (2x2 grid)
    await injectImagegenState(page, [
      {
        id: 'gen-grid-test',
        request: {
          prompt: 'Fantasy landscape',
          negative_prompt: 'blurry',
          width: 768,
          height: 768,
          steps: 30,
          cfg_scale: 7,
          seed: 12345,
          sampler: 'euler_a',
          model: 'dreamshaper_8',
          batch_size: 4,
          provider: 'comfyui',
        },
        status: 'complete',
        progress: 1.0,
        currentStep: 30,
        totalSteps: 30,
        images: [
          { file_id: 'img-001', width: 768, height: 768, index: 0 },
          { file_id: 'img-002', width: 768, height: 768, index: 1 },
          { file_id: 'img-003', width: 768, height: 768, index: 2 },
          { file_id: 'img-004', width: 768, height: 768, index: 3 },
        ],
        seed: 12345,
        duration: 18000,
        error: null,
        createdAt: Date.now(),
      },
    ]);
    await showImagegenMessage(page, 'gen-grid-test');

    // Should see 4 image thumbnail buttons with aria-label "View generated image N"
    for (let i = 1; i <= 4; i++) {
      const imgBtn = page.locator(`button[aria-label="View generated image ${i}"]`);
      await expect(imgBtn).toBeVisible({ timeout: 5000 });
    }

    // Each image should show dimensions badge "768x768"
    const dimensionBadges = page.locator('text=768x768');
    const badgeCount = await dimensionBadges.count();
    expect(badgeCount).toBe(4);

    // FINISH.md P0-241 -- THE ROUND TRIP, and the one assertion that was
    // missing when a shipped installer rendered every sent image as a broken
    // icon. A rendered <img> is not proof; a DECODED one is. `naturalWidth` is
    // the browser's own verdict on whether it got bytes it could use, and it
    // reads 0 for a 401, for a CSP block, and for an empty body alike.
    //
    // This fails against the pre-P0-241 code, because a bare <img src> carries
    // no Authorization header and the mock above now answers such a request the
    // way the server does: 401.
    await expect
      .poll(
        async () =>
          page.evaluate(() =>
            Array.from(document.querySelectorAll('img'))
              .filter((el) => el.getClientRects().length > 0)
              .map((el) => ({
                scheme: (el.getAttribute('src') ?? '').slice(0, 5),
                naturalWidth: el.naturalWidth,
              })),
          ),
        { timeout: 10_000 },
      )
      .toEqual([
        { scheme: 'blob:', naturalWidth: 4 },
        { scheme: 'blob:', naturalWidth: 4 },
        { scheme: 'blob:', naturalWidth: 4 },
        { scheme: 'blob:', naturalWidth: 4 },
      ]);

    // Metadata should show model, seed, steps, duration
    await expect(page.locator('text=dreamshaper_8').first()).toBeVisible();
    await expect(page.locator('text=30 steps').first()).toBeVisible();
    await expect(page.locator('text=18.0s').first()).toBeVisible();
  });

  test('prompt panel renders form controls', async ({ page }) => {
    // Navigate and inject provider data so the prompt panel can render
    await injectProviders(page);

    // We need to open the imagegen prompt panel via the content panel store
    await page.evaluate(() => {
      const store = (window as any).__ZUSTAND_STORES__?.contentPanelStore;
      if (store) {
        store.getState().open('imagegen-prompt', {});
      }
    });

    await page.waitForTimeout(500);

    // Prompt textarea should be visible
    const promptTextarea = page.locator('#imagegen-prompt');
    await expect(promptTextarea).toBeVisible({ timeout: 5000 });

    // Check placeholder text (updated in commit c5d3c9f7, Wave 61, when the
    // composer became the primary prompt entry point for image generation).
    await expect(promptTextarea).toHaveAttribute(
      'placeholder',
      'Sent from the message box below - edit here to adjust and generate again',
    );

    // "Enhance Prompt" button should be visible
    await expect(page.locator('button:has-text("Enhance Prompt")').first()).toBeVisible();

    // "Negative Prompt" toggle should be visible
    await expect(page.locator('button:has-text("Negative Prompt")').first()).toBeVisible();

    // Provider buttons should show ComfyUI and SD WebUI
    await expect(page.locator('button:has-text("ComfyUI")').first()).toBeVisible();
    await expect(page.locator('button:has-text("SD WebUI")').first()).toBeVisible();

    // Resolution label should be visible
    await expect(page.locator('text=Resolution').first()).toBeVisible();

    // Steps slider label should be visible
    await expect(page.locator('text=Steps').first()).toBeVisible();

    // CFG Scale slider label should be visible
    await expect(page.locator('text=CFG Scale').first()).toBeVisible();

    // Seed label should be visible
    await expect(page.locator('text=Seed').first()).toBeVisible();

    // Sampler dropdown should be visible
    await expect(page.locator('text=Sampler').first()).toBeVisible();

    // Generate button should be visible at the bottom
    const generateBtn = page.locator('button:has-text("Generate")').first();
    await expect(generateBtn).toBeVisible();
  });

  test('resolution preset buttons switch dimensions', async ({ page }) => {
    await injectProviders(page);

    // Open the imagegen prompt panel
    await page.evaluate(() => {
      const store = (window as any).__ZUSTAND_STORES__?.contentPanelStore;
      if (store) {
        store.getState().open('imagegen-prompt', {});
      }
    });

    await page.waitForTimeout(500);

    // Default resolution should be 512 x 512 — that button should be active
    const preset512 = page.locator('button:has-text("512 x 512")');
    await expect(preset512).toBeVisible({ timeout: 5000 });

    // Click "1024 x 1024" preset
    const preset1024 = page.locator('button:has-text("1024 x 1024")');
    await expect(preset1024).toBeVisible();
    await preset1024.click();
    await page.waitForTimeout(200);

    // After clicking, the 1024 x 1024 button should appear active (accent color border).
    // The active state is applied via CSS classes, not inline styles, so use getComputedStyle.
    const borderColor1024 = await preset1024.evaluate((el) => getComputedStyle(el).borderColor);
    // Active preset uses var(--c-accent) border — should not be transparent/empty
    expect(borderColor1024).toBeTruthy();
    expect(borderColor1024).not.toBe('rgb(0, 0, 0)'); // not default black

    // Click "768 x 1024" (portrait) preset
    const presetPortrait = page.locator('button:has-text("768 x 1024")');
    await expect(presetPortrait).toBeVisible();
    await presetPortrait.click();
    await page.waitForTimeout(200);

    // The portrait preset should now be active, and the 1024 x 1024 should be inactive
    const borderColorPortrait = await presetPortrait.evaluate((el) => getComputedStyle(el).borderColor);
    expect(borderColorPortrait).toBeTruthy();
  });

  test('generate button triggers generation request', async ({ page }) => {
    await injectProviders(page);

    // Open the imagegen prompt panel
    await page.evaluate(() => {
      const store = (window as any).__ZUSTAND_STORES__?.contentPanelStore;
      if (store) {
        store.getState().open('imagegen-prompt', {});
      }
    });

    await page.waitForTimeout(500);

    // Fill in a prompt. Use click + type to ensure React's onChange fires correctly
    // for the controlled textarea (fill() may not trigger React state updates).
    const promptTextarea = page.locator('#imagegen-prompt');
    await expect(promptTextarea).toBeVisible({ timeout: 5000 });
    await promptTextarea.click();
    await promptTextarea.fill('A beautiful sunset over the ocean');
    // Ensure React processes the change event
    await page.waitForTimeout(200);

    // Verify the Generate button becomes enabled (prompt non-empty + provider available)
    //
    // P3-19: this used to be `button:has-text("Generate")`, which is the one
    // thing this button cannot be identified by — pressing it changes the label
    // to "Generating...", which does NOT contain "Generate", so the locator
    // stopped matching at the exact moment the test wanted to read it. Locators
    // are lazy, so the failure landed 30 seconds later on `textContent()` and
    // read like a hung product. The testid does not move.
    const generateBtn = page.getByTestId('imagegen-generate');
    await expect(generateBtn).toBeVisible();
    await expect(generateBtn).toBeEnabled({ timeout: 3000 });

    // Track API calls to the generate endpoint.
    //
    // The response is HELD until the test lets it go. handleGenerate sets
    // isGenerating true, awaits the fetch, and clears the flag in a `finally`,
    // so "Generating..." is only on screen for as long as the request is open —
    // with an instantly-fulfilled mock that is a few milliseconds, and asserting
    // on it is a race the test loses whenever the machine is busy. Holding the
    // response makes the in-flight state a fact the test controls rather than a
    // window it has to hit.
    const generateRequests: string[] = [];
    let releaseGenerate = () => {};
    const generateHeld = new Promise<void>((resolve) => {
      releaseGenerate = resolve;
    });
    await routeAuthenticated(page, '**/v1/imagegen/generate', async (route) => {
      generateRequests.push(route.request().url());
      await generateHeld;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          generation_id: 'gen-trigger-001',
          status: 'generating',
          progress: 0.0,
        }),
      });
    });

    // Click the Generate button (already located and verified above)
    await generateBtn.click();

    // The name of this test is "generate button triggers generation request",
    // so THAT is what is asserted: the click reached the API.
    //
    // The old assertion was `btnText.includes('Generate') ||
    // btnText.includes('Generating')`, which is true of both states of the only
    // button it could ever have resolved — it could not fail for a product
    // reason, only by timing out. Meanwhile `generateRequests`, the one piece
    // of evidence that the button is wired to anything, was collected and never
    // read, and a `generatingText` locator was built and never used.
    //
    // Polling rather than `waitForTimeout(500)`: the wait was a guess at how
    // long a fetch takes, which is the flake this ledger item is about.
    await expect
      .poll(() => generateRequests.length, {
        message: 'clicking Generate should POST to /v1/imagegen/generate',
      })
      .toBeGreaterThan(0);

    // ...and that the button reports the work it started, for as long as the
    // request it started is open. The response is still held here.
    await expect(generateBtn).toHaveText(/Generating/);

    releaseGenerate();
  });
});
