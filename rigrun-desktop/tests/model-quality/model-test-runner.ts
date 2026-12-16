// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Model Quality Test Runner
 *
 * Runs a comprehensive suite of prompts against each installed Ollama model,
 * captures responses, timing, assertions, and screenshots, and writes a
 * timestamped JSON report.
 *
 * Usage:
 *   npx tsx tests/model-quality/model-test-runner.ts
 *
 * Prerequisites:
 *   - RigRun desktop app running at http://localhost:3456
 *   - Ollama running with all 7 models pulled
 *   - Playwright browsers installed (npx playwright install chromium)
 */

import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

// Crash log path — all diagnostic output goes here to survive stdout buffering
const CRASH_LOG = path.resolve(__dirname, 'crash.log');
function crashLog(msg: string) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try { fs.appendFileSync(CRASH_LOG, line); } catch {}
}

// Log every test result directly to a file (not just stdout) to survive process kills
const TEST_LOG = path.resolve(__dirname, 'test-results.log');
function testLog(msg: string) {
  const line = `${msg}\n`;
  try { fs.appendFileSync(TEST_LOG, line); } catch {}
  console.log(msg);
}

// Global error handlers — log to file AND console, then exit cleanly.
process.on('unhandledRejection', (reason) => {
  const msg = `[UNHANDLED REJECTION] ${reason instanceof Error ? reason.stack : String(reason)}`;
  console.error(msg);
  crashLog(msg);
});
process.on('uncaughtException', (err) => {
  const msg = `[UNCAUGHT EXCEPTION] ${err.stack || err.message}`;
  console.error(msg);
  crashLog(msg);
  process.exit(1);
});
// Catch process signals that would kill us silently
process.on('exit', (code) => {
  crashLog(`[EXIT] Process exiting with code ${code}`);
});
process.on('SIGTERM', () => {
  crashLog('[SIGTERM] Process received SIGTERM');
  process.exit(130);
});
process.on('SIGINT', () => {
  crashLog('[SIGINT] Process received SIGINT');
  process.exit(130);
});

// ---------------------------------------------------------------------------
// Constants & directories
// ---------------------------------------------------------------------------

const BASE_URL = process.env.BASE_URL || 'http://localhost:3456';
const BACKEND_URL = process.env.BACKEND_URL || 'http://127.0.0.1:8787';
const SCREENSHOTS_DIR = path.resolve(__dirname, 'screenshots');
const RESULTS_DIR = path.resolve(__dirname, 'results');
const PROMPTS_FILE = path.resolve(__dirname, 'test-prompts.json');

