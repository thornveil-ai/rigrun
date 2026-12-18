// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-20 / P3-21 — a chat backend the browser can actually talk to.
//
// WHY THIS EXISTS
// ---------------
// Two ledger items needed the same missing thing, from opposite directions.
//
// P3-21: chat-interactions.spec.ts carried two permanently-skipped tests whose
// stated reason was "creates a conversation via the Go backend". That was true,
// and it was equally true of a mock — the spec's own `mockBaseApis` answers
// `**/v1/**` with `{}`, so `POST /conversations` came back with no `id`,
// `activeConversationId` became undefined, and `sendMessage` threw
// "No active conversation" before it did anything. Those tests were not skipped
// because the surface was untestable. They were skipped because the fixture
// stopped one endpoint short.
//
// P3-20: the crash needs a backend that answers a POST with a MALFORMED
// message. A live Go backend cannot be asked to do that on demand, and a
// backend-gated test does not run on this workstation at all. The defect is a
// wire-format defect, so it has to be provoked at the wire.
//
// One mock, two uses. `wellFormed` is the honest shape; a caller that wants a
// broken one passes `onPostMessage`.
//
// SHAPES COME FROM THE PARSER, NOT FROM IMAGINATION
// -------------------------------------------------
// `PagedResult` is `{ items, next_cursor, prev_cursor, total }` —
// conversationStore reads `result.items` and calls `.map` on it. The old
// `mockBaseApis` returned `{ conversations: [], total: 0 }`, so that `.map`
// threw on every load and the store swallowed it. A fixture with the wrong
// shape renders an empty state that looks exactly like a fixture that worked,
// which is the failure helpers/seed.ts already warns about in its own header.
// Field names below are taken from packages/chat-engine/src/types.ts and
// go-server/internal/chat/types.go.
//
// WHY THE ROUTES ARE PREDICATES AND NOT GLOBS
// -------------------------------------------
// The renderer talks to more than one origin depending on preference state:
// localhost:8787 for the chat-engine API and localhost:8096 for the Rolling
// Memory proxy. Matching on `url.pathname` gives one rule per ENDPOINT instead
// of one per origin — and `pinBackend` removes the ambiguity at the source
// anyway by turning Rolling Memory off, so a run never depends on which of two
// ports a health probe reached first.
import { expect, type Page, type Route } from '@playwright/test';
import { routeAuthenticated, seedBearerToken } from './authenticated-route';

/** The origin every backend call is pinned to for the duration of a test. */
export const BACKEND_ORIGIN = 'http://localhost:8787';

/** A message as the Go backend serialises it. */
export interface WireMessage {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  active_child_id: string | null;
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  model: string | null;
  tier: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  cost: number | null;
  created_at: string;
  edited_at: string | null;
  status: string;
  metadata: Record<string, unknown> | null;
}

/** What the caller posted, as far as the mock needs to care. */
export interface PostedMessage {
  role: 'system' | 'user' | 'assistant';
  content: { type: string; text?: string };
  parent_id?: string;
  metadata?: Record<string, unknown>;
}

export interface ChatBackendOptions {
  /** Conversation id handed out by POST /conversations. */
  conversationId?: string;
  /** Title the created conversation comes back with. */
  title?: string;
  /**
   * The assistant's streamed reply. An empty string means the stream opens,
   * reports a finish reason and closes with no content — a real thing a
   * backend does, and not the same as never answering.
   */
  reply?: string;
  /**
   * Hold the completions request open for this long before answering.
   *
   * `isStreaming` in useSendMessage is true for 'connecting' as well as
   * 'streaming', so a held request is enough to put the composer's Stop button
   * on screen. Without this seam the "Escape cancels current streaming" test
   * cannot fail: the mock answers in a millisecond, the Stop button never
   * renders, and `expect(stopButton).toBeHidden()` passes having proved
   * nothing. That test asserts the button is VISIBLE first, which is why the
   * delay has to exist.
   */
  streamDelayMs?: number;
  /**
   * Rewrite the body of POST /conversations/{id}/messages.
   *
   * Receives what the app posted and the well-formed message the mock would
   * otherwise return; whatever comes back is serialised verbatim. This is the
   * seam P3-20's fixture uses to answer with a message that has no `content`.
   */
  onPostMessage?: (posted: PostedMessage, wellFormed: WireMessage) => unknown;
}

const iso = () => new Date().toISOString();

/**
 * Send one message so a conversation exists, and wait for the transcript.
 *
 * The `[contenteditable="true"]` in the selector is load-bearing. The composer
 * renders with `disabled={isLoading}` while conversationStore is still fetching
 * the list, and a disabled Tiptap editor is `contenteditable="false"` — which
 * `fill()` rejects with "Element is not an <input>, <textarea> or
 * [contenteditable] element". Whether a test hits that window is pure timing,
 * which is exactly the kind of intermittent failure P3-19 spent a wave
 * removing. Selecting on the editable state waits for the app to be ready
 * instead of sleeping and hoping.
 */
