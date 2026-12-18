// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Chat Interactions E2E Tests
//
// The hover action bar, copy, keyboard shortcuts, the scroll-to-bottom FAB, the
// empty-state -> conversation transition, and branch navigation.
// ---------------------------------------------------------------------------
//
// FINISH.md P3-21 — fifteen of this file's eighteen tests never ran.
//
// Thirteen sat behind `test.skip(() => !process.env.RIGRUN_BACKEND)` and two
// behind a bare `test.skip('...')` with the reason in a comment underneath, so
// nothing in the report said why. Between them they covered the entire message
// action bar, copy, both keyboard shortcuts, the FAB and the empty-state
// transition. Three of the eighteen tests in this file were load-bearing and
// the rest were decoration.
//
// WHY THEY WERE SKIPPED, AND WHY THAT REASON WAS WRONG
// ----------------------------------------------------
// The file already mocked a backend. `mockBaseApis` answered `**/v1/**` with
// `{}` — a valid JSON body and a useless one. `POST /conversations` came back
// with no `id`, so `activeConversationId` became undefined and `sendMessage`
// threw "No active conversation" before touching the UI. The fixture stopped
// one endpoint short of a working chat turn, and the diagnosis written down was
// "requires a running Go backend".
//
// It does not. helpers/chat-backend.ts serves the four endpoints one turn
// touches — create conversation, load it, persist a message, stream a
// completion — in the shapes the parsers actually read. Every test below now
// drives a real send through real components. Nothing here asserts the CONTENT
// of a model's answer; that is response-quality.spec.ts's job, it genuinely
// needs a model, and it is still correctly gated on RIGRUN_BACKEND.
//
// WHAT IS ASSERTED IS STILL THE PRODUCT
// -------------------------------------
// A mock that answers the network is not a mock of the app. `sendMessage`,
// `addMessage`, the send queue, the SSE adapter, the streaming accumulator,
// MessageList, MessageBubble and the action bar all execute exactly as they do
// against a live server. The only thing replaced is the machine on the far end
// of the socket — which is also the only thing a developer's laptop lacks.
//
// ONE TEST NEEDED MORE THAN A MOCK: "Escape cancels current streaming"
// -------------------------------------------------------------------
// Answered instantly, the Stop button never renders and `toBeHidden()` passes
// having proved nothing — a test that cannot fail. So that one holds the
// completion open (`streamDelayMs`) and asserts the Stop button is VISIBLE
// before pressing Escape. If cancellation regresses, it now fails.

import { test, expect, type Page, type Locator } from '@playwright/test';
import { alternatingTurns, seedMessages, waitForAppReady } from './helpers/expose-stores';
import { mockChatBackend, pinBackend } from './helpers/chat-backend';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** What helpers/chat-backend.ts streams back by default. */
const REPLY = 'Mocked assistant reply.';

async function navigateToChat(page: Page): Promise<void> {
  await page.goto('/');
  await waitForAppReady(page);
}

/**
 * Type into the composer and send.
 *
 * The composer is a Tiptap contenteditable, not a textarea. Enter sends;
 * Shift+Enter inserts a newline.
 *
 * There is no `.click()` here, deliberately. Once a transcript is long enough
 * to scroll, the scroll-to-bottom FAB renders at `bottom-28 left-1/2` — over
 * the middle of the composer — and Playwright's click hit-test then refuses,
 * reporting the FAB as "intercepts pointer events" until the test times out.
 * That is a real overlap (noted in the report) but it is not what these tests
 * measure. `fill()` focuses the element without a hit-test, so the helper
 * exercises the composer rather than the z-order above it.
 */
async function sendMessage(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-testid="message-textarea"]').first();
  await editor.fill(text);
  await page.keyboard.press('Enter');
}

/**
 * Wait for the assistant turn to be on screen.
 *
 * The original waited for `.streaming-cursor` to DETACH, which resolves
 * instantly when the cursor never attached — true both for a fast reply and for
 * a reply that never came. Waiting for the reply text is the same wait when
 * things work and a real failure when they do not.
 */
async function waitForAssistantReply(page: Page): Promise<void> {
  await expect(
    page.locator('[data-message-id]').filter({ hasText: REPLY }).first(),
  ).toBeVisible({ timeout: 15_000 });
}