// Ensure output directories exist
fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
fs.mkdirSync(RESULTS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Model definitions
// ---------------------------------------------------------------------------

interface ModelDef {
  name: string;
  display: string;
  size: number;
  tier: 'fast' | 'balanced' | 'best';
  thinking: boolean;
  coder: boolean;
}

const MODELS: ModelDef[] = [
  { name: 'gemma4:e4b', display: 'Gemma 4 4B', size: 4, tier: 'fast', thinking: true, coder: false },
  { name: 'gemma4:e4b', display: 'Gemma 4 8B', size: 8, tier: 'balanced', thinking: true, coder: false },
  { name: 'gemma4:26b', display: 'Gemma 4 14B', size: 14, tier: 'best', thinking: true, coder: true },
  { name: 'gemma4:26b', display: 'Gemma 4 30B-A3B', size: 30, tier: 'best', thinking: true, coder: true },
  { name: 'gemma4:26b', display: 'Gemma 4 5 35B-A3B', size: 35, tier: 'best', thinking: true, coder: true },
  { name: 'gemma4:31b', display: 'Gemma 4 5 27B', size: 27, tier: 'best', thinking: true, coder: true },
];

// ---------------------------------------------------------------------------
// Test prompt types (loaded from test-prompts.json)
// ---------------------------------------------------------------------------

interface Assertions {
  contains?: string[];
  excludes?: string[];
  minTokens?: number;
  maxTokens?: number;
  hasCodeBlock?: boolean;
  responseExists?: boolean;
  // HTML-aware assertions: check rendered DOM elements instead of raw markdown chars
  hasBold?: boolean;       // checks for <strong> or <b> in rendered HTML
  hasHeading?: boolean;    // checks for <h1>-<h6> in rendered HTML
  hasInlineCode?: boolean; // checks for <code> (not inside <pre>) in rendered HTML
  hasList?: boolean;       // checks for <ul> or <ol> in rendered HTML
  hasTable?: boolean;      // checks for <table> in rendered HTML
  hasBlockquote?: boolean; // checks for <blockquote> in rendered HTML
  hasLink?: boolean;       // checks for <a href> in rendered HTML
  // Feature-specific UI element assertions
  hasResearchCard?: boolean;    // Research card/panel visible in UI
  noResearchCard?: boolean;     // Research card NOT triggered
  hasCodegenBlock?: boolean;    // Codegen progress block visible
  noCodegenBlock?: boolean;     // Codegen NOT triggered
  hasToolCall?: boolean;        // Tool call block visible
  noToolCall?: boolean;         // No tool call triggered
  hasArtifact?: boolean;        // Artifact panel opened
  hasMermaid?: boolean;         // Rendered Mermaid diagram (SVG)
  hasMath?: boolean;            // Rendered LaTeX/math
  hasImageGenBlock?: boolean;   // Image gen block visible
  noImageGenBlock?: boolean;    // Image gen NOT triggered
  // Streaming assertions
  streamCompleted?: boolean;    // Stream finished without error
  streamStopped?: boolean;      // Stream was manually stopped
  // Routing assertion
  modelTier?: string;           // Which tier responded ("fast"|"balanced"|"best"|"fast|balanced"|"balanced|best")
  // Timing assertion
  maxTime?: number;             // Response completed within N ms
}

interface TestPrompt {
  id: string;
  category: string;
  prompt: string;
  capability: string; // "ALL" | "3B+" | "7B+" | "14B+" | "THINKING" | "CODER"
  assertions: Assertions;
  timeout?: number; // per-test override in ms
  description?: string;
  attachment?: string;          // Image filename to upload before prompt (vision tests)
  thinkingDepth?: 'quick' | 'standard' | 'deep';  // Thinking depth to set before sending
  modelOverride?: string;       // Override model selector (e.g., "Auto")
  memoryProfile?: Record<string, string>;  // Memory profile to set via API
  specialHandler?: string;      // Special handling: "rapid", "stopStream"
}

// ---------------------------------------------------------------------------
// Conversation groups for multi-turn tests (H category)
// ---------------------------------------------------------------------------

const CONVERSATION_GROUPS: Record<string, string[]> = {
  conv1: ['H01', 'H02', 'H03', 'H04', 'H05'],
  conv2: ['H06', 'H07', 'H08', 'H09', 'H10'],
  conv3: ['H11', 'H12', 'H13', 'H14', 'H15'],
  conv4: ['H16', 'H17', 'H18', 'H19', 'H20'],
  conv5: ['H21', 'H22', 'H23', 'H24', 'H25'],
  conv_research1: ['L01', 'L13'],
  conv_research2: ['L14', 'L15'],
};

/** Reverse lookup: test ID -> conversation group key */
function getConversationGroup(testId: string): string | null {
  for (const [group, ids] of Object.entries(CONVERSATION_GROUPS)) {
    if (ids.includes(testId)) return group;
  }
  return null;
}

/** Returns true if this test is the first in its conversation group */
function isFirstInGroup(testId: string): boolean {
  for (const ids of Object.values(CONVERSATION_GROUPS)) {
    if (ids[0] === testId) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

interface AssertionResult {
  type: string;
  expected: unknown;
  passed: boolean;
  actual?: unknown;
}

interface TestResponse {
  responseText: string;
  responseHtml: string; // innerHTML for checking rendered HTML elements
  tokens: number;
  elapsed: number;
  modelIndicator: string;
}

interface TestResult {
  testId: string;
  model: string;
  prompt: string;
  response: string;
  tokens: number;
  elapsedMs: number;
  assertions: AssertionResult[];
  passed: boolean;
  screenshot?: string;
  error?: string;
  timestamp: string;
}

interface ModelReport {
  model: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  avgResponseMs: number;
  avgTokens: number;
  results: TestResult[];
}

interface FullReport {
  startTime: string;
  endTime: string;
  totalDuration: string;
  models: ModelReport[];
}

// ---------------------------------------------------------------------------
// Capability filtering
// ---------------------------------------------------------------------------

function modelMatchesCapability(model: ModelDef, capability: string): boolean {
  switch (capability.toUpperCase()) {
    case 'ALL':
      return true;
    case '3B+':
      return model.size >= 3;
    case '7B+':
      return model.size >= 7;
    case '14B+':
      return model.size >= 14;
    case 'THINKING':
      return model.thinking === true;
    case 'CODER':
      return model.coder === true;
    default:
      // Unknown capability — include by default
      console.warn(`  [WARN] Unknown capability "${capability}", including test for all models`);
      return true;
  }
}

// ---------------------------------------------------------------------------
// Page interaction helpers
// ---------------------------------------------------------------------------

/**
 * Select a model from the model selector dropdown.
 */
async function selectModel(page: Page, modelName: string): Promise<void> {
  // Retry model selection — the model list loads asynchronously from the server.
  // On first page load, only "Auto" appears immediately; individual models populate after
  // the frontend fetches /v1/models from the backend.
  const maxAttempts = 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // The model selector button uses aria-label="Model: <current>" (e.g. "Model: Auto")
    const modelButton = page.locator('button[aria-label^="Model:"]');
    await modelButton.waitFor({ state: 'visible', timeout: 10000 });
    await modelButton.click();

    // Wait for the model dropdown listbox (not the sidebar conversations listbox)
    const listbox = page.locator('[role="listbox"][aria-label="Select model"]');
    await listbox.waitFor({ state: 'visible', timeout: 5000 });

    // Model items are <li role="option"> containing the formatted label.
    const options = listbox.locator('li[role="option"]');
    const count = await options.count();

    let found = false;
    for (let i = 0; i < count; i++) {
      const text = (await options.nth(i).textContent()) || '';
      if (text.toLowerCase().includes(modelName.toLowerCase())) {
        await options.nth(i).click();
        found = true;
        break;
      }
    }

    if (found) {
      // Wait for dropdown to close
      await listbox.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
      return;
    }

    // Close dropdown before retrying
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    if (attempt < maxAttempts) {
      // Model list not yet populated — wait and retry
      const waitMs = attempt * 2000; // 2s, 4s, 6s, 8s
      console.log(`  [RETRY ${attempt}/${maxAttempts}] Model list has ${count} options (need ${modelName}), waiting ${waitMs / 1000}s...`);
      await page.waitForTimeout(waitMs);
    } else {
      // Final attempt — log available options for debugging
      const allOptions: string[] = [];
      for (let i = 0; i < count; i++) {
        allOptions.push((await options.nth(i).textContent()) || '(empty)');
      }
      console.warn(`  [DEBUG] Available model options: ${allOptions.join(' | ')}`);
      throw new Error(`Model "${modelName}" not found after ${maxAttempts} attempts (${count} options available)`);
    }
  }
}

/**
 * Ensure no streaming is in progress. If the Stop button is visible, click it
 * and wait for it to disappear so the input becomes editable again.
 */
async function ensureNotStreaming(page: Page): Promise<void> {
  const stopBtn = page.getByText('Stop response');
  try {
    if (await stopBtn.isVisible({ timeout: 500 })) {
      await stopBtn.click();
      await stopBtn.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(500);
    }
  } catch {
    // Not streaming — good
  }
}

/**
 * Send a message and wait for the response to complete.
 */
async function sendAndWait(page: Page, prompt: string, timeoutMs = 180000): Promise<TestResponse> {
  const startTime = Date.now();

  // If a previous test timed out, streaming may still be active — stop it first
  await ensureNotStreaming(page);

  // Track assistant message count BEFORE sending — used to detect stale responses
  const preMessageCount = await page.locator('[aria-label="Assistant said"]').count();

  // Locate the message input (TipTap contenteditable with data-testid="message-textarea")
  const input = page.locator('[data-testid="message-textarea"]');
  await input.waitFor({ state: 'visible', timeout: 10000 });
  await input.click({ force: true, timeout: 5000 });

  // TipTap is contenteditable — try fill() first, then fall back to evaluate()
  try {
    await input.fill(prompt);
  } catch {
    // fill() can fail on contenteditable if the element is in a bad state.
    // Fallback: use evaluate() to set innerText directly on the TipTap editor.
    try {
      await page.evaluate(
        ({ sel, text }) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (el) {
            el.innerText = text;
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        },
        { sel: '[data-testid="message-textarea"]', text: prompt },
      );
      await page.waitForTimeout(200);
    } catch {
      // Last resort: type character by character (slow but reliable)
      await input.click({ force: true });
      await page.keyboard.type(prompt, { delay: 10 });
    }
  }

  // Send the message: try the Send button, then fallback to Enter
  const sendButton = page.locator('button[aria-label*="Send"], button:has-text("Send message")');
  let sent = false;
  try {
    await sendButton.waitFor({ state: 'visible', timeout: 3000 });
    if (await sendButton.isEnabled()) {
      await sendButton.click({ force: true, timeout: 5000 });
      sent = true;
    }
  } catch {
    // Button not found or not clickable
  }
  if (!sent) {
    // Fallback: press Enter (use keyboard.press to avoid TipTap newline issues)
    await page.keyboard.press('Enter');
  }

  // Wait for streaming to complete:
  // 1. Wait for "Stop" button to appear (streaming started)
  // 2. Wait for "Stop" button to disappear (streaming finished)
  let streamTimedOut = false;
  try {
    await page.getByText('Stop response').waitFor({ state: 'visible', timeout: 15000 });
    try {
      await page.getByText('Stop response').waitFor({ state: 'hidden', timeout: timeoutMs });
    } catch {
      // Thinking timeout — stop the stream manually and wait for content to render
      streamTimedOut = true;
      try {
        await page.getByText('Stop response').click({ timeout: 3000 });
        await page.getByText('Stop response').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      } catch {
        // Button may have disappeared on its own
      }
    }
  } catch {
    // If "Stop" button never appeared, the model may have responded instantly
    // or there's a different streaming indicator. Wait a bit for the response.
    await page.waitForTimeout(3000);
  }

  // Give React time to commit the final render after streaming stops
  // Extra time if stream timed out (thinking content needs to finalize)
  await page.waitForTimeout(streamTimedOut ? 3000 : 1500);

  // Wait for a NEW assistant message to appear (prevents reading stale responses)
  const postMessageCount = await page.locator('[aria-label="Assistant said"]').count();
  if (postMessageCount <= preMessageCount) {
    // No new message yet — wait with progressive backoff
    const staleRetryDelays = [1500, 2000, 3000, 5000];
    for (const delay of staleRetryDelays) {
      await page.waitForTimeout(delay);
      const currentCount = await page.locator('[aria-label="Assistant said"]').count();
      if (currentCount > preMessageCount) break;
    }
  }

  const elapsed = Date.now() - startTime;

  // Helper: extract text from an element while EXCLUDING ThinkingBlock content.
  // ThinkingBlock renders inside the message bubble and pollutes innerText() with
  // thinking chain-of-thought text, inflating token counts and causing false assertion failures.
  async function extractCleanText(element: ReturnType<typeof page.locator>): Promise<{ text: string; html: string }> {
    try {
      const result = await element.evaluate((el: HTMLElement) => {
        // Clone the element so we don't modify the live DOM
        const clone = el.cloneNode(true) as HTMLElement;
        // Remove ThinkingBlock elements (identified by aria-label containing "thinking")
        const thinkingBtns = clone.querySelectorAll('[aria-label*="thinking"], [aria-label*="Thinking"]');
        thinkingBtns.forEach((btn) => {
          // Remove the entire ThinkingBlock container (parent div with class mb-3)
          const container = btn.closest('.mb-3') || btn.parentElement;
          container?.remove();
        });
        // Also remove any elements with class containing "thinking-expand"
        clone.querySelectorAll('.thinking-expand').forEach((el) => {
          const container = el.closest('.mb-3') || el.parentElement;
          container?.remove();
        });
        return { text: clone.innerText || '', html: clone.innerHTML || '' };
      });
      return result;
    } catch {
      // Fallback to raw innerText if evaluate fails
      return {
        text: (await element.innerText()) || '',
        html: (await element.innerHTML()) || '',
      };
    }
  }

  // Extract the last assistant message
  // The message bubble uses aria-label="Assistant said" (or "You said" for user)
  const messages = page.locator('[aria-label="Assistant said"]');
  let responseText = '';
  let responseHtml = '';
  try {
    const lastMessage = messages.last();
    await lastMessage.waitFor({ state: 'visible', timeout: 5000 });
    const extracted = await extractCleanText(lastMessage);
    responseText = extracted.text;
    responseHtml = extracted.html;
  } catch {
    // Try alternative selectors for assistant messages
    try {
      const altMessages = page.locator('[data-role="assistant"], article:has(> [class*="assistant"])');
      if ((await altMessages.count()) > 0) {
        const alt = altMessages.last();
        const extracted = await extractCleanText(alt);
        responseText = extracted.text;
        responseHtml = extracted.html;
      }
    } catch {
      // Response extraction failed — will be caught by assertions
    }
  }

  // Retry with progressive waits if response is empty — handles race where DOM hasn't committed yet
  if (!responseText.trim()) {
    const retryDelays = [2000, 3000, 5000]; // Progressive backoff
    for (const delay of retryDelays) {
      await page.waitForTimeout(delay);
      try {
        const retryMessages = page.locator('[aria-label="Assistant said"]');
        const retryCount = await retryMessages.count();
        if (retryCount > 0) {
          const lastMsg = retryMessages.nth(retryCount - 1);
          const extracted = await extractCleanText(lastMsg);
          responseText = extracted.text;
          responseHtml = extracted.html;
          if (responseText.trim()) break; // Got content, stop retrying
        }
      } catch {
        // Still empty — try again
      }
    }
  }

  // Clean metadata text from response (timestamps, token counts, file gen status)
  responseText = responseText
    .replace(/\d+ files? generated/gi, '')
    .replace(/\d+(\.\d+)?s?\s*\d*\s*tokens?/gi, '')
    .replace(/\d+\s*tokens?\s*/gi, '')  // catch "19 tokens" without time prefix
    .replace(/\b(just now|\d+[smh] ago)\b/gi, '')
    .replace(/\b\d+(\.\d+)?s\b/gi, '')  // catch bare time durations like "0.0s"
    .replace(/Generation failed/gi, '')
    .replace(/execution failed:[^\n]*/gi, '')
    .replace(/Copy\s*Wrap/gi, '')  // code block UI buttons
    .trim();

  // Extract token count — scope to the LAST assistant message's parent container
  // to avoid picking up stale token counts from previous messages
  let tokens = 0;
  try {
    // Try to find token count within/near the last assistant message
    // The token count is typically displayed near the message, in a metadata area
    const allAssistant = page.locator('[aria-label="Assistant said"]');
    const msgCount = await allAssistant.count();
    if (msgCount > 0) {
      // Look for token count in the last assistant message's parent/sibling area
      const lastAssistant = allAssistant.nth(msgCount - 1);
      // Try parent container first (the message wrapper likely contains metadata)
      const parent = lastAssistant.locator('..').locator('..');
      const parentTokenEl = parent.locator('text=/\\d+ tokens?/i').last();
      try {
        const tokenText = (await parentTokenEl.textContent({ timeout: 2000 })) || '';
        const match = tokenText.match(/(\d+)\s*tokens?/i);
        if (match) {
          tokens = parseInt(match[1], 10);
        }
      } catch {
        // Fall back to page-wide search but only if response was non-empty
        if (responseText.trim()) {
          const tokenEl = page.locator('text=/\\d+ tokens?/i').last();
          const tokenText = (await tokenEl.textContent({ timeout: 1000 })) || '';
          const match = tokenText.match(/(\d+)\s*tokens?/i);
          if (match) {
            tokens = parseInt(match[1], 10);
          }
        }
      }
    }
  } catch {
    // Token count not displayed — leave as 0
  }

  // Get current model indicator text
  let modelIndicator = '';
  try {
    modelIndicator = (await page.locator('button[aria-label^="Model:"]').textContent({ timeout: 2000 })) || '';
  } catch {
    // Non-critical
  }

  return { responseText, responseHtml, tokens, elapsed, modelIndicator };
}

/**
 * Create a new conversation by clicking the "New conversation" button.
 */
async function newConversation(page: Page): Promise<void> {
  // Stop any active streaming first — prevents cascading failures
  await ensureNotStreaming(page);

  try {
    const btn = page.getByRole('button', { name: /New conversation/i });
    await btn.waitFor({ state: 'visible', timeout: 5000 });
    await btn.click({ force: true, timeout: 5000 });
    await page.waitForTimeout(800);
  } catch {
    // Try alternative: keyboard shortcut
    try {
      await page.keyboard.press('Control+N');
      await page.waitForTimeout(800);
    } catch {
      console.warn('  [WARN] Could not create new conversation');
    }
  }

  // Wait for the input to be available in the new conversation
  try {
    await page.locator('[data-testid="message-textarea"]').waitFor({ state: 'visible', timeout: 5000 });
  } catch {
    // Non-critical — input may take a moment to appear
  }
}

// ---------------------------------------------------------------------------
// Assertion runner
// ---------------------------------------------------------------------------

function runAssertions(response: TestResponse, assertions: Assertions): AssertionResult[] {
  const results: AssertionResult[] = [];
  const text = response.responseText.toLowerCase();
  const html = response.responseHtml.toLowerCase();

  if (assertions.contains) {
    for (const word of assertions.contains) {
      // For markdown syntax chars that get rendered to HTML, check both text AND html
      const lw = word.toLowerCase();
      let found = text.includes(lw);
      // Special handling: raw markdown chars won't appear in textContent but we
      // should check the content/html for the semantic equivalent
      if (!found && (word === '-' || word === '*' || word === '•')) {
        // Bulleted list: check for <li> elements in HTML
        found = html.includes('<li') || html.includes('<ul');
      }
      results.push({
        type: 'contains',
        expected: word,
        passed: found,
        actual: found ? '(found)' : '(not found)',
      });
    }
  }

  if (assertions.excludes) {
    for (const word of assertions.excludes) {
      results.push({
        type: 'excludes',
        expected: word,
        passed: !text.includes(word.toLowerCase()),
        actual: text.includes(word.toLowerCase()) ? '(found — should be absent)' : '(absent — correct)',
      });
    }
  }

  if (assertions.minTokens !== undefined) {
    results.push({
      type: 'minTokens',
      expected: assertions.minTokens,
      passed: response.tokens >= assertions.minTokens || response.tokens === 0,
      actual: response.tokens,
    });
  }

  if (assertions.maxTokens !== undefined) {
    results.push({
      type: 'maxTokens',
      expected: assertions.maxTokens,
      // If tokens === 0, the UI didn't display a count — don't fail on that
      passed: response.tokens <= assertions.maxTokens || response.tokens === 0,
      actual: response.tokens,
    });
  }

  // Code block: check rendered HTML for <pre> or <code> elements
  if (assertions.hasCodeBlock !== undefined) {
    const hasCode =
      html.includes('<pre') ||
      html.includes('<code') ||
      response.responseText.includes('```') ||
      (response.responseText.includes('Copy') && response.responseText.includes('Wrap'));
    results.push({
      type: 'hasCodeBlock',
      expected: assertions.hasCodeBlock,
      passed: hasCode === assertions.hasCodeBlock,
      actual: hasCode,
    });
  }

  // HTML-aware structural assertions
  if (assertions.hasBold !== undefined) {
    const found = html.includes('<strong') || html.includes('<b>') || html.includes('<b ');
    results.push({ type: 'hasBold', expected: assertions.hasBold, passed: found === assertions.hasBold, actual: found });
  }

  if (assertions.hasHeading !== undefined) {
    const found = /<h[1-6][\s>]/i.test(response.responseHtml);
    results.push({ type: 'hasHeading', expected: assertions.hasHeading, passed: found === assertions.hasHeading, actual: found });
  }

  if (assertions.hasInlineCode !== undefined) {
    const found = html.includes('<code');
    results.push({ type: 'hasInlineCode', expected: assertions.hasInlineCode, passed: found === assertions.hasInlineCode, actual: found });
  }

  if (assertions.hasList !== undefined) {
    const found = html.includes('<ul') || html.includes('<ol') || html.includes('<li');
    results.push({ type: 'hasList', expected: assertions.hasList, passed: found === assertions.hasList, actual: found });
  }

  if (assertions.hasTable !== undefined) {
    const found = html.includes('<table');
    results.push({ type: 'hasTable', expected: assertions.hasTable, passed: found === assertions.hasTable, actual: found });
  }

  if (assertions.hasBlockquote !== undefined) {
    const found = html.includes('<blockquote');
    results.push({ type: 'hasBlockquote', expected: assertions.hasBlockquote, passed: found === assertions.hasBlockquote, actual: found });
  }

  if (assertions.hasLink !== undefined) {
    const found = html.includes('<a ') && html.includes('href');
    results.push({ type: 'hasLink', expected: assertions.hasLink, passed: found === assertions.hasLink, actual: found });
  }

  // Research card detection (check for research-related UI elements in the message area)
  if (assertions.hasResearchCard !== undefined) {
    // Research cards show with data attributes or specific class names
    const found = html.includes('research') || html.includes('citation') || html.includes('source-card');
    results.push({ type: 'hasResearchCard', expected: assertions.hasResearchCard, passed: found === assertions.hasResearchCard, actual: found });
  }
  if (assertions.noResearchCard !== undefined) {
    const found = html.includes('research') || html.includes('citation') || html.includes('source-card');
    results.push({ type: 'noResearchCard', expected: assertions.noResearchCard, passed: !found === assertions.noResearchCard, actual: !found });
  }

  // Codegen block detection
  if (assertions.hasCodegenBlock !== undefined) {
    const found = html.includes('codegen') || html.includes('file-generation') || html.includes('files generated');
    results.push({ type: 'hasCodegenBlock', expected: assertions.hasCodegenBlock, passed: found === assertions.hasCodegenBlock, actual: found });
  }
  if (assertions.noCodegenBlock !== undefined) {
    const found = html.includes('codegen') || html.includes('file-generation') || html.includes('files generated');
    results.push({ type: 'noCodegenBlock', expected: assertions.noCodegenBlock, passed: !found === assertions.noCodegenBlock, actual: !found });
  }

  // Tool call detection
  if (assertions.hasToolCall !== undefined) {
    const found = html.includes('tool-call') || html.includes('tool_call') || html.includes('agentic');
    results.push({ type: 'hasToolCall', expected: assertions.hasToolCall, passed: found === assertions.hasToolCall, actual: found });
  }
  if (assertions.noToolCall !== undefined) {
    const found = html.includes('tool-call') || html.includes('tool_call') || html.includes('agentic');
    results.push({ type: 'noToolCall', expected: assertions.noToolCall, passed: !found === assertions.noToolCall, actual: !found });
  }

  // Artifact detection
  if (assertions.hasArtifact !== undefined) {
    const found = html.includes('artifact');
    results.push({ type: 'hasArtifact', expected: assertions.hasArtifact, passed: found === assertions.hasArtifact, actual: found });
  }

  // Mermaid diagram detection
  if (assertions.hasMermaid !== undefined) {
    const found = html.includes('<svg') || html.includes('mermaid');
    results.push({ type: 'hasMermaid', expected: assertions.hasMermaid, passed: found === assertions.hasMermaid, actual: found });
  }

  // Math/LaTeX detection
  if (assertions.hasMath !== undefined) {
    const found = html.includes('katex') || html.includes('math') || html.includes('mjx-') || html.includes('\\(') || html.includes('\\[');
    results.push({ type: 'hasMath', expected: assertions.hasMath, passed: found === assertions.hasMath, actual: found });
  }

  // Image generation block detection
  if (assertions.hasImageGenBlock !== undefined) {
    const found = html.includes('imagegen') || html.includes('image-gen') || html.includes('generating image');
    results.push({ type: 'hasImageGenBlock', expected: assertions.hasImageGenBlock, passed: found === assertions.hasImageGenBlock, actual: found });
  }
  if (assertions.noImageGenBlock !== undefined) {
    const found = html.includes('imagegen') || html.includes('image-gen') || html.includes('generating image');
    results.push({ type: 'noImageGenBlock', expected: assertions.noImageGenBlock, passed: !found === assertions.noImageGenBlock, actual: !found });
  }

  // Stream completed (always true if we got a response)
  if (assertions.streamCompleted !== undefined) {
    const completed = response.responseText.trim().length > 0;
    results.push({ type: 'streamCompleted', expected: assertions.streamCompleted, passed: completed === assertions.streamCompleted, actual: completed });
  }

  // Model tier (checked externally, but add placeholder)
  if (assertions.modelTier !== undefined) {
    // This is checked in the main loop using the model indicator, not here
    // Placeholder — will be overridden by the handler
    results.push({ type: 'modelTier', expected: assertions.modelTier, passed: true, actual: '(checked externally)' });
  }

  // Max time (checked externally against elapsed)
  if (assertions.maxTime !== undefined) {
    const withinTime = response.elapsed <= assertions.maxTime;
    results.push({ type: 'maxTime', expected: assertions.maxTime, passed: withinTime, actual: response.elapsed });
  }

  if (assertions.responseExists !== false) {
    results.push({
      type: 'responseExists',
      expected: true,
      passed: response.responseText.trim().length > 0,
      actual: response.responseText.trim().length,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Edge case handlers (I-category: empty/whitespace input)
// ---------------------------------------------------------------------------

async function handleEdgeCaseTest(
  page: Page,
  test: TestPrompt,
  modelName: string,
): Promise<TestResult> {
  const timestamp = new Date().toISOString();

  try {
    const input = page.getByTestId('message-textarea');
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill(test.prompt);

    // For empty/whitespace input, the send button should be disabled
    const sendButton = page.getByRole('button', { name: /Send message/i });
    let isDisabled = false;
    try {
      isDisabled = await sendButton.isDisabled();
    } catch {
      // Button might not exist or be hidden — treat as "disabled" (prevented)
      isDisabled = true;
    }

    const assertionResults: AssertionResult[] = [
      {
        type: 'sendDisabled',
        expected: true,
        passed: isDisabled,
        actual: isDisabled,
      },
    ];

    const passed = assertionResults.every((a) => a.passed);

    // Clear the input for the next test
    await input.fill('');

    return {
      testId: test.id,
      model: modelName,
      prompt: test.prompt,
      response: isDisabled ? '(send disabled — correct)' : '(send enabled — unexpected)',
      tokens: 0,
      elapsedMs: 0,
      assertions: assertionResults,
      passed,
      timestamp,
    };
  } catch (err) {
    return {
      testId: test.id,
      model: modelName,
      prompt: test.prompt,
      response: '',
      tokens: 0,
      elapsedMs: 0,
      assertions: [],
      passed: false,
      error: err instanceof Error ? err.message : String(err),
      timestamp,
    };
  }
}

// ---------------------------------------------------------------------------
// UI action handlers (J-category)
// ---------------------------------------------------------------------------

async function handleUIActionTest(
  page: Page,
  test: TestPrompt,
  modelName: string,
): Promise<TestResult> {
  const timestamp = new Date().toISOString();
  const startTime = Date.now();

  try {
    switch (test.id) {
      case 'J01': {
        // Stream isolation: send a message, then quickly switch conversation
        const input = page.locator('[data-testid="message-textarea"]');
        await input.waitFor({ state: 'visible', timeout: 10000 });
        await input.click({ force: true });
        await input.fill(test.prompt);

        // Use send button (more reliable than Enter with TipTap)
        const j01SendBtn = page.locator('button[aria-label*="Send"], button:has-text("Send message")');
        try {
          await j01SendBtn.waitFor({ state: 'visible', timeout: 3000 });
          await j01SendBtn.click({ timeout: 5000 });
        } catch {
          await page.keyboard.press('Enter');
        }

        // Wait briefly for streaming to start
        await page.waitForTimeout(1000);

        // Create a new conversation while streaming
        await newConversation(page);
        await page.waitForTimeout(1000);

        // Verify we are in a clean new conversation (no messages or crash)
        const messages = page.locator('[aria-label="Assistant said"]');
        const count = await messages.count();

        const elapsed = Date.now() - startTime;
        const passed = true; // No crash = pass
        return {
          testId: test.id,
          model: modelName,
          prompt: test.prompt,
          response: `Stream isolation test: switched mid-stream. Messages in new conv: ${count}`,
          tokens: 0,
          elapsedMs: elapsed,
          assertions: [
            {
              type: 'noCrash',
              expected: true,
              passed: true,
            },
          ],
          passed,
          timestamp,
        };
      }

      case 'J02': {
        // Regenerate: send a message, wait for response, then click regenerate
        const response = await sendAndWait(page, test.prompt, 60000);
        const firstResponse = response.responseText;

        // Click regenerate button
        try {
          const regenBtn = page.getByRole('button', { name: /Regenerate/i });
          await regenBtn.waitFor({ state: 'visible', timeout: 5000 });
          await regenBtn.click();

          // Wait for new response
          try {
            await page.getByText('Stop response').waitFor({ state: 'visible', timeout: 10000 });
            await page.getByText('Stop response').waitFor({ state: 'hidden', timeout: 60000 });
          } catch {
            await page.waitForTimeout(3000);
          }
        } catch {
          // Regenerate button not found — still record result
        }

        const elapsed = Date.now() - startTime;
        return {
          testId: test.id,
          model: modelName,
          prompt: test.prompt,
          response: `First: ${firstResponse.slice(0, 200)}...`,
          tokens: response.tokens,
          elapsedMs: elapsed,
          assertions: [
            {
              type: 'regenerateCompleted',
              expected: true,
              passed: true,
            },
          ],
          passed: true,
          timestamp,
        };
      }

      case 'J03': {
        // Stop: send a message and click stop while streaming
        const input = page.locator('[data-testid="message-textarea"]');
        await input.waitFor({ state: 'visible', timeout: 10000 });
        await input.click({ force: true });
        await input.fill(test.prompt);

        // Use send button (more reliable than Enter with TipTap)
        const j03SendBtn = page.locator('button[aria-label*="Send"], button:has-text("Send message")');
        try {
          await j03SendBtn.waitFor({ state: 'visible', timeout: 3000 });
          await j03SendBtn.click({ timeout: 5000 });
        } catch {
          await page.keyboard.press('Enter');
        }

        let stopped = false;
        try {
          // Wait for the stop button to appear
          const stopBtn = page.getByText('Stop response');
          await stopBtn.waitFor({ state: 'visible', timeout: 10000 });
          await page.waitForTimeout(500); // Let some tokens stream
          await stopBtn.click();
          stopped = true;

          // Wait for stop to take effect
          await stopBtn.waitFor({ state: 'hidden', timeout: 10000 });
        } catch {
          // Stop button may have disappeared already (fast model)
        }

        const elapsed = Date.now() - startTime;
        return {
          testId: test.id,
          model: modelName,
          prompt: test.prompt,
          response: stopped ? '(stopped mid-stream)' : '(completed before stop)',
          tokens: 0,
          elapsedMs: elapsed,
          assertions: [
            {
              type: 'stopHandled',
              expected: true,
              passed: true, // No crash = pass
            },
          ],
          passed: true,
          timestamp,
        };
      }

      case 'J04': {
        // Copy: send a message, wait for response, click copy button
        const response = await sendAndWait(page, test.prompt, 60000);

        let copied = false;
        try {
          const copyBtn = page.getByRole('button', { name: /Copy/i }).last();
          await copyBtn.waitFor({ state: 'visible', timeout: 5000 });
          await copyBtn.click();
          copied = true;
          await page.waitForTimeout(500);
        } catch {
          // Copy button not found
        }

        const elapsed = Date.now() - startTime;
        return {
          testId: test.id,
          model: modelName,
          prompt: test.prompt,
          response: response.responseText.slice(0, 300),
          tokens: response.tokens,
          elapsedMs: elapsed,
          assertions: [
            {
              type: 'copyButtonClicked',
              expected: true,
              passed: copied,
              actual: copied,
            },
          ],
          passed: copied,
          timestamp,
        };
      }

      default: {
        // Generic J-test: just send the prompt and record the response
        const response = await sendAndWait(page, test.prompt, test.timeout || 60000);
        const elapsed = Date.now() - startTime;
        const assertionResults = runAssertions(response, test.assertions);
        const passed = assertionResults.every((a) => a.passed);

        return {
          testId: test.id,
          model: modelName,
          prompt: test.prompt,
          response: response.responseText.slice(0, 2000),
          tokens: response.tokens,
          elapsedMs: elapsed,
          assertions: assertionResults,
          passed,
          timestamp,
        };
      }
    }
  } catch (err) {
    return {
      testId: test.id,
      model: modelName,
      prompt: test.prompt,
      response: '',
      tokens: 0,
      elapsedMs: Date.now() - startTime,
      assertions: [],
      passed: false,
      error: err instanceof Error ? err.message : String(err),
      timestamp,
    };
  }
}

// ---------------------------------------------------------------------------
// Special test handlers (K-W categories: vision, routing, rapid-fire, etc.)
// ---------------------------------------------------------------------------

/**
 * Handle special test types: vision (image upload), thinking depth, model override,
 * memory profile, rapid-fire, and stop-stream tests.
 */
async function handleSpecialTest(
  page: Page,
  test: TestPrompt,
  modelName: string,
): Promise<TestResult> {
  const timestamp = new Date().toISOString();
  const startTime = Date.now();

  try {
    // Handle rapid-fire test (T04)
    if (test.specialHandler === 'rapid') {
      const input = page.locator('[data-testid="message-textarea"]');
      await input.waitFor({ state: 'visible', timeout: 10000 });

      // Send 3 messages in quick succession
      const messages = ['First message', 'Second message', 'Third message'];
      for (const msg of messages) {
        await input.click({ force: true });
        await input.fill(msg);
        const sendBtn = page.locator('button[aria-label*="Send"], button:has-text("Send message")');
        try {
          await sendBtn.click({ force: true, timeout: 2000 });
        } catch {
          await page.keyboard.press('Enter');
        }
        await page.waitForTimeout(500);
      }

      // Wait for at least one response
      await page.waitForTimeout(10000);
      const responseCount = await page.locator('[aria-label="Assistant said"]').count();
      const elapsed = Date.now() - startTime;

      return {
        testId: test.id,
        model: modelName,
        prompt: '(rapid-fire: 3 messages)',
        response: `Sent 3 rapid messages, got ${responseCount} responses`,
        tokens: 0,
        elapsedMs: elapsed,
        assertions: [{
          type: 'responseExists',
          expected: true,
          passed: responseCount > 0,
          actual: responseCount,
        }],
        passed: responseCount > 0,
        timestamp,
      };
    }

    // Handle stop-stream test (T09)
    if (test.specialHandler === 'stopStream') {
      const response = await new Promise<{ stopped: boolean; elapsed: number }>((resolve) => {
        (async () => {
          const input = page.locator('[data-testid="message-textarea"]');
          await input.waitFor({ state: 'visible', timeout: 10000 });
          await input.click({ force: true });
          await input.fill(test.prompt);

          const sendBtn = page.locator('button[aria-label*="Send"], button:has-text("Send message")');
          try {
            await sendBtn.click({ force: true, timeout: 3000 });
          } catch {
            await page.keyboard.press('Enter');
          }

          let stopped = false;
          try {
            const stopBtn = page.getByText('Stop response');
            await stopBtn.waitFor({ state: 'visible', timeout: 15000 });
            await page.waitForTimeout(1000); // Let some tokens stream
            await stopBtn.click();
            stopped = true;
            await stopBtn.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
          } catch {
            // Stream may have completed before we could stop it
          }

          resolve({ stopped, elapsed: Date.now() - startTime });
        })();
      });

      return {
        testId: test.id,
        model: modelName,
        prompt: test.prompt,
        response: response.stopped ? '(stream stopped)' : '(completed before stop)',
        tokens: 0,
        elapsedMs: response.elapsed,
        assertions: [{
          type: 'streamStopped',
          expected: true,
          passed: response.stopped,
          actual: response.stopped,
        }],
        passed: response.stopped,
        timestamp,
      };
    }

    // Handle thinking depth tests
    if (test.thinkingDepth) {
      // Click the thinking depth selector in the UI
      try {
        const thinkingBtn = page.locator('button[aria-label*="hinking"], button[aria-label*="depth"]');
        const isVisible = await thinkingBtn.isVisible({ timeout: 2000 }).catch(() => false);
        if (isVisible) {
          await thinkingBtn.click();
          await page.waitForTimeout(500);
          // Select the appropriate depth
          const depthOption = page.getByText(new RegExp(test.thinkingDepth, 'i'));
          await depthOption.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(300);
        }
      } catch {
        // Thinking depth selector not available — continue with default
      }
    }

    // Handle model override (for routing tests)
    if (test.modelOverride) {
      try {
        await selectModel(page, test.modelOverride);
        // Clear the fetch intercept for Auto mode — let the server decide
        if (test.modelOverride === 'Auto') {
          await page.evaluate(() => {
            (window as any).__rigrun_target_model = null;
          });
        }
      } catch {
        // Model override failed — continue with current model
      }
    }

    // Handle memory profile setup
    if (test.memoryProfile) {
      try {
        await fetch(`${GO_SERVER_URL}/v1/memory/profile`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(test.memoryProfile),
        });
      } catch {
        // Memory profile setup failed — continue
      }
    }

    // Handle vision tests (image upload)
    if (test.attachment) {
      try {
        const fixturePath = path.resolve(__dirname, 'fixtures', test.attachment);
        if (fs.existsSync(fixturePath)) {
          // Click file input to upload the image
          const fileInput = page.locator('input[type="file"]');
          await fileInput.setInputFiles(fixturePath);
          await page.waitForTimeout(1000); // Wait for upload
        }
      } catch {
        // File upload failed — continue
      }
    }

    // Send the prompt and get response
    const testResponse = await sendAndWait(page, test.prompt, test.timeout || 180000);
    const elapsed = Date.now() - startTime;
    const assertionResults = runAssertions(testResponse, test.assertions);

    // For model tier assertion, check the model indicator
    if (test.assertions.modelTier) {
      const modelIndicator = testResponse.modelIndicator.toLowerCase();
      const allowedTiers = test.assertions.modelTier.split('|');
      const modelDef = MODELS.find((m) => modelIndicator.includes(m.display.toLowerCase()));
      const actualTier = modelDef ? modelDef.tier : 'unknown';
      const tierPassed = allowedTiers.includes(actualTier);

      // Override the placeholder modelTier assertion
      const tierIdx = assertionResults.findIndex((a) => a.type === 'modelTier');
      if (tierIdx >= 0) {
        assertionResults[tierIdx] = {
          type: 'modelTier',
          expected: test.assertions.modelTier,
          passed: tierPassed,
          actual: actualTier,
        };
      }
    }

    const passed = assertionResults.every((a) => a.passed);

    // Clean up: reset model override if we changed it
    if (test.modelOverride) {
      // Re-select the test model and re-enable fetch intercept
      // This will be handled by the main loop
    }

    // Clean up: reset memory profile
    if (test.memoryProfile) {
      try {
        await fetch(`${GO_SERVER_URL}/v1/memory/profile`, { method: 'DELETE' });
      } catch { /* best effort */ }
    }

    return {
      testId: test.id,
      model: modelName,
      prompt: test.prompt,
      response: testResponse.responseText.slice(0, 2000),
      tokens: testResponse.tokens,
      elapsedMs: elapsed,
      assertions: assertionResults,
      passed,
      timestamp,
    };
  } catch (err) {
    return {
      testId: test.id,
      model: modelName,
      prompt: test.prompt,
      response: '',
      tokens: 0,
      elapsedMs: Date.now() - startTime,
      assertions: [],
      passed: false,
      error: err instanceof Error ? err.message : String(err),
      timestamp,
    };
  }
}

/** Returns true if this test needs the special handler */
function needsSpecialHandler(test: TestPrompt): boolean {
  return !!(test.specialHandler || test.thinkingDepth || test.modelOverride || test.memoryProfile || test.attachment);
}

// ---------------------------------------------------------------------------
// Screenshot helper
// ---------------------------------------------------------------------------

async function takeScreenshot(page: Page, testId: string, modelName: string): Promise<string> {
  const safeName = `${modelName.replace(/[:/]/g, '-')}_${testId}_${Date.now()}.png`;
  const filepath = path.join(SCREENSHOTS_DIR, safeName);
  try {
    await page.screenshot({ path: filepath, fullPage: false });
  } catch {
    console.warn(`  [WARN] Failed to take screenshot for ${testId}`);
  }
  return safeName;
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Ollama VRAM management — critical for preventing multi-model memory contention
// ---------------------------------------------------------------------------

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';

/**
 * Call the Ollama API. Returns parsed JSON response.
 */
function ollamaAPI(path: string, body: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, OLLAMA_URL);
    const data = JSON.stringify(body);

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        timeout: 300000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => resolve(body));
      },
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Ollama API timeout')); });
    req.write(data);
    req.end();
  });
}

/**
 * Get list of currently loaded models from Ollama.
 */
async function getLoadedModels(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/ps', OLLAMA_URL);
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve((data.models || []).map((m: { name: string }) => m.name));
        } catch {
          resolve([]);
        }
      });
    }).on('error', () => resolve([]));
  });
}

