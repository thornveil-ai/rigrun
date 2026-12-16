// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-17 — the composer must survive a chat-state transition.
//
// chat-layout.tsx renders the whole bottom half of the chat inside an
// `isLoading ? … : isEmpty ? … : …` chain. RichInputContainer appeared once in
// each of the three branches, under three different parents, so every flip
// between those states unmounted one composer and mounted another. React has
// no way to know the three were "the same" input: different position in the
// tree means a new component instance, new state, new DOM.
//
// What the user loses when that happens is not cosmetic. The composer holds
// unsent text and every per-message toggle (web search, research, build,
// style) in local `useState`. A remount resets all of it.
//
// These tests drive the flip the way a user does — clicking the conversation
// they are already reading, which calls setActiveConversation on the SAME id
// and sets `isLoading: true` for the length of the refetch. The conversation
// never changes, so nothing about the draft is supposed to change either.

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding } from './helpers/expose-stores';
import { seed, CONV_A_TITLE } from './helpers/seed';
import { routeAuthenticated, seedBearerToken } from './helpers/authenticated-route';

const COMPOSER = '[data-testid="rich-input-container"]';
const EDITOR = '[data-testid="message-textarea"]';

const DRAFT = 'a half-written question I have not sent yet';

/** Open the seeded conversation, i.e. put the layout in its "active" branch. */
async function openSeededConversation(page: Page) {
  await page.waitForSelector(COMPOSER, { timeout: 20_000 });
  await page.click(`text=${CONV_A_TITLE}`);
  await expect(page.getByText('Debug this code and explain the issue')).toBeVisible();
}

/**
 * Stamp the live composer's DOM node so a remount is observable directly.
 *
 * React reuses a DOM node when the element keeps its position in the tree and
 * throws it away when it does not. Reading the stamp back after the transition
 * therefore answers "was this the same component instance" without
 * instrumenting the component itself.
 */
async function stampComposer(page: Page) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) throw new Error('composer not on screen to stamp');
    el.dataset.p317Probe = 'same-node';
  }, COMPOSER);
}

async function composerSurvived(page: Page): Promise<boolean> {
  return page.evaluate(
    (sel) => (document.querySelector(sel) as HTMLElement | null)?.dataset.p317Probe === 'same-node',
    COMPOSER,
  );
}

test.beforeEach(async ({ page }) => {
  await bypassOnboarding(page);
  await seed(page, 'populated');
  await page.goto('/');
});

