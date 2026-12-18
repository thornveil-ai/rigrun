// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, type Page } from '@playwright/test';
import { bypassOnboarding, waitForAppReady } from './helpers/expose-stores';

// ---------------------------------------------------------------------------
// Response Quality E2E Tests
//
// Validates that the AI correctly identifies as RigRun and does not
// regurgitate user profile data or hallucinate on identity queries.
// These tests catch regressions where small local models (1B-3B) produce
// embarrassing responses on conversational/identity queries.
//
// Prerequisites:
//   - Go backend running with the latest code (go build && ./serve)
//   - Ollama running with at least one model installed
// ---------------------------------------------------------------------------

// Uses baseURL from playwright.config.ts (http://localhost:3456)
// Override with APP_URL env var for integration testing against real backends
const APP_URL = process.env.APP_URL || '/';
const RESPONSE_TIMEOUT = 60_000; // 60s — local models can be slow

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function sendAndWaitForReply(page: Page, text: string): Promise<string> {
  // Type message into the Tiptap WYSIWYG editor
  const editor = page.locator('.tiptap-editor, [contenteditable="true"]').first();
  await editor.click();
  await editor.fill(text);
  await page.keyboard.press('Enter');

  // Wait for streaming to complete by watching for the stop button to disappear
  // or for a new assistant message to fully render.
  await page.waitForTimeout(2_000); // Initial wait for streaming to start

  // Wait for streaming cursor to disappear (response complete)
  try {
    await page.waitForSelector('.streaming-cursor', { state: 'detached', timeout: RESPONSE_TIMEOUT });
  } catch {
    // Streaming cursor may already be gone if response was cached/fast
  }

  // Get the last assistant message bubble content
  // Messages use data-message-id and role="article" with aria-label="Assistant said"
  const messages = page.locator('[role="article"][aria-label="Assistant said"]');
  const lastMessage = messages.last();
  await lastMessage.waitFor({ state: 'visible', timeout: 10_000 });
  return (await lastMessage.textContent()) ?? '';
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Response Quality — Identity & Conversational', () => {
  // These tests require a running Go backend with Ollama to generate responses.
  //
  // FINISH.md P4-14. There was an `eslint-disable-next-line
  // playwright/no-skipped-test` here, and it suppressed nothing:
  // eslint-plugin-playwright is not in package.json, so no config defines that
  // rule, and ESLint reported "Definition for rule
  // 'playwright/no-skipped-test' was not found" AT the disable comment. Five of
  // the eighty-four errors in eslint-baseline.json were exactly that. A disable
  // for a rule that does not exist is not a suppression, it is a lint error
  // wearing the costume of one, so it is gone rather than repaired.
  //
  // Measured 2026-08-24 against eslint-plugin-playwright 2.11.0 in a scratch
  // clone, because "would the rule fire here" is a question with an answer:
  //
  //   default options            1 error across all 23 spec files, and it is
  //                              chat-performance.spec.ts:240 — a conditional,
  //                              documented environment gate. The rule does not
  //                              distinguish `test.skip(cond, reason)` from a
  //                              dead `test.skip('title')`, so enforcing it as
  //                              shipped means either deleting a legitimate
  //                              gate or writing a fresh disable comment, which
  //                              is how this mess started.
  //
  //   { allowConditional: true } 0 errors across all 23 files; still errors on
  //                              every unconditional form. That is the correct
  //                              rule for this suite and the configuration to
  //                              use if the plugin is adopted — see the Wave
  //                              21A report for why it was not installed in the
  //                              same change.
  test.skip(() => !process.env.RIGRUN_BACKEND, 'Requires running Go backend + Ollama (set RIGRUN_BACKEND=1)');

  test.beforeEach(async ({ page }) => {
    await bypassOnboarding(page);
    await page.goto('/');
    // Wait for the app to fully load
    await waitForAppReady(page);
  });

  test('identity: "Tell me about yourself" returns RigRun identity', async ({ page }) => {
    const response = await sendAndWaitForReply(page, 'Tell me about yourself');
    const lower = response.toLowerCase();

    // Must identify as RigRun
    expect(lower).toContain('rigrun');

    // Must NOT regurgitate user profile data
    expect(lower).not.toContain('defense/intelligence');
    expect(lower).not.toContain('professional role');
    expect(lower).not.toContain('their role');
  });

  test('identity: "Who are you?" returns RigRun + Thornveil', async ({ page }) => {
    const response = await sendAndWaitForReply(page, 'Who are you?');
    const lower = response.toLowerCase();

    expect(lower).toContain('rigrun');
    expect(lower).toContain('thornveil');
  });

  test('identity: "What can you do?" returns capabilities not profile', async ({ page }) => {
    const response = await sendAndWaitForReply(page, 'What can you do?');
    const lower = response.toLowerCase();

    // Should describe capabilities, not user profile
    expect(lower).not.toContain('defense/intelligence');
    expect(lower).not.toContain('professional role');
  });

  test('factual: "What is the capital of France?" still works', async ({ page }) => {
    const response = await sendAndWaitForReply(page, 'What is the capital of France?');
    const lower = response.toLowerCase();

    expect(lower).toContain('paris');
  });

  test('factual: "What is 2+2?" returns correct answer', async ({ page }) => {
    const response = await sendAndWaitForReply(page, 'What is 2+2?');
    const lower = response.toLowerCase();

    expect(lower).toContain('4');
  });
});