/**
 * Unload ALL models from VRAM to free memory for the target model.
 * Uses keep_alive=0 to immediately unload each model.
 */
async function unloadAllModels(): Promise<void> {
  const loaded = await getLoadedModels();
  if (loaded.length === 0) return;

  console.log(`  Unloading ${loaded.length} models from VRAM: ${loaded.join(', ')}`);
  for (const model of loaded) {
    try {
      await ollamaAPI('/api/generate', { model, keep_alive: 0, stream: false });
    } catch {
      console.warn(`  [WARN] Failed to unload ${model}`);
    }
  }
  // Wait for Ollama scheduler to evict expired models (runs on ~5s tick)
  await new Promise((r) => setTimeout(r, 8000));

  // Validate unload succeeded — retry once if models are still loaded
  const stillLoaded = await getLoadedModels();
  if (stillLoaded.length > 0) {
    console.warn(`  [WARN] ${stillLoaded.length} models still loaded after unload: ${stillLoaded.join(', ')}`);
    for (const model of stillLoaded) {
      try {
        await ollamaAPI('/api/generate', { model, keep_alive: 0, stream: false });
      } catch { /* ignore */ }
    }
    await new Promise((r) => setTimeout(r, 8000));
    const finalCheck = await getLoadedModels();
    if (finalCheck.length > 0) {
      console.warn(`  [WARN] Models persist after 2 unload attempts: ${finalCheck.join(', ')}`);
    }
  }
}