function getMessageBubbles(page: Page): Locator {
  return page.locator('[data-message-id]');
}

test.beforeEach(async ({ page }) => {
  await pinBackend(page);
  await mockChatBackend(page, { reply: REPLY });
});

// ---------------------------------------------------------------------------
// Tests: Hover Action Bar
// ---------------------------------------------------------------------------

test.describe('Message Action Bar', () => {
  test('user message action bar becomes visible on hover', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'Hello, assistant!');
    await waitForAssistantReply(page);

    // User message action bar is hidden (opacity-0) and reveals on group hover
    const firstMessage = getMessageBubbles(page).first();
    await firstMessage.hover();

    // The toolbar with role="toolbar" and aria-label="Message actions" should exist
    const actionBar = firstMessage.locator('[role="toolbar"][aria-label="Message actions"]');
    await expect(actionBar).toBeAttached({ timeout: 2_000 });
  });

  test('assistant message action bar is always visible (no hover needed)', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'Test action bar visibility');
    await waitForAssistantReply(page);

    // Assistant message action bar is always visible (no opacity toggle)
    const assistantMessage = getMessageBubbles(page).nth(1);
    const actionBar = assistantMessage.locator('[role="toolbar"][aria-label="Message actions"]');
    await expect(actionBar).toBeVisible({ timeout: 2_000 });
  });

  test('shows Edit button only for user messages', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'User message with edit');
    await waitForAssistantReply(page);

    // User message has an Edit button
    const userMessage = getMessageBubbles(page).first();
    await userMessage.hover();
    const editButton = userMessage.locator('button[aria-label="Edit"]');
    await expect(editButton).toBeAttached();

    // Assistant message does NOT have an Edit button
    const assistantMessage = getMessageBubbles(page).nth(1);
    const assistantEditBtn = assistantMessage.locator('button[aria-label="Edit"]');
    await expect(assistantEditBtn).toHaveCount(0);
  });

  test('shows Regenerate button on assistant messages', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'Trigger regenerate check');
    await waitForAssistantReply(page);

    // Assistant message has a Regenerate button
    const assistantMessage = getMessageBubbles(page).nth(1);
    const regenButton = assistantMessage.locator('button[aria-label="Regenerate"]');
    await expect(regenButton).toBeVisible();
  });

  test('shows feedback buttons (Good/Bad response) on assistant messages', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'Feedback buttons check');
    await waitForAssistantReply(page);

    const assistantMessage = getMessageBubbles(page).nth(1);
    const goodBtn = assistantMessage.locator('button[aria-label="Good response"]');
    const badBtn = assistantMessage.locator('button[aria-label="Bad response"]');
    await expect(goodBtn).toBeVisible();
    await expect(badBtn).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Tests: Copy Action
// ---------------------------------------------------------------------------

test.describe('Copy Action', () => {
  test('copies message text to clipboard', async ({ page, context }) => {
    // Grant clipboard permissions
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);

    await navigateToChat(page);
    await sendMessage(page, 'Copy me please');
    await waitForAssistantReply(page);

    // User message copy button (hover to reveal action bar first)
    const userMessage = getMessageBubbles(page).first();
    await userMessage.hover();

    const copyButton = userMessage.locator('button[aria-label="Copy"]');
    await copyButton.click();

    // Verify clipboard content
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboardText).toContain('Copy me please');
  });

  test('shows "Copied!" feedback after click', async ({ page, context }) => {
    // The label only flips on a RESOLVED `navigator.clipboard.writeText`
    // (use-message-actions.ts: the catch arm toasts "Failed to copy" and leaves
    // isCopied false). Without this grant the write rejects, so the test would
    // be asserting the browser's permission model rather than the product's
    // feedback. The sibling test above already grants it; this one did not, and
    // was never run often enough for anyone to notice.
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);

    await navigateToChat(page);
    await sendMessage(page, 'Feedback test');
    await waitForAssistantReply(page);

    // Use assistant message since its action bar is always visible
    const assistantMessage = getMessageBubbles(page).nth(1);

    const copyButton = assistantMessage.locator('button[aria-label="Copy"]');
    await copyButton.click();

    // Label should change to "Copied!" (aria-live="polite" announces it)
    const copiedButton = assistantMessage.locator('button[aria-label="Copied!"]');
    await expect(copiedButton).toBeVisible({ timeout: 2_000 });
  });
});

