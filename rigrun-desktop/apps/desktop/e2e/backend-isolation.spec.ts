// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-61 — a dev server pointed at another backend must not reach the
// default one.
//
// THE INCIDENT THIS IS A REGRESSION TEST FOR
// ------------------------------------------
// Wave 26B pointed its dev server at :8799 by the only mechanism that exists,
// RIGRUN_SERVER_URL, and next.config.mjs honoured it — its rewrites forwarded
// to :8799 correctly. The CLIENT never used them. lib/api.ts built ABSOLUTE
// URLs from a hardcoded `http://localhost:8787`, so every call went straight
// past the proxy to whatever was on the default port, which on that machine was
// Jesse's production backend. The symptom was not an error: the agent's own
// backend reported zero conversations while the sidebar listed Jesse's real
// ones, and a test message was written into his store.
//
// THE ASSERTION IS "DID NOT HAPPEN", SO THE DEFECT MUST BE SURVIVABLE
// -------------------------------------------------------------------
// :8787 on this workstation is Jesse's live backend. A test that let the
// request out would reproduce the contamination it exists to prevent, so every
// request to the default backend is intercepted at the browser, RECORDED, and
// answered by a decoy that never reaches the network. That makes the failure
// mode legible instead of merely absent: with the defect present the sidebar
// renders PRODUCTION-DECOY-CONVERSATION — a stranger's conversation, in a UI
// configured to talk to something else, which is exactly what Wave 26B saw.
//
// WHAT MAKES IT FAIL IF THE DEFECT COMES BACK
// -------------------------------------------
//   1. `defaultBackendHits` is non-empty       — the client addressed :8787
//   2. the stub's own request log stays empty  — the proxy was bypassed
//   3. the decoy's title is on screen          — and the user cannot tell
// Any one of the three is enough. All three fired before the fix.
import { test, expect, type Page } from '@playwright/test';
import PORTS from '../../../tools/qa/ports.json';

/**
 * The address lib/api.ts used to hardcode. Written out rather than imported so
 * that "the default moved" is a visible edit to this file and not a silent
 * change of subject.
 */
const DEFAULT_BACKEND_PORT = '8787';

const STUB_PORT = String(PORTS.backendIsolationStub.port);
const STUB_ORIGIN = `http://127.0.0.1:${STUB_PORT}`;

/** The title only the decoy serves. Seeing it on screen IS the defect. */
const DECOY_TITLE = 'PRODUCTION-DECOY-CONVERSATION';
/** The title only the backend this dev server was pointed at serves. */
const DEV_TITLE = 'DEV-BACKEND-CONVERSATION';

interface StubReport {
  label: string;
  port: number;
  hits: string[];
}

/**
 * Stand in for whatever is listening on the default port, and keep the receipt.
 *
 * Returns the array it appends to; it fills as the page runs.
 */
async function interceptDefaultBackend(page: Page): Promise<string[]> {
  const recorded: string[] = [];
  await page.route(
    (url) => url.port === DEFAULT_BACKEND_PORT,
    async (route, request) => {
      recorded.push(`${request.method()} ${request.url()}`);
      const path = new URL(request.url()).pathname;
      const body = /\/conversations$/.test(path)
        ? {
            items: [
              {
                id: 'conv_decoy',
                user_id: 'someone-else',
                title: DECOY_TITLE,
                model: 'auto',
                preview: 'A conversation belonging to whoever owns :8787.',
                classification: 'unclassified',
                project_id: null,
                pinned: false,
                archived: false,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                message_count: 1,
                total_tokens: 0,
                total_cost: 0,
                root_id: null,
                messages: [],
              },
            ],
            total: 1,
          }
        : {};
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    },
  );
  return recorded;
}

/** Read the stub's own account of what it was asked for. */
async function stubReport(request: {
  get: (url: string) => Promise<{ json: () => Promise<StubReport> }>;
}): Promise<StubReport> {
  return (await request.get(`${STUB_ORIGIN}/__stub/hits`)).json();
}