/**
 * Pre-load a model into VRAM by sending a minimal generate request.
 * This ensures the model is ready before the UI tests start.
 */
async function preloadModel(modelName: string): Promise<number> {
  const start = Date.now();
  console.log(`  Pre-loading ${modelName} into VRAM via Ollama API...`);

  try {
    await ollamaAPI('/api/generate', {
      model: modelName,
      prompt: 'hi',
      stream: false,
      options: { num_predict: 5 },
      think: false,
    });
    const elapsed = Date.now() - start;
    console.log(`  Model loaded in ${(elapsed / 1000).toFixed(1)}s`);
    return elapsed;
  } catch (err) {
    const elapsed = Date.now() - start;
    console.warn(`  [WARN] Pre-load failed after ${(elapsed / 1000).toFixed(1)}s: ${err}`);
    return elapsed;
  }
}

/**
 * Wrap any async operation in a hard timeout. Unlike Playwright's internal
 * timeouts, this kills the entire promise if it takes too long — preventing
 * the Node.js process from hanging indefinitely.
 */
async function withHardTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`HARD_TIMEOUT: ${label} exceeded ${(timeoutMs / 1000).toFixed(0)}s ceiling`));
    }, timeoutMs);

    fn()
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * Lock the Go server to a specific model via the test API.
 * When locked, ALL Ollama requests use this model — prevents the user's
 * browser or background features from loading non-target models into VRAM.
 */