// ---------------------------------------------------------------------------
// Tests: Keyboard Shortcuts
// ---------------------------------------------------------------------------

test.describe('Keyboard Shortcuts', () => {
  // Renamed and re-pointed. The original was "Ctrl+K focuses the search input
  // in the sidebar" and looked for `input[aria-label="Search conversations"]`,
  // which is the sidebar's inline ConversationSearch box. That is not what the
  // app does any more: use-keyboard-navigation.ts binds Ctrl+K to
  // `onOpenCommandPalette()`, and the palette is a portalled modal whose INPUT
  // is labelled "Search" while the DIALOG around it carries the old
  // "Search conversations" label. Both handlers are still registered — see the
  // out-of-scope note in the report — and the palette wins.
  //
  // Wave 13A's finding, one more time: a test parked long enough stops
  // describing the product. This one had been gated on RIGRUN_BACKEND, which it
  // never needed — no message is sent — so nobody ran it while the shortcut
  // moved.
  test('Ctrl+K opens the command palette with its search focused', async ({ page }) => {
    await navigateToChat(page);

    await page.keyboard.press('Control+k');

    const palette = page.locator('[role="dialog"][aria-label="Search conversations"]');
    await expect(palette).toBeVisible({ timeout: 2_000 });
    await expect(palette.locator('input[aria-label="Search"]')).toBeFocused({ timeout: 2_000 });
  });

  test('Escape cancels current streaming', async ({ page }) => {
    // Hold the completion open so there is a stream to cancel. See the file
    // header: without this the Stop button never renders and the final
    // assertion passes against an app that never started streaming.
    await mockChatBackend(page, { reply: REPLY, streamDelayMs: 10_000 });

    await navigateToChat(page);
    await sendMessage(page, 'Tell me a very long story');

    // Precondition, asserted rather than assumed.
    const stopButton = page.locator('button[aria-label="Stop generating"]');
    await expect(stopButton).toBeVisible({ timeout: 10_000 });

    await page.keyboard.press('Escape');

    await expect(stopButton).toBeHidden({ timeout: 5_000 });
  });
});

// ---------------------------------------------------------------------------
// Tests: Scroll-to-Bottom FAB
// ---------------------------------------------------------------------------