test.describe('Feature: composer continuity across chat state', () => {
  test('a typed draft survives a chat state transition', async ({ page }) => {
    await openSeededConversation(page);

    const editor = page.locator(EDITOR);
    await editor.click();
    await page.keyboard.type(DRAFT);
    await expect(editor).toContainText(DRAFT);

    // Past the composer's 500ms draft-persist debounce on purpose. If the
    // draft is gone after this wait, it is not a race with the debounce — the
    // component that held it stopped existing.
    await page.waitForTimeout(900);

    // The user clicks the conversation they are already in. isLoading flips
    // true for the refetch and back to false; the conversation id never moves.
    await page.click(`text=${CONV_A_TITLE}`);
    await expect(page.getByText('Debug this code and explain the issue')).toBeVisible();

    await expect(editor).toContainText(DRAFT);
  });

  test('the composer is not remounted by a chat state transition', async ({ page }) => {
    await openSeededConversation(page);
    await stampComposer(page);

    await page.click(`text=${CONV_A_TITLE}`);
    await expect(page.getByText('Debug this code and explain the issue')).toBeVisible();
    await page.waitForTimeout(500);

    expect(await composerSurvived(page)).toBe(true);
  });

  test('the composer survives the empty -> loading -> active walk in one click', async ({ page }) => {
    // The first test only proves the active <-> loading edge. This one crosses
    // all three states in a single user action: the home page is the empty
    // state, clicking a conversation flips isLoading true for the fetch, and
    // the loaded thread lands in the active state. If any of the three arms
    // still owned its own composer, the stamp would not make it through.
    await page.waitForSelector(COMPOSER, { timeout: 20_000 });
    await stampComposer(page);

    await page.click(`text=${CONV_A_TITLE}`);
    await expect(page.getByText('Debug this code and explain the issue')).toBeVisible();
    await page.waitForTimeout(500);

    expect(await composerSurvived(page)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P3-18 — the first send must not eat an unsent draft.
//
// A separate defect from P3-17 above, on the same surface. P3-17 was the
// composer being DESTROYED by a state flip; this one is the surviving composer
// being EMPTIED by the arrival of a conversation id.
//
// On a fresh page there is no conversation, so composer-draft.ts keys the draft
// as `rigrun:draft:new`. The first send creates a real conversation, the
// `conversationId` prop goes undefined -> "conv_...", and the restore effect in
// rich-input-container.tsx treats that like any other conversation switch: it
// reads the new id's draft slot, finds it empty — a conversation created two
// hundred milliseconds ago has never had a draft — and calls `editor.clear()`.
// The text the user is looking at is wiped, and the copy in the `new` slot is
// not read by anything that will ever be on screen again.
//
// WHY THE SUGGESTION CHIP IS THE VEHICLE
//
// The chip is the case where the loss is unambiguous rather than merely likely.
// chat-layout.tsx wires it as `onSend(text)` — it sends its OWN text and never
// touches the composer — so the draft sitting in the composer has an
// unarguable right to still be there afterwards. Typing into the composer and
// pressing Enter reaches the same defect (anything typed between the send and
// the id arriving is destroyed the same way) but it is a race against a network
// round trip, and a test that has to win a race to observe a bug will lose it
// on someone else's machine.
// ---------------------------------------------------------------------------

const NEW_CONV_ID = 'conv_created_by_first_send';
const CHIP = 'Debug this code and explain the issue';
const UNSENT = 'the thing I was actually going to ask about';

/**
 * A backend with no conversations, that will create one when asked.
 *
 * Only the POST matters. `sendMessage` runs afterwards and is allowed to fail:
 * the subject here is what happens to the composer when `activeConversationId`
 * stops being undefined, and that has already happened by then.
 */
async function mockEmptyBackendThatCanCreate(page: Page) {
  const created = () => ({
    id: NEW_CONV_ID,
    user_id: 'dev',
    title: 'New Chat',
    model: 'auto',
    classification: 'unclassified',
    pinned: false,
    archived: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    message_count: 0,
    total_tokens: 0,
    total_cost: 0,
    root_id: null,
    messages: [],
  });

  let msgSeq = 0;
  const message = (body: string) => {
    msgSeq += 1;
    const req = JSON.parse(body || '{}');
    return {
      id: 'msg_created_' + msgSeq,
      conversation_id: NEW_CONV_ID,
      parent_id: req.parent_id ?? null,
      active_child_id: null,
      role: req.role ?? 'user',
      // The SHAPE is the point. A message whose `content` is missing takes the
      // app-level error boundary down in useSendMessage's history filter
      // (`m.content.type`), and a crashed app answers every question in this
      // file with "the composer is not on screen".
      content: req.content ?? { type: 'text', text: '' },
      model: null,
      tier: null,
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: new Date().toISOString(),
      edited_at: null,
      status: 'delivered',
      metadata: null,
    };
  };

  // FINISH.md P0-251: the mocks below refuse an unauthenticated request the way
  // the server does, so the app under test needs the token the product has.
  await seedBearerToken(page);

  await routeAuthenticated(page, '**/v1/conversations**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

    // POST /v1/conversations/<id>/messages -> the persisted user turn.
    if (method === 'POST' && path.endsWith('/messages')) {
      return json(message(route.request().postData() ?? '{}'));
    }
    // POST /v1/conversations -> the conversation the first send creates.
    if (method === 'POST') return json(created());
    // GET /v1/conversations/<id> -> the same conversation, with its thread.
    if (/[/]v1[/]conversations[/][^/]+$/.test(path)) return json(created());
    // GET /v1/conversations -> nothing yet, so the app opens on the empty state.
    return json({ conversations: [], total: 0, has_more: false });
  });

  await routeAuthenticated(page, '**/v1/models', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 'auto', name: 'Auto', provider: 'auto', capabilities: ['chat'], max_tokens: 4096 },
      ]),
    }),
  );
  await routeAuthenticated(page, '**/v1/**', (route) => {
    const url = route.request().url();
    if (url.includes('/v1/conversations') || url.includes('/v1/models')) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

/** Read a draft slot the way composer-draft.ts writes it. */
function draftSlot(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => localStorage.getItem(k), key);
}

test.describe('Feature: the first send and the unsent draft', () => {
  test.beforeEach(async ({ page }) => {
    await mockEmptyBackendThatCanCreate(page);
    await page.goto('/');
    await page.waitForSelector(COMPOSER, { timeout: 20_000 });
  });

  test('a draft typed before the first message survives the send that creates the conversation', async ({
    page,
  }) => {
    const editor = page.locator(EDITOR);
    await editor.click();
    await page.keyboard.type(UNSENT);
    await expect(editor).toContainText(UNSENT);

    // Past the 500ms persist debounce, so the draft is genuinely in storage
    // under the conversation-less key before anything else happens.
    await page.waitForTimeout(900);
    expect(await draftSlot(page, 'rigrun:draft:new')).toContain(UNSENT);

    // Send the FIRST message without using the composer. The chip calls
    // onSend() with its own text; the composer is not part of that action.
    // (EmptyState opens on the "code" category, so the chips are already up.
    // Clicking the tab would TOGGLE them shut — `activeCategory === cat.id ?
    // null : cat.id` — which is how the first draft of this test spent thirty
    // seconds waiting for a chip it had just closed.)
    await page.click(`text=${CHIP}`);

    // The chip's message is now in the transcript, so the conversation exists
    // and the composer has an id it did not have when the user started typing.
    await expect(page.getByLabel('You said').getByText(CHIP)).toBeVisible();

    // THE assertion. The storage key is an implementation detail; the text the
    // user is looking at is not. When this fails the composer shows its
    // "Reply..." placeholder — the draft was erased from the screen by a
    // conversation being created underneath it.
    await expect(editor).toContainText(UNSENT);

    // And it moved with the composer rather than being stranded in the slot
    // nothing will read again. Without this, a fix that merely stopped clearing
    // the editor would pass while the draft still vanished on the next reload.
    await expect
      .poll(() => draftSlot(page, `rigrun:draft:${NEW_CONV_ID}`), {
        message: 'the draft should have moved to the new conversation slot',
      })
      .toContain(UNSENT);
    expect(await draftSlot(page, 'rigrun:draft:new')).toBeNull();
  });

  test('the sent first message does not come back as a draft in the next new chat', async ({
    page,
  }) => {
    // The other half of P3-18. `handleSend` clears the draft, but the 500ms
    // debounce timer it did not cancel fires afterwards and writes the sent
    // text back into `rigrun:draft:new` — the slot every future fresh chat
    // restores from. The text is sent AND kept.
    const editor = page.locator(EDITOR);
    await editor.click();
    await page.keyboard.type('a question I did send');
    await page.keyboard.press('Enter');

    await expect(editor).not.toContainText('a question I did send');

    // Well past the debounce that would resurrect it.
    await page.waitForTimeout(1200);
    expect(await draftSlot(page, 'rigrun:draft:new')).toBeNull();
  });
});