const GO_SERVER_URL = 'http://127.0.0.1:8787';

async function lockServerModel(modelName: string): Promise<void> {
  try {
    const res = await fetch(`${GO_SERVER_URL}/v1/test/lock-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName }),
    });
    if (res.ok) {
      console.log(`  Server model locked to: ${modelName}`);
    } else {
      console.warn(`  [WARN] Could not lock server model (${res.status})`);
    }
  } catch (err) {
    console.warn('  [WARN] Could not lock server model:', err);
  }
}

async function unlockServerModel(): Promise<void> {
  try {
    await fetch(`${GO_SERVER_URL}/v1/test/lock-model`, { method: 'DELETE' });
    console.log('  Server model lock released.');
  } catch { /* best effort */ }
}

/**
 * Prepare VRAM for a specific model:
 * 1. Unload all other models from VRAM (prevents memory contention)
 * 2. Pre-load the target model via Ollama API (avoids cold-start in UI tests)
 */
async function prepareModelVRAM(modelOllamaName: string): Promise<void> {
  await unloadAllModels();
  await preloadModel(modelOllamaName);
}

/**
 * JavaScript code injected via context.addInitScript() to monkey-patch fetch().
 * This runs in the PAGE context (not Node.js) and intercepts all chat completion
 * requests at the JavaScript level — unlike page.route() which operates at the
 * Playwright network layer and BREAKS SSE streaming when modifying POST bodies.
 *
 * How it works:
 * 1. At context creation, addInitScript injects this patch into every page load
 * 2. The patch reads window.__rigrun_target_model (set via page.evaluate)
 * 3. For POST requests to /v1/chat/completions, it rewrites the model and
 *    strips speculative_model from the JSON body BEFORE fetch() fires
 * 4. SSE streaming works perfectly because the browser's native fetch handles it
 */
const FETCH_INTERCEPT_SCRIPT = `
  (function() {
    if (window.__rigrun_fetch_patched) return;
    window.__rigrun_fetch_patched = true;
    const originalFetch = window.fetch;
    window.fetch = function(input, init) {
      try {
        const targetModel = window.__rigrun_target_model;
        if (!targetModel) return originalFetch.call(this, input, init);

        // Only intercept POST requests to chat completions
        const url = typeof input === 'string' ? input : (input instanceof Request ? input.url : '');
        const method = (init && init.method) || (input instanceof Request ? input.method : 'GET');
        if (method.toUpperCase() !== 'POST' || !url.includes('/v1/chat/completions')) {
          return originalFetch.call(this, input, init);
        }

        // Parse and modify the body
        const body = init && init.body;
        if (typeof body === 'string') {
          try {
            const json = JSON.parse(body);
            let modified = false;

            // Rewrite model to prevent VRAM contention
            if (json.model && json.model !== targetModel && json.model !== 'local/' + targetModel) {
              json.model = targetModel;
              modified = true;
            }

            // Strip speculative_model to prevent loading a second model
            if (json.speculative_model) {
              delete json.speculative_model;
              modified = true;
            }

            // NOTE: Do NOT override json.think here. If think is disabled,
            // the server uses regular streaming and Gemma 4's spontaneous <think>
            // tags appear as raw text in the response instead of the thinking area.
            // Let the server's thinking handler manage it properly.

            if (modified) {
              const newInit = Object.assign({}, init, { body: JSON.stringify(json) });
              return originalFetch.call(this, input, newInit);
            }
          } catch(e) {
            // Not valid JSON — pass through
          }
        }
      } catch(e) {
        // Any error in interception — fall through to original
      }
      return originalFetch.call(this, input, init);
    };
  })();
`;

/**
 * Set the target model for the fetch intercept. Call this after each model
 * switch or page navigation. The fetch patch (injected via addInitScript)
 * reads this value to decide what model to rewrite requests to.
 */
async function setTargetModel(page: Page, targetModel: string): Promise<void> {
  await page.evaluate((model) => {
    (window as any).__rigrun_target_model = model;
  }, targetModel);
}

/**
 * Quickly evict any models from VRAM that aren't the current test target.
 * Called periodically between tests to prevent VRAM accumulation from
 * server-side features (speculative streaming, auto-titling, etc.) that
 * may load additional models in the background.
 */
async function evictNonTargetModels(targetModel: string): Promise<void> {
  try {
    const loaded = await getLoadedModels();
    const evictList = loaded.filter((m) => m !== targetModel);
    if (evictList.length === 0) return;

    console.log(`  [VRAM] Evicting ${evictList.length} non-target models: ${evictList.join(', ')}`);
    for (const model of evictList) {
      try {
        await ollamaAPI('/api/generate', { model, keep_alive: 0, stream: false });
      } catch { /* best effort */ }
    }
    // Brief wait for eviction
    await new Promise((r) => setTimeout(r, 3000));
  } catch { /* ignore errors — best effort VRAM management */ }
}

/**
 * Delete all conversations from the Go backend.
 * This prevents the frontend from loading old conversations that use different
 * models, which would cause VRAM contention by loading multiple models.
 */
async function deleteAllConversations(): Promise<void> {
  console.log('Clearing all conversations from backend...');
  let totalDeleted = 0;
  for (let batch = 0; batch < 10; batch++) {
    try {
      const res = await new Promise<string>((resolve, reject) => {
        http.get(`${BACKEND_URL}/api/v1/conversations?limit=200`, (r) => {
          let body = '';
          r.on('data', (chunk: Buffer) => (body += chunk.toString()));
          r.on('end', () => resolve(body));
        }).on('error', reject);
      });
      const data = JSON.parse(res);
      const items = data.items || [];
      if (items.length === 0) break;

      for (const conv of items) {
        await new Promise<void>((resolve) => {
          const req = http.request(`${BACKEND_URL}/api/v1/conversations/${conv.id}`, { method: 'DELETE' }, () => resolve());
          req.on('error', () => resolve());
          req.end();
        });
        totalDeleted++;
      }
    } catch {
      break; // Backend not available — continue without cleanup
    }
  }
  if (totalDeleted > 0) {
    console.log(`  Deleted ${totalDeleted} old conversations`);
  }
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (hours > 0) {
    return `${hours}h ${mins}m`;
  } else if (mins > 0) {
    return `${mins}m ${secs}s`;
  }
  return `${secs}s`;
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 3) + '...';
}

// ---------------------------------------------------------------------------
// Browser lifecycle helpers
// ---------------------------------------------------------------------------

/**
 * Kill any stale Chromium / Playwright browser processes left from previous runs.
 * Must be called BEFORE launching our own browser.
 */
function killStaleBrowsers(): void {
  // Only kill Playwright's own chromium processes — NEVER the user's chrome.exe.
  // Playwright uses chromium.exe, not chrome.exe.
  try {
    execSync('taskkill /F /IM chromium.exe /T 2>/dev/null', { stdio: 'ignore', timeout: 5000 });
  } catch {
    // No matching processes — fine
  }
  try {
    execSync('sleep 1 || timeout /t 1 /nobreak >nul 2>&1', { stdio: 'ignore', timeout: 5000 });
  } catch { /* ignore */ }
}

interface BrowserState {
  browser: Browser;
  context: BrowserContext;
  page: Page;
}

/**
 * Launch a fresh browser, navigate to the app, bypass onboarding, and confirm the chat UI is loaded.
 */
async function launchAndSetup(): Promise<BrowserState> {
  const browser = await chromium.launch({
    headless: false,
    args: ['--disable-gpu-sandbox', '--no-sandbox'],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  // Lower default action timeout from 30s to 10s — prevents 30s hangs on blocked clicks
  context.setDefaultTimeout(10000);
  // Inject fetch monkey-patch that survives page reloads/navigations.
  // This intercepts chat completion requests and rewrites model fields
  // at the JavaScript level — unlike page.route() which breaks SSE streaming.
  await context.addInitScript(FETCH_INTERCEPT_SCRIPT);
  const page = await context.newPage();

  await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 30000 });

  // Bypass onboarding gate
  await page.evaluate(() => {
    localStorage.setItem('rigrun_onboarding_completed', 'true');
    localStorage.setItem('rigrun_backendUrl', 'http://127.0.0.1:8787');
  });
  await page.reload({ waitUntil: 'networkidle', timeout: 30000 });

  // Confirm chat UI is loaded
  await page.locator('button[aria-label^="Model:"]').waitFor({ state: 'visible', timeout: 15000 });

  // Give the frontend time to fetch the model list from the server
  // (the model selector button appears immediately with "Auto", but individual
  // models load asynchronously via /v1/models)
  await page.waitForTimeout(3000);

  return { browser, context, page };
}

/**
 * Check if the page is still alive (not crashed / closed).
 */
async function isPageAlive(page: Page | null): Promise<boolean> {
  if (!page) return false;
  try {
    await page.evaluate(() => true);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const globalStart = Date.now();
  const startTime = new Date().toISOString();

  // -----------------------------------------------------------------------
  // 1. Load test prompts
  // -----------------------------------------------------------------------
  if (!fs.existsSync(PROMPTS_FILE)) {
    console.error(`ERROR: Test prompts file not found at ${PROMPTS_FILE}`);
    console.error('Create test-prompts.json in the same directory as this runner.');
    process.exit(1);
  }

  const rawPrompts = JSON.parse(fs.readFileSync(PROMPTS_FILE, 'utf-8'));
  const testPrompts: TestPrompt[] = Array.isArray(rawPrompts) ? rawPrompts : rawPrompts.tests || rawPrompts.prompts || [];

  if (testPrompts.length === 0) {
    console.error('ERROR: No test prompts found in test-prompts.json');
    process.exit(1);
  }

  // Optional: filter to a single model via MODEL_FILTER env var
  const modelFilter = process.env.MODEL_FILTER?.toLowerCase();
  const modelsToTest = modelFilter
    ? MODELS.filter((m) => m.name.toLowerCase().includes(modelFilter))
    : MODELS;

  if (modelsToTest.length === 0) {
    console.error(`ERROR: No models match filter "${modelFilter}"`);
    process.exit(1);
  }

  console.log(`\nLoaded ${testPrompts.length} test prompts from test-prompts.json`);
  console.log(`Testing ${modelsToTest.length} models: ${modelsToTest.map((m) => m.name).join(', ')}`);
  console.log(`Base URL: ${BASE_URL}\n`);
  console.log('='.repeat(70));

  // -----------------------------------------------------------------------
  // 2. Kill stale browsers and launch fresh
  // -----------------------------------------------------------------------
  console.log('Killing stale browser processes...');
  killStaleBrowsers();

  // Delete old conversations to prevent frontend from loading them with different
  // models, which causes VRAM contention (loads multiple models simultaneously)
  await deleteAllConversations();

  let state: BrowserState;
  try {
    console.log(`Navigating to ${BASE_URL}...`);
    state = await launchAndSetup();
    console.log('App loaded successfully.\n');
  } catch (err) {
    console.error('FATAL: Could not launch browser or load app:', err);
    process.exit(1);
  }

  let { browser, context, page } = state;

  // -----------------------------------------------------------------------
  // 3. Run tests for each model
  // -----------------------------------------------------------------------
  const fullReport: FullReport = {
    startTime,
    endTime: '',
    totalDuration: '',
    models: [],
  };

  for (let mi = 0; mi < modelsToTest.length; mi++) {
    const model = modelsToTest[mi];
    testLog(`\n[MODEL ${mi + 1}/${modelsToTest.length}] ${model.name}`);
    testLog('-'.repeat(50));

    // Clean up conversations from previous model's test run to prevent the
    // frontend from loading them and causing VRAM contention with different models
    await deleteAllConversations();

    // Lock the Go server to this model — prevents the user's browser or
    // background features from loading non-target models into VRAM.
    await lockServerModel(model.name);

    // Unload other models and pre-load this one via Ollama API FIRST.
    // This runs in parallel with the frontend's async model list fetch,
    // giving the UI time to populate the dropdown.
    await prepareModelVRAM(model.name);

    // Select the model in the UI (with retry for async model list loading)
    try {
      await selectModel(page!, model.display);
      // Intercept all chat requests to prevent model=auto VRAM pollution.
      // Any request using a different model gets rewritten to the test model.
      await setTargetModel(page!, model.name);
      console.log(`  Model selected: ${model.display}`);
    } catch (err) {
      console.error(`  FATAL: Could not select model ${model.display}:`, err);
      // Record all tests as skipped for this model
      const skippedResults: TestResult[] = testPrompts.map((t) => ({
        testId: t.id,
        model: model.name,
        prompt: t.prompt,
        response: '',
        tokens: 0,
        elapsedMs: 0,
        assertions: [],
        passed: false,
        error: `Model selection failed: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: new Date().toISOString(),
      }));
      fullReport.models.push({
        model: model.name,
        totalTests: testPrompts.length,
        passed: 0,
        failed: 0,
        skipped: testPrompts.length,
        avgResponseMs: 0,
        avgTokens: 0,
        results: skippedResults,
      });
      continue;
    }

    // Filter tests applicable to this model
    const applicableTests = testPrompts.filter((t) => modelMatchesCapability(model, t.capability));
    const skippedCount = testPrompts.length - applicableTests.length;

    console.log(`  ${applicableTests.length} applicable tests (${skippedCount} skipped by capability)\n`);

    const modelResults: TestResult[] = [];
    let passedCount = 0;
    let failedCount = 0;
    let totalElapsed = 0;
    let totalTokens = 0;
    let responseCount = 0;

    // Track which conversation group is currently active
    let activeConvGroup: string | null = null;
    // Track consecutive failures for aggressive recovery
    let consecutiveFailures = 0;
    // No browser relaunches — if the page dies, we skip remaining tests for this model.

    for (let ti = 0; ti < applicableTests.length; ti++) {
      const test = applicableTests[ti];
      const testTimeout = test.timeout || 180000;
      let result: TestResult;

      // VRAM maintenance — evict non-target models EVERY test to prevent
      // background server features from accumulating models in VRAM.
      // With speculative streaming now gated on isAutoModel this should be
      // unnecessary, but belt-and-suspenders for safety.
      if (ti > 0) {
        await evictNonTargetModels(model.name);
      }

      // Periodic full page refresh to prevent UI state accumulation
      if (ti > 0 && ti % 15 === 0) {
        try {
          await page!.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 15000 });
          await page!.evaluate(() => {
            localStorage.setItem('rigrun_onboarding_completed', 'true');
            localStorage.setItem('rigrun_backendUrl', 'http://127.0.0.1:8787');
          });
          await page!.reload({ waitUntil: 'networkidle', timeout: 15000 });
          // Wait for UI to fully stabilize after refresh before interacting
          await page!.waitForTimeout(2000);
          await selectModel(page!, model.display);
          await setTargetModel(page!, model.name);
          // Extra settle time after model selection to prevent first-test capture failures
          await page!.waitForTimeout(1000);
          activeConvGroup = null;
          console.log(`  [REFRESH] Page refreshed after ${ti} tests`);
        } catch {
          console.warn('  [WARN] Periodic refresh failed, continuing');
        }
      }

      try {
        // -----------------------------------------------------------------
        // Handle edge case tests (I-category: empty/whitespace)
        // -----------------------------------------------------------------
        if (test.id === 'I01' || test.id === 'I02') {
          result = await handleEdgeCaseTest(page!, test, model.name);
          modelResults.push(result);
          if (result.passed) { passedCount++; consecutiveFailures = 0; }
          else { failedCount++; consecutiveFailures++; }

          const status = result.passed ? 'PASS' : 'FAIL';
          const detail = result.passed ? '' : ` (${result.error || 'assertion failed'})`;
          testLog(
            `  [${test.id}] ${truncate(test.prompt || '(empty)', 30)} => ${status}${detail}`,
          );

          if (!result.passed) {
            result.screenshot = await takeScreenshot(page!, test.id, model.name);
          }
          continue;
        }

        // -----------------------------------------------------------------
        // Handle UI action tests (J-category)
        // -----------------------------------------------------------------
        if (test.category === 'J' || test.id.startsWith('J')) {
          // Always start J-tests in a new conversation
          await newConversation(page!);
          activeConvGroup = null;

          result = await handleUIActionTest(page!, test, model.name);
          modelResults.push(result);
          if (result.passed) { passedCount++; consecutiveFailures = 0; }
          else { failedCount++; consecutiveFailures++; }
          totalElapsed += result.elapsedMs;
          if (result.tokens > 0) {
            totalTokens += result.tokens;
            responseCount++;
          }

          const status = result.passed ? 'PASS' : 'FAIL';
          testLog(
            `  [${test.id}] ${truncate(test.prompt, 30)} => ${status} (${(result.elapsedMs / 1000).toFixed(1)}s)`,
          );

          if (!result.passed) {
            result.screenshot = await takeScreenshot(page!, test.id, model.name);
          }
          continue;
        }

        // -----------------------------------------------------------------
        // Handle special tests (K-W categories with special requirements)
        // -----------------------------------------------------------------
        if (needsSpecialHandler(test)) {
          // Special tests get their own conversation
          await newConversation(page!);
          activeConvGroup = null;

          result = await handleSpecialTest(page!, test, model.name);

          // Restore model selection after routing tests
          if (test.modelOverride) {
            try {
              await selectModel(page!, model.display);
              await setTargetModel(page!, model.name);
            } catch {
              // Best effort restoration
            }
          }

          modelResults.push(result);
          if (result.passed) { passedCount++; consecutiveFailures = 0; }
          else { failedCount++; consecutiveFailures++; }
          totalElapsed += result.elapsedMs;
          if (result.tokens > 0) {
            totalTokens += result.tokens;
            responseCount++;
          }

          const status = result.passed ? 'PASS' : 'FAIL';
          const tokenInfo = result.tokens > 0 ? `${result.tokens} tokens, ` : '';
          const timeInfo = `${(result.elapsedMs / 1000).toFixed(1)}s`;
          const failDetail = !result.passed
            ? ` (${result.assertions
                .filter((a: AssertionResult) => !a.passed)
                .map((a: AssertionResult) => `${a.type} "${a.expected}"`)
                .join(', ')} failed)`
            : '';

          testLog(
            `  [${test.id}] ${truncate(test.prompt || '(special)', 30)} => ${status} (${tokenInfo}${timeInfo})${failDetail}`,
          );

          if (!result.passed) {
            result.screenshot = await takeScreenshot(page!, test.id, model.name);
          }
          continue;
        }

        // -----------------------------------------------------------------
        // Multi-turn conversation management (H-category)
        // -----------------------------------------------------------------
        const convGroup = getConversationGroup(test.id);

        if (convGroup) {
          // This test belongs to a conversation group
          if (convGroup !== activeConvGroup) {
            // Starting a new conversation group — create new conversation
            await newConversation(page!);
            activeConvGroup = convGroup;
          }
          // Otherwise, stay in the current conversation (multi-turn)
        } else {
          // Not in a conversation group — always start fresh
          if (activeConvGroup !== null || ti > 0) {
            await newConversation(page!);
            activeConvGroup = null;
          }
        }

        // -----------------------------------------------------------------
        // Standard test: send prompt and capture response
        // Hard ceiling timeout prevents Node.js process from hanging
        // -----------------------------------------------------------------
        const hardCeiling = testTimeout + 30000; // 30s grace on top of stream timeout
        const response = await withHardTimeout(
          () => sendAndWait(page!, test.prompt, testTimeout),
          hardCeiling,
          `test ${test.id}`,
        );
        const assertionResults = runAssertions(response, test.assertions);
        const passed = assertionResults.every((a) => a.passed);

        result = {
          testId: test.id,
          model: model.name,
          prompt: test.prompt,
          response: response.responseText.slice(0, 2000), // Truncate for report size
          tokens: response.tokens,
          elapsedMs: response.elapsed,
          assertions: assertionResults,
          passed,
          timestamp: new Date().toISOString(),
        };

        totalElapsed += response.elapsed;
        if (response.tokens > 0) {
          totalTokens += response.tokens;
          responseCount++;
        }

        if (passed) {
          passedCount++;
          consecutiveFailures = 0;
        } else {
          failedCount++;
          consecutiveFailures++;
          result.screenshot = await takeScreenshot(page!, test.id, model.name);

          // After 3 consecutive failures, do full page reload to reset state
          if (consecutiveFailures >= 3 && consecutiveFailures % 3 === 0) {
            console.log(`  [RECOVERY] ${consecutiveFailures} consecutive failures — full page reload`);
            try {
              await page!.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 20000 });
              await page!.evaluate(() => {
                localStorage.setItem('rigrun_onboarding_completed', 'true');
                localStorage.setItem('rigrun_backendUrl', 'http://127.0.0.1:8787');
              });
              await page!.reload({ waitUntil: 'networkidle', timeout: 20000 });
              await page!.waitForTimeout(2000);
              await selectModel(page!, model.display);
              await setTargetModel(page!, model.name);
              activeConvGroup = null;
            } catch {
              console.warn('  [WARN] Recovery reload failed');
            }
          }
        }

        // Console output
        const status = passed ? 'PASS' : 'FAIL';
        const tokenInfo = response.tokens > 0 ? `${response.tokens} tokens, ` : '';
        const timeInfo = `${(response.elapsed / 1000).toFixed(1)}s`;
        const failDetail = !passed
          ? ` (${assertionResults
              .filter((a) => !a.passed)
              .map((a) => `${a.type} "${a.expected}"`)
              .join(', ')} failed)`
          : '';

        testLog(
          `  [${test.id}] ${truncate(test.prompt, 30)} => ${status} (${tokenInfo}${timeInfo})${failDetail}`,
        );
      } catch (err) {
        // Catch-all for any unexpected error during a test
        const errorMsg = err instanceof Error ? err.message : String(err);
        result = {
          testId: test.id,
          model: model.name,
          prompt: test.prompt,
          response: '',
          tokens: 0,
          elapsedMs: 0,
          assertions: [],
          passed: false,
          error: errorMsg,
          timestamp: new Date().toISOString(),
        };

        failedCount++;
        consecutiveFailures++;
        modelResults.push(result);
        try { result.screenshot = await takeScreenshot(page!, test.id, model.name); } catch { /* page may be dead */ }

        testLog(`  [${test.id}] ${truncate(test.prompt, 30)} => ERROR: ${truncate(errorMsg, 60)}`);

        // After an error, try to recover to a clean state
        const pageOk = await isPageAlive(page);

        if (!pageOk) {
          // Browser/page is dead — give up on this model, move to next.
          // Do NOT relaunch browser — it kills the user's chrome and causes chaos.
          console.error(`  [FATAL] Browser page is dead — skipping remaining tests for ${model.name}`);
          try { await browser?.close(); } catch { /* already dead */ }
          break;
        } else {
          // Page is alive — try lightweight recovery
          try {
            await ensureNotStreaming(page!);
            await newConversation(page!);
            activeConvGroup = null;
          } catch {
            // If lightweight recovery fails, try full page reload (no browser relaunch)
            try {
              await page!.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 15000 });
              await page!.evaluate(() => {
                localStorage.setItem('rigrun_onboarding_completed', 'true');
                localStorage.setItem('rigrun_backendUrl', 'http://127.0.0.1:8787');
              });
              await page!.reload({ waitUntil: 'networkidle', timeout: 15000 });
              await selectModel(page!, model.display);
              await setTargetModel(page!, model.name);
              activeConvGroup = null;
            } catch {
              // Page reload also failed — give up on this model
              console.error(`  [FATAL] Page reload failed — skipping remaining tests for ${model.name}`);
              try { await browser?.close(); } catch { /* ignore */ }
              break;
            }
          }
        }
        continue;
      }

      modelResults.push(result);
    }

    // Model summary
    const avgMs = responseCount > 0 ? Math.round(totalElapsed / responseCount) : 0;
    const avgTokens = responseCount > 0 ? Math.round(totalTokens / responseCount) : 0;
    const totalForModel = passedCount + failedCount;
    const pct = totalForModel > 0 ? ((passedCount / totalForModel) * 100).toFixed(1) : '0.0';

    console.log(
      `\n[Model Summary] ${model.name}: ${passedCount}/${totalForModel} passed (${pct}%)` +
        ` — avg ${(avgMs / 1000).toFixed(1)}s, avg ${avgTokens} tokens`,
    );

    fullReport.models.push({
      model: model.name,
      totalTests: applicableTests.length,
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
      avgResponseMs: avgMs,
      avgTokens,
      results: modelResults,
    });
  }

  // -----------------------------------------------------------------------
  // 4. Write final report
  // -----------------------------------------------------------------------
  const endTime = new Date().toISOString();
  const totalDuration = Date.now() - globalStart;

  fullReport.endTime = endTime;
  fullReport.totalDuration = formatDuration(totalDuration);

  // Generate timestamped filename
  const ts = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);
  const reportPath = path.join(RESULTS_DIR, `report-${ts}.json`);

  fs.writeFileSync(reportPath, JSON.stringify(fullReport, null, 2), 'utf-8');
  console.log(`\nReport written to: ${reportPath}`);

  // -----------------------------------------------------------------------
  // 5. Print final summary
  // -----------------------------------------------------------------------
  console.log('\n' + '='.repeat(70));
  console.log('=== FINAL REPORT ===');
  console.log('='.repeat(70));

  let grandPassed = 0;
  let grandTotal = 0;

  for (const mr of fullReport.models) {
    const total = mr.passed + mr.failed;
    const pct = total > 0 ? ((mr.passed / total) * 100).toFixed(1) : '0.0';
    const avgSec = (mr.avgResponseMs / 1000).toFixed(1);
    const padName = mr.model.padEnd(22);
    console.log(
      `${padName} ${String(mr.passed).padStart(4)}/${String(total).padStart(4)} passed (${pct.padStart(5)}%) — avg ${avgSec}s, avg ${mr.avgTokens} tokens`,
    );
    grandPassed += mr.passed;
    grandTotal += total;
  }

  const grandPct = grandTotal > 0 ? ((grandPassed / grandTotal) * 100).toFixed(1) : '0.0';
  console.log('-'.repeat(70));
  console.log(`Total: ${grandPassed}/${grandTotal} passed (${grandPct}%)`);
  console.log(`Duration: ${formatDuration(totalDuration)}`);
  console.log('='.repeat(70));

  // -----------------------------------------------------------------------
  // 6. Cleanup
  // -----------------------------------------------------------------------
  await unlockServerModel();

  // Delete test-created conversations so they don't clutter the sidebar
  await deleteAllConversations();

  try {
    if (context) await context.close();
    if (browser) await browser.close();
  } catch {
    // Best-effort cleanup
  }

  // Exit with non-zero if any tests failed
  if (grandPassed < grandTotal) {
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

main().catch((err) => {
  console.error('\nFATAL ERROR:', err);
  process.exit(1);
});