test.describe('Scroll-to-Bottom FAB', () => {
  const LOG = '[role="log"]';
  const FAB = 'button[aria-label*="Scroll to bottom"]';

  /**
   * A transcript tall enough to scroll.
   *
   * The original built this with ten UI sends, and that cannot work against a
   * virtualised list: once the transcript overflows, MessageList mounts only a
   * window of rows, so the row for turn seven is frequently not in the DOM at
   * all when the loop waits for it. The fixture then failed with "element not
   * found" — a setup failure indistinguishable, in the report, from the product
   * being broken. (Indexing into the REPLY list, which is what this used to do,
   * is worse still: `.nth(6)` waits for a seventh reply element that never
   * coexists with the first six.)
   *
   * One real send creates the conversation through the real path; the height
   * comes from seedMessages, which is what these two tests actually need. The
   * precondition is then asserted in the units it is measured in, rather than
   * inferred from a row being on screen.
   */
  async function fillTranscript(page: Page, label: string): Promise<void> {
    await sendMessage(page, `${label} 1`);
    await waitForAssistantReply(page);
    await seedMessages(page, alternatingTurns(40, label));

    await expect
      .poll(
        () => page.locator(LOG).evaluate((el) => el.scrollHeight - el.clientHeight),
        { timeout: 15_000, message: 'transcript never grew tall enough to scroll' },
      )
      .toBeGreaterThan(200);

    // And then wait for it to STOP growing.
    //
    // MessageList is @tanstack/react-virtual with `measureElement`, so seeded
    // rows arrive at an estimated height and are corrected as each one mounts.
    // Every correction moves scrollHeight, and the list re-anchors to the
    // bottom while it does — which silently undoes a `scrollTo(0)` issued
    // mid-settle. That is what made the click test flaky: `toBeVisible` on the
    // FAB passed, the list re-anchored, and `click()` then spent thirty seconds
    // waiting for a button that had correctly disabled itself.
    //
    // Waiting for a stable height fixes the CAUSE. Raising the click timeout
    // would have "fixed" the symptom by giving the race longer to be lost.
    await expect
      .poll(
        async () => {
          const a = await page.locator(LOG).evaluate((el) => el.scrollHeight);
          await new Promise((r) => setTimeout(r, 250));
          const b = await page.locator(LOG).evaluate((el) => el.scrollHeight);
          return a === b;
        },
        { timeout: 15_000, message: 'virtualiser never settled on a stable height' },
      )
      .toBe(true);
  }

  /** Park the list at the bottom, which is where a live transcript sits. */
  async function scrollToBottom(page: Page): Promise<void> {
    await page
      .locator(LOG)
      .evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
  }

  /**
   * Scroll up by one screenful, rather than all the way to row zero.
   *
   * `scrollTo({ top: 0 })` across forty virtualised rows mounts and MEASURES
   * every row on the way, and each correction moves scrollHeight — so the
   * subsequent scroll back down lands short of the bottom and the FAB
   * re-appears after the click that was supposed to dismiss it. The measurement
   * churn is a property of the fixture (uniform estimated heights, forty rows
   * of Lorem), not of the FAB.
   *
   * "Scrolled away from bottom" is also the actual product condition being
   * tested — `isScrolledAway`, not "at the top" — so this is the smaller
   * gesture AND the more faithful one.
   */
  async function scrollUpOneScreen(page: Page): Promise<void> {
    await page.locator(LOG).evaluate((el) => {
      el.scrollTo({ top: Math.max(0, el.scrollTop - el.clientHeight), behavior: 'instant' });
    });
  }

  /** Distance from the bottom of the scroller, in pixels. */
  function distanceFromBottom(page: Page): Promise<number> {
    return page
      .locator(LOG)
      .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  }

  test('FAB appears when scrolled away from bottom', async ({ page }) => {
    await navigateToChat(page);
    await fillTranscript(page, 'Message number');

    // Assert the FAB is HIDDEN at the bottom first. Without this the test
    // cannot fail: if anything during the fill left the list scrolled up, the
    // FAB is already on screen and scrolling away proves nothing.
    const fab = page.locator(FAB);
    await scrollToBottom(page);
    await expect(fab).toBeHidden({ timeout: 5_000 });

    await scrollUpOneScreen(page);
    await expect(fab).toBeVisible({ timeout: 5_000 });
  });

  test('FAB scrolls to bottom and disappears on click', async ({ page }) => {
    await navigateToChat(page);
    await fillTranscript(page, 'Scroll test');

    const fab = page.locator(FAB);
    await scrollToBottom(page);
    await scrollUpOneScreen(page);
    await expect(fab).toBeVisible({ timeout: 5_000 });

    await fab.click();

    // The scroll is what the button is FOR, so assert that first and in the
    // units it happens in. `toBeHidden` alone would also pass if the button
    // hid itself without moving the list.
    await expect
      .poll(() => distanceFromBottom(page), {
        timeout: 15_000,
        message: 'FAB was clicked but the list did not return to the bottom',
      })
      .toBeLessThan(50);
    await expect(fab).toBeHidden({ timeout: 10_000 });
  });
});

// ---------------------------------------------------------------------------
// Tests: Empty State -> Conversation Flow
// ---------------------------------------------------------------------------

