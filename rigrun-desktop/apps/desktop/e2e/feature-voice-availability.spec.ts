// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-13 — the recoverable part of
// features/chat/components/__tests__/voice-input.spec.ts.
//
// Three Playwright blocks in a directory no runner collects. All three failed
// on their first ever execution (no onboarding bypass). Of the three:
//
//   "voice button renders when whisper is available"  -> already driven, with
//     the same seeded /health response, by helpers/surfaces.ts ('voice'
//     surface), which goes further and records + asserts the waveform. Not
//     duplicated here.
//   "voice button hidden when whisper is unavailable" -> KEPT. This is the
//     negative branch of `{voiceAvailable && <VoiceInputButton/>}` and nothing
//     else in the repo asserts it. It is also the branch every real backend on
//     this workstation actually takes, so a regression that showed a dead
//     microphone to every user would have shipped unnoticed.
//   "transcription text is inserted into message textarea" -> DELETED. It set
//     the textarea's value from `page.evaluate` using the native value setter
//     and then asserted the textarea held that value. It never invoked the
//     transcription path, never called the component, and could not fail
//     unless the DOM itself broke. Its own comment admitted the limitation.
//
// The third test below is new and is the reason the second one means anything:
// asserting an element is absent passes just as well when the app never
// rendered, so this pins the positive control — same page, same wait, whisper
// enabled, button present.

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding } from './helpers/expose-stores';
import { routePublic, seedBearerToken } from './helpers/authenticated-route';

const MIC = '[data-testid="voice-input-button"]';

/**
 * The health body a real backend sends, and ONLY that.
 *
 * P3-16: this used to seed `{ status: 'enabled'|'disabled', enabled }` — both
 * spellings in one payload — back when `checkWhisperAvailable` accepted either.
 * Both halves of that are now gone. A fixture carrying a field no server sends
 * is not a fixture, it is a second implementation of the client's bug: the spec
 * passed identically whether the client read the right field or the wrong one,
 * so the assertion below could not have caught the defect it sits next to.
 *
 * When transcription is off the server omits the key entirely (the handler's
 * field is a pointer with omitempty), so that is what "off" looks like here.
 */
async function seedWhisper(page: Page, enabled: boolean) {
  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routePublic(page, '**/v1/health', '/health is in publicPaths (auth_middleware.go:49)', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'ok',
        ...(enabled ? { whisper: { status: 'enabled', model: 'base.en', mode: 'local' } } : {}),
      }),
    });
  });
}

/**
 * The mic sits inside RichInputContainer, so waiting for the container is the
 * honest "the input has rendered, now look" signal. Without it, a hidden-mic
 * assertion would pass against a blank page.
 */
async function openChat(page: Page, timeout = 20_000) {
  await page.waitForSelector('[data-testid="rich-input-container"]', { timeout });
  await expect(page.locator('[data-testid="send-button"]')).toBeVisible({ timeout });
}

test.describe('Feature: Voice input availability', () => {
  test('the microphone is absent when the backend reports Whisper off', async ({ page }) => {
    await bypassOnboarding(page);
    await seedWhisper(page, false);
    await page.goto('/');
    await openChat(page);

    await expect(page.locator(MIC)).toHaveCount(0);
  });

  test('the microphone is present when the backend reports Whisper on', async ({ page }) => {
    await bypassOnboarding(page);
    await seedWhisper(page, true);
    await page.goto('/');
    await openChat(page);

    const mic = page.locator(MIC);
    await expect(mic).toBeVisible();
    await expect(mic).toHaveAttribute('aria-label', 'Start voice recording');
  });

  test('says so when it could not find out, instead of hiding the control', async ({ page }) => {
    // apiFetch burns 1s + 2s + 4s of retry backoff before a GET is allowed to
    // fail, and that is before the page has even loaded. The default 30s test
    // budget covers it on an idle machine and does not under a parallel run,
    // which is a property of the retry policy rather than a flake.
    test.setTimeout(120_000);

    // P3-16, and the reason the two tests above are now worth something. A
    // health request that fails is an UNKNOWN, and the original defect survived
    // for the life of the feature because an unknown and a "no" rendered
    // identically: nothing. A user with a working Whisper backend and a flaky
    // health call saw exactly what a user with no Whisper at all saw.
    await bypassOnboarding(page);
    await routePublic(page, '**/v1/health', '/health is in publicPaths (auth_middleware.go:49)', (route) => route.abort('failed'));
    await page.goto('/');
    // A generous shell wait, because this is the one test where /health never
    // answers: everything in the app that polls it now spends 1s + 2s + 4s of
    // apiFetch backoff per call before failing, and under a parallel run
    // against one dev server that pushes first paint well past the 20s the
    // other two tests need.
    await openChat(page, 45_000);

    await expect(page.locator(MIC)).toHaveCount(0);
    // apiFetch retries a GET three times with 1s/2s/4s backoff before it gives
    // up, so the unknown state cannot appear inside the default 5s expect
    // window. Waiting past the backoff is the honest budget, not a flake guard.
    await expect(page.locator('[data-testid="voice-status-unknown"]')).toBeVisible({ timeout: 20_000 });
  });
});