export async function startConversation(
  page: Page,
  text = 'Start a conversation.',
): Promise<void> {
  const editor = page
    .locator('[data-testid="message-textarea"][contenteditable="true"]')
    .first();
  await editor.waitFor({ state: 'visible', timeout: 30_000 });
  await editor.fill(text);
  await page.keyboard.press('Enter');
  await expect(page.locator('[role="log"]')).toBeVisible({ timeout: 15_000 });
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

/**
 * Pin the renderer's backend resolution before any app code runs.
 *
 * `rigrun_rolling_memory_mode = 'off'` is the load-bearing line. In its default
 * 'auto' mode `getChatCompletionsBase()` derives a SECOND origin by swapping
 * the backend port to 8096, and whether a completion lands on 8787 or 8096 then
 * depends on a health probe racing the first send. A test whose target origin is
 * decided by a race fails intermittently for reasons that have nothing to do
 * with the product.
 */
export async function pinBackend(page: Page): Promise<void> {
  await page.addInitScript((origin) => {
    localStorage.setItem('rigrun_onboarding_completed', 'true');
    localStorage.setItem('rigrun_backend_url', origin);
    localStorage.setItem('rigrun_rolling_memory_mode', 'off');
  }, BACKEND_ORIGIN);
  // FINISH.md P0-251. The mocks in this file now refuse an unauthenticated
  // request the way the JWT middleware does, so the app under test needs the
  // credential the product has. Seeded here rather than in each spec because
  // every caller of pinBackend is about to use those mocks.
  await seedBearerToken(page);
}

/**
 * Serve the endpoints one chat turn actually touches.
 *
 * Registration order is deliberate: Playwright matches routes in REVERSE
 * registration order, so the catch-all is registered first and every specific
 * endpoint after it.
 */
export async function mockChatBackend(
  page: Page,
  opts: ChatBackendOptions = {},
): Promise<void> {
  const convId = opts.conversationId ?? 'conv_e2e_chatbackend';
  const title = opts.title ?? 'New Chat';
  const reply = opts.reply ?? 'Mocked assistant reply.';

  const conversation = () => ({
    id: convId,
    user_id: 'e2e',
    title,
    model: 'auto',
    classification: 'unclassified',
    project_id: null,
    pinned: false,
    archived: false,
    created_at: iso(),
    updated_at: iso(),
    message_count: 0,
    total_tokens: 0,
    total_cost: 0,
    root_id: null,
    messages: [],
  });

  // -- catch-all, first so everything below outranks it ----------------------
  await routeAuthenticated(
    page,
    (url) => url.port === '8787' || url.port === '8096',
    (route) => json(route, {}),
  );

  // -- chat-engine API -------------------------------------------------------
  await routeAuthenticated(
    page,
    (url) => url.pathname === '/api/v1/conversations',
    (route) =>
      route.request().method() === 'POST'
        ? json(route, conversation())
        : json(route, { items: [], next_cursor: null, prev_cursor: null, total: 0 }),
  );

  await routeAuthenticated(
    page,
    (url) => /^\/api\/v1\/conversations\/[^/]+$/.test(url.pathname),
    (route) => json(route, conversation()),
  );

  let seq = 0;
  await routeAuthenticated(
    page,
    (url) => /^\/api\/v1\/conversations\/[^/]+\/messages$/.test(url.pathname),
    (route) => {
      if (route.request().method() !== 'POST') {
        return json(route, { items: [], next_cursor: null, prev_cursor: null, total: 0 });
      }
      const posted = JSON.parse(route.request().postData() ?? '{}') as PostedMessage;
      const wellFormed: WireMessage = {
        id: `msg_e2e_${++seq}`,
        conversation_id: convId,
        parent_id: posted.parent_id ?? null,
        active_child_id: null,
        role: posted.role,
        content: posted.content,
        model: posted.role === 'assistant' ? 'auto' : null,
        tier: null,
        tokens_input: null,
        tokens_output: null,
        cost: null,
        created_at: iso(),
        edited_at: null,
        status: 'delivered',
        metadata: posted.metadata ?? null,
      };
      return json(route, opts.onPostMessage?.(posted, wellFormed) ?? wellFormed);
    },
  );

  // -- OpenAI-compatible completions -----------------------------------------
  //
  // Delivered as one body rather than a drip. The client reads a stream either
  // way, so a single fulfil parses into the same event sequence a real drip
  // produces; dripping would only add a timing variable no assertion here reads.
  await routeAuthenticated(
    page,
    (url) => url.pathname === '/v1/chat/completions',
    async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { stream?: boolean };
      if (opts.streamDelayMs) {
        await new Promise((r) => setTimeout(r, opts.streamDelayMs));
      }
      if (!body.stream) {
        return json(route, {
          id: 'cmpl_e2e',
          model: 'auto',
          choices: [
            { index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' },
          ],
          usage: { completion_tokens: reply.length },
        });
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        `data: ${JSON.stringify({
          id: 'cmpl_e2e',
          model: 'auto',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body:
          chunk({ role: 'assistant' }) +
          (reply ? chunk({ content: reply }) : '') +
          chunk({}, 'stop') +
          'data: [DONE]\n\n',
      });
    },
  );
}