test.describe('Empty State to Conversation', () => {
  test('shows empty state greeting when no messages exist', async ({ page }) => {
    await page.goto('/');

    // EmptyState shows a time-based greeting (Good morning / Happy <Day> / Good evening)
    // or a personalized greeting (Morning, <name> / Afternoon, <name> / Evening, <name>).
    // The category tabs (Code, Learn, Strategize, Write, Life stuff) are always present.
    const categoryTabs = page.locator('[role="tablist"][aria-label="Suggestion categories"]');
    await expect(categoryTabs).toBeVisible({ timeout: 10_000 });
  });

  // P3-21, and the reason this file was the priority. This test sat
  // permanently skipped on the exact surface P3-18's draft-loss bug was later
  // found on. A suggestion chip is the only send path that starts from NO
  // conversation, so it is the only one that exercises create-then-send.
  // Nothing was watching it.
  test('suggestion chip sends a message', async ({ page }) => {
    await page.goto('/');

    // Wait for suggestion chips to load. The default "code" category has suggestions
    // including "Explain quantum computing in simple terms" via the SuggestionChip component.
    const chip = page.locator('button[aria-label^="Suggestion:"]').first();
    await expect(chip).toBeVisible({ timeout: 10_000 });
    const prompt = ((await chip.getAttribute('aria-label')) ?? '').replace(/^Suggestion:\s*/, '');
    await chip.click();

    // Should transition to message view
    const messageList = page.locator('[role="log"]');
    await expect(messageList).toBeVisible({ timeout: 10_000 });

    // The chip's own text is what got sent — not merely "a message appeared".
    // The draft-loss defect on this surface was text going somewhere OTHER than
    // the transcript, which "at least one bubble exists" cannot see.
    await expect(
      getMessageBubbles(page).filter({ hasText: prompt }).first(),
    ).toBeVisible({ timeout: 10_000 });
    await waitForAssistantReply(page);
  });

  test('typing a message hides empty state and shows conversation', async ({ page }) => {
    await page.goto('/');

    await sendMessage(page, 'First message in new conversation');

    // Category tabs (empty state) should be gone
    const categoryTabs = page.locator('[role="tablist"][aria-label="Suggestion categories"]');
    await expect(categoryTabs).toBeHidden({ timeout: 10_000 });

    // Message list should appear
    const messageList = page.locator('[role="log"]');
    await expect(messageList).toBeVisible({ timeout: 10_000 });
  });
});

// ---------------------------------------------------------------------------
// Tests: Branch Navigation
// ---------------------------------------------------------------------------

test.describe('Branch Navigation', () => {
  test('branch navigator renders with correct structure when siblings exist', async ({ page }) => {
    // BranchNavigator only shows controls when totalSiblings > 1.
    // Branches are created by editing a user message or regenerating an
    // assistant response (not via a dedicated "Branch" button).
    //
    // The BranchNavigator component renders:
    //   role="navigation"
    //   aria-label="Branch {n} of {total}"
    //   with "Previous branch" and "Next branch" buttons
    //   and a "{n} / {total}" text inside span.tabular-nums
    //
    // This test verifies the selector patterns exist in the component.
    // Navigate to the app — without a conversation, the empty state renders
    // (no [role="log"]), so we wait for the page to finish loading instead.
    await page.goto('/');
    await waitForAppReady(page);

    // On initial render with no branches, no navigation elements should appear
    const branchNav = page.locator('[role="navigation"][aria-label*="Branch"]');
    expect(await branchNav.count()).toBe(0);
  });

  test('branch navigator has previous/next buttons with correct aria-labels', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);

    // Without branches, the navigation buttons should not be present
    const prevBtn = page.locator('button[aria-label="Previous branch"]');
    const nextBtn = page.locator('button[aria-label="Next branch"]');
    expect(await prevBtn.count()).toBe(0);
    expect(await nextBtn.count()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Tests: Action Bar Button Structure
// ---------------------------------------------------------------------------

test.describe('Message Action Bar Button Structure', () => {
  test('user messages have Retry, Edit, and Copy buttons', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'Check user buttons');
    await waitForAssistantReply(page);

    const userMessage = getMessageBubbles(page).first();
    await userMessage.hover();

    const retryBtn = userMessage.locator('button[aria-label="Retry"]');
    const editBtn = userMessage.locator('button[aria-label="Edit"]');
    const copyBtn = userMessage.locator('button[aria-label="Copy"]');

    await expect(retryBtn).toBeAttached();
    await expect(editBtn).toBeAttached();
    await expect(copyBtn).toBeAttached();
  });

  test('assistant messages have Copy, Good response, Bad response, and Regenerate buttons', async ({ page }) => {
    await navigateToChat(page);
    await sendMessage(page, 'Check assistant buttons');
    await waitForAssistantReply(page);

    const assistantMessage = getMessageBubbles(page).nth(1);

    const copyBtn = assistantMessage.locator('button[aria-label="Copy"]');
    const goodBtn = assistantMessage.locator('button[aria-label="Good response"]');
    const badBtn = assistantMessage.locator('button[aria-label="Bad response"]');
    const regenBtn = assistantMessage.locator('button[aria-label="Regenerate"]');

    await expect(copyBtn).toBeVisible();
    await expect(goodBtn).toBeVisible();
    await expect(badBtn).toBeVisible();
    await expect(regenBtn).toBeVisible();
  });
});
