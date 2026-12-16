// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect } from '@playwright/test';
import { seedMessages } from './helpers/expose-stores';
import { mockChatBackend, pinBackend, startConversation } from './helpers/chat-backend';

// ---------------------------------------------------------------------------
// Feature: Tool Use -- ToolCallBlock, rendered from a real transcript
//
// ---------------------------------------------------------------------------
// FINISH.md P0-261 — SIX TESTS, NOT ONE TOOL CALL AMONG THEM
// ---------------------------------------------------------------------------
//
// Measured at HEAD: 6 tests. Two fetched `/v1/tools` from inside
// `page.evaluate` and asserted the three tool definitions the spec had just
// configured (one of them asserting nothing but `status === 200`). The other
// four asserted that `button[aria-label="Expand tool call"]`, a check-mark SVG
// path and the agentic pill were **absent** — on a freshly loaded page where no
// tool had ever been called. Every one of them passes against a ToolCallBlock
// that does not render at all, and four of them pass against a ToolCallBlock
// that has been deleted.
//
// `/v1/tools` is not even fetched on load: `toolsStore.fetchTools` has exactly
// one caller, and it is inside another action of the same store. So the fixture
// those two tests asserted was never requested by the product during the run.
//
// WHAT DRIVES THE REAL COMPONENT
//
// `message-bubble.tsx:553` renders a `ToolCallBlock` per entry of
// `message.metadata.toolCalls` on an assistant message. `seedMessages` already
// takes per-message `metadata`, so a real transcript with real tool calls is
// reachable without a live agentic loop — one real send to create the
// conversation, then seed. Everything below asserts the rendered block.
//
// TWO TESTS DELETED RATHER THAN REPAIRED, and this is the honest call:
// "agentic progress pill uses role=status with aria-live" and "cancel button
// has correct aria-label" both asserted `toHaveCount(0)` for a component that
// returns `null` unless `toolsStore.isAgenticActive` is true. That state is not
// reachable from a spec: `toolsStore` is one of the stores that does NOT call
// `registerStoreRef`, so it is absent from `window.__ZUSTAND_STORES__`, and the
// only other way in is a live agentic loop emitting SSE tool events. An
// assertion that a feature is invisible while it is switched off is not
// evidence about the feature. Registering `toolsStore` on the store registry
// would make them writable; that is a product-side change and is named in this
// wave's report rather than made here.
// ---------------------------------------------------------------------------

/** Tool calls in the shape `ToolCall` (stores/toolsStore.ts:57) declares. */
const TOOL_CALLS = [
  {
    id: 'tc-1',
    toolName: 'read_file',
    input: { path: '/srv/rigrun/go-server/internal/chat/artifact.go' },
    status: 'complete',
    output: 'package chat\n\ntype Artifact struct { /* ... */ }',
    durationMs: 450,
  },
  {
    id: 'tc-2',
    toolName: 'web_search',
    input: { query: 'FCOS ConvNeXt thermal detection' },
    status: 'complete',
    output: 'Three results.',
    durationMs: 1500,
  },
  {
    id: 'tc-3',
    toolName: 'execute_code',
    input: { language: 'python', code: 'print(1/0)' },
    status: 'error',
    output: 'ZeroDivisionError: division by zero',
    isError: true,
    durationMs: 90,
  },
];

async function transcriptWithToolCalls(page: import('@playwright/test').Page) {
  await page.goto('/');
  await startConversation(page, 'Use your tools.');
  await seedMessages(page, [
    { role: 'user', text: 'Read that file, search, and run the snippet.' },
    { role: 'assistant', text: 'Done — here is what the tools returned.', metadata: { toolCalls: TOOL_CALLS } },
  ]);
}

test.describe('Feature: Tool Use -- ToolCallBlock', () => {
  test.beforeEach(async ({ page }) => {
    await pinBackend(page);
    await mockChatBackend(page);
  });

  test('one collapsed block renders per tool call, summarised by name and first input', async ({ page }) => {
    await transcriptWithToolCalls(page);

    // `formatToolName` turns read_file into "Read File", and the summary is
    // `${name}: ${firstInputValue}` truncated at 60 characters.
    const blocks = page.locator('button[aria-label="Expand tool call"]');
    await expect(blocks).toHaveCount(TOOL_CALLS.length);
    await expect(blocks.first()).toHaveAttribute('aria-expanded', 'false');

    await expect(page.getByText('Read File: /srv/rigrun/go-server/internal/chat/artifact.go')).toBeVisible();
    await expect(page.getByText('Web Search: FCOS ConvNeXt thermal detection')).toBeVisible();
    await expect(page.getByText('Execute Code: python')).toBeVisible();
  });

  test('the duration label switches from ms to s at one second', async ({ page }) => {
    await transcriptWithToolCalls(page);

    // Was "duration label formatting follows ms/s convention", which listed the
    // rule in a comment and then asserted that `GET /v1/tools` returned 200.
    // The rule is `durationMs < 1000 ? '{ms}ms' : '{s}s'` with one decimal, and
    // the fixture above straddles it deliberately: 450, 1500 and 90.
    const list = page.locator('[role="log"]');
    await expect(list.getByText('450ms', { exact: true })).toBeVisible();
    await expect(list.getByText('1.5s', { exact: true })).toBeVisible();
    await expect(list.getByText('90ms', { exact: true })).toBeVisible();
  });

  test('expanding a block reveals its input and output, and collapsing hides them', async ({ page }) => {
    await transcriptWithToolCalls(page);

    const first = page.locator('button[aria-label="Expand tool call"]').first();
    await first.click();

    const expanded = page.locator('button[aria-label="Collapse tool call"]').first();
    await expect(expanded).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByText('Input', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Output', { exact: true }).first()).toBeVisible();
    // The input is rendered as pretty-printed JSON of `toolCall.input`.
    await expect(page.getByText('"path": "/srv/rigrun/go-server/internal/chat/artifact.go"')).toBeVisible();
    await expect(page.getByText('type Artifact struct')).toBeVisible();

    await expanded.click();
    await expect(page.locator('button[aria-label="Collapse tool call"]')).toHaveCount(0);
    await expect(page.getByText('type Artifact struct')).toHaveCount(0);
  });

  test('a failed tool call is labelled Error rather than Output', async ({ page }) => {
    await transcriptWithToolCalls(page);

    // `isError` is the only thing that distinguishes the two, and the old spec
    // only ever described the SVG paths involved in a comment. Expand the third
    // block — the one whose status is 'error'.
    const blocks = page.locator('button[aria-label="Expand tool call"]');
    await blocks.nth(2).click();

    await expect(page.getByText('Error', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('ZeroDivisionError: division by zero')).toBeVisible();
  });
});
