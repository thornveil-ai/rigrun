// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-20 — a malformed backend response must not take the app down.
//
// THE DEFECT
// ----------
// `POST /api/v1/conversations/{id}/messages` returns the persisted message, and
// conversationStore swaps it into `messages` verbatim — `apiFetch` ends in
// `return res.json() as Promise<T>`, a cast, so nothing between the socket and
// the store ever looks at what arrived. Every consumer downstream then reads
// `m.content.type` unguarded: the history filter in useSendMessage, the group
// splitter in message-grouping.ts, the bubble itself. One response without a
// `content` field and the nearest of those throws.
//
// message-list.tsx wraps each ROW in an ErrorBoundary, so a bad bubble is
// contained. message-grouping.ts runs OUTSIDE that boundary, in the list's own
// render, so the throw travels to the app-level boundary in src/app/page.tsx
// and the user gets a full-window "Something went wrong" with a Reload button
// where their application used to be. A partial response from a local model, a
// proxy that truncates, or a dropped connection is enough.
//
// WHAT THIS ASSERTS, AND WHY IT IS NOT "SWALLOW IT"
// -------------------------------------------------
// Degrading the message is not the same as hiding it. An empty bubble is how a
// broken backend looks healthy, and the next person to debug it has nothing to
// go on. So this spec asserts BOTH halves:
//
//   1. the application is still there — composer, sidebar, no app-level
//      "Something went wrong";
//   2. the failure is on screen and legible, in the slot the message would
//      have occupied, naming the response as malformed.
//
// Assertion 2 is the one that fails if someone "fixes" this with `?.` and a
// default, which is exactly the fix this item is not asking for.
import { test, expect } from '@playwright/test';
import { mockChatBackend, pinBackend } from './helpers/chat-backend';

/** The composer is the cheapest proof the shell is still mounted. */
const COMPOSER = '[contenteditable="true"]';

/** The app-level fallback in src/app/page.tsx, verbatim. */
const APP_CRASH = 'Something went wrong';

/** The wording a degraded message is required to carry. */
const DEGRADED = /malformed|could not be read/i;

async function type(page: import('@playwright/test').Page, text: string) {
  const editor = page.locator(COMPOSER).first();
  await editor.click();
  await editor.fill(text);
  await page.keyboard.press('Enter');
}

/**
 * Wait until the turn has resolved into ONE of its two possible outcomes.
 *
 * Without this the assertions race the render: the first version of this spec
 * checked for the crash banner ~200ms after Enter, found nothing, passed that
 * assertion, and then failed on the missing error bubble — reporting the
 * SECOND symptom of a defect whose first symptom it had just walked past. A
 * test that can pass the assertion it exists to fail is worse than no test, so
 * the settle point is explicit: block until either the app-level fallback or a
 * degraded-message alert is on screen, then say which one it was.
 */
async function settle(page: import('@playwright/test').Page) {
  await page
    .getByText(APP_CRASH)
    .or(page.locator('[role="alert"]', { hasText: DEGRADED }))
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 });
}

test.describe('Malformed backend response', () => {
  test('a persisted message with no content degrades that message, not the app', async ({
    page,
  }) => {
    // The user's own message comes back stripped of `content`. This is the
    // exact shape Wave 19A hit while building a fixture: everything else is
    // present and plausible, so nothing upstream has a reason to reject it.
    await pinBackend(page);
    await mockChatBackend(page, {
      onPostMessage: (posted, wellFormed) => {
        if (posted.role !== 'user') return wellFormed;
        const { content: _dropped, ...withoutContent } = wellFormed;
        return withoutContent;
      },
    });

    await page.goto('/');
    await type(page, 'This turn comes back malformed.');
    await settle(page);

    // 1. The application survives.
    await expect(page.getByText(APP_CRASH)).toHaveCount(0);
    await expect(page.locator(COMPOSER).first()).toBeVisible();

    // 2. The failure is visible and says what it was, in the transcript.
    await expect(page.locator('[role="alert"]', { hasText: DEGRADED }).first()).toBeVisible();
  });

  test('a persisted message whose content is a bare string degrades the same way', async ({
    page,
  }) => {
    // The other half of the class. `content: "hi"` is what a proxy that
    // flattens the OpenAI shape produces; `content.type` is `undefined`, which
    // reaches every `=== 'text'` comparison as false and every `switch` as a
    // miss, so it renders as a silent empty bubble rather than throwing. Silent
    // is the failure mode this item exists to remove, so it is asserted
    // alongside the crashing one.
    await pinBackend(page);
    await mockChatBackend(page, {
      onPostMessage: (posted, wellFormed) =>
        posted.role === 'user' ? { ...wellFormed, content: 'plain string, not an object' } : wellFormed,
    });

    await page.goto('/');
    await type(page, 'This turn comes back flattened.');
    await settle(page);

    await expect(page.getByText(APP_CRASH)).toHaveCount(0);
    await expect(page.locator(COMPOSER).first()).toBeVisible();
    await expect(page.locator('[role="alert"]', { hasText: DEGRADED }).first()).toBeVisible();
  });

  test('a well-formed response is untouched by the guard', async ({ page }) => {
    // The control. A validation boundary that rejects healthy traffic is worse
    // than the crash it replaced, and the schema this repo used to have
    // (`MessageContentSchema`, deleted by owner decision at [[P3-1881]]) would
    // have done exactly that — it required `text` to be non-empty while the Go
    // struct tags it `omitempty`. That is WHY it was never adopted and is now
    // gone. So the happy path is asserted here, in the same file, at the same
    // seam, by the guard that does run.
    await pinBackend(page);
    await mockChatBackend(page, { reply: 'Mocked assistant reply.' });

    await page.goto('/');
    await type(page, 'This turn is well formed.');

    await expect(page.getByText(APP_CRASH)).toHaveCount(0);
    await expect(
      page.locator('[data-message-id]', { hasText: 'This turn is well formed.' }).first(),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[role="alert"]', { hasText: DEGRADED })).toHaveCount(0);
  });
});