test.describe('a dev server pointed at another backend (P0-61)', () => {
  test.beforeEach(async ({ page }) => {
    // Past the wizard, and with NOTHING configured — the state a developer who
    // followed the documented dev workflow is in. A test that pinned
    // rigrun_backend_url would be testing the override, which was never broken.
    await page.addInitScript(() => {
      localStorage.setItem('rigrun_onboarding_completed', 'true');
      localStorage.removeItem('rigrun_backend_url');
    });
  });

  test('never addresses the default backend, and reaches the one it was pointed at', async ({
    page,
    request,
  }) => {
    const defaultBackendHits = await interceptDefaultBackend(page);

    await page.goto('/');

    // Wait for the client to resolve its backend ONE WAY OR THE OTHER before
    // asserting. Waiting on the right title instead would make a reintroduced
    // defect report itself as "DEV-BACKEND-CONVERSATION not found", which is
    // true and useless; the reader needs to be told which address was called.
    //
    // The wait is on a CONVERSATIONS request specifically, not on "any hit".
    // Playwright's own webServer readiness probe polls the stub's /health, so
    // "the stub has been contacted" is true before the browser exists — a poll
    // on that returns instantly and hands the assertions a state where nothing
    // has happened yet.
    const sawConversations = (hits: string[]) => hits.some((h) => /\/conversations/.test(h));
    await expect
      .poll(
        async () =>
          sawConversations(defaultBackendHits) ||
          sawConversations((await stubReport(request)).hits),
        { timeout: 30_000 },
      )
      .toBe(true);

    // 1. The client must not have addressed the default backend at all. No
    //    fallback: a dev server pointed elsewhere that "helpfully" retries the
    //    default is the exact behaviour that caused the contamination.
    expect(
      defaultBackendHits,
      `the client addressed :${DEFAULT_BACKEND_PORT} even though this dev server ` +
        `proxies to ${STUB_ORIGIN}. On Jesse's workstation that port is his ` +
        `production backend.`,
    ).toEqual([]);

    // 2. The backend this server WAS pointed at has to have been reached, or
    //    assertion 1 passes for the uninteresting reason that nothing loaded.
    const report = await stubReport(request);
    expect(report.label).toBe('DEV-BACKEND');
    expect(
      report.hits.filter((h) => /\/conversations$/.test(h)).length,
      `the configured backend was never asked for conversations; it saw ${JSON.stringify(
        report.hits,
      )}`,
    ).toBeGreaterThan(0);

    // 3. And the user is not looking at someone else's data. Both halves: the
    //    configured backend's conversation is on screen and the decoy's is not.
    //    Wave 26B saw a populated sidebar and believed it.
    await expect(page.getByText(DECOY_TITLE)).toHaveCount(0);
    await expect(page.getByText(DEV_TITLE).first()).toBeVisible({ timeout: 30_000 });
  });

  test('sends the chat request through the proxy too', async ({ page, request }) => {
    // Chat is the path that WROTE into Jesse's store, so it gets its own
    // assertion rather than riding on the page load. Rolling Memory is left at
    // its default 'auto': deriving a second origin from a hardcoded default is
    // the same defect wearing a different port number, and pinning it 'off'
    // here would hide that.
    const defaultBackendHits = await interceptDefaultBackend(page);

    await page.goto('/');
    const editor = page
      .locator('[data-testid="message-textarea"][contenteditable="true"]')
      .first();
    await editor.waitFor({ state: 'visible', timeout: 30_000 });
    await editor.fill('Does this message land in the right store?');
    await page.keyboard.press('Enter');

    // Wait for a POST to land somewhere, then say WHERE. Polling only the stub
    // would time out on the defect and report a missing POST rather than a
    // misdirected one.
    await expect
      .poll(
        async () =>
          defaultBackendHits.some((h) => h.startsWith('POST ')) ||
          (await stubReport(request)).hits.some((h) => h.startsWith('POST ')),
        { timeout: 30_000 },
      )
      .toBe(true);

    expect(
      defaultBackendHits,
      `a chat send addressed :${DEFAULT_BACKEND_PORT}. This is the write that ` +
        `put a conversation into Jesse's profile.`,
    ).toEqual([]);

    expect(
      (await stubReport(request)).hits.some((h) => h.startsWith('POST ')),
      'the configured backend received no POST, so nothing was actually sent',
    ).toBe(true);
  });
});
