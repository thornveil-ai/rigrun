// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-410 / P3-691 -- the refusal half, tested in both directions.
 *
 * WHY A SPEC FOR A HELPER
 * -----------------------
 * Same argument as `harness-readiness.spec.ts`, and it applies harder here.
 * Wave 53 wrote `helpers/required.ts` to stop a driver reporting a result
 * about a page it could not address -- and shipped it with ZERO CALLERS. The
 * lane that wrote it said so itself. A refusal nothing invokes is the defect it
 * was written to fix, one level up: code that asserts a property of the harness
 * and is never asked to demonstrate it.
 *
 * So this file is the helper's first caller, and it drives the three states
 * that matter, each as the exact page that produces it:
 *
 *   1. HOOK PRESENT      -> the panel and its discriminant come back.
 *   2. HOOK ABSENT       -> `MissingHookError`, NOT null and NOT a pass.
 *   3. PANEL CLOSED      -> null, because "no panel is open" is a real answer
 *                           about a real page and must stay distinguishable
 *                           from "the hook does not exist".
 *
 * Plus the fourth thing that makes the exit code possible: the helper WRITES
 * its fault to a ledger the runner reads (`scripts/e2e-run.mjs`). That is
 * asserted here because the mapping to exit 2 is worthless if the record is
 * not made, and a ledger with nothing in it looks exactly like a clean run.
 *
 * `page.setContent` is the whole fixture -- no backend, no onboarding bypass --
 * which is why this sits in the default suite.
 */

import { readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test, expect } from '@playwright/test';

import { contentPanel, requiredLocator, MissingHookError, couldNotCheckLedger } from './helpers/required';

/** Short: these tests are about the REFUSAL, not about the budget. */
const FAST = 1_000;

/**
 * Redirect the ledger for the whole file.
 *
 * Load-bearing, and the reason `couldNotCheckLedger()` reads the environment
 * per call instead of once at import. Three of the tests below deliberately
 * provoke a `MissingHookError`; if those writes landed in the run's real
 * ledger, `scripts/e2e-run.mjs` would exit 2 on every green run -- a gate that
 * fails because its own test passed.
 */
let ledgerPath = '';
test.beforeEach(() => {
  ledgerPath = join(mkdtempSync(join(tmpdir(), 'rigrun-cnc-')), 'could-not-check.jsonl');
  process.env.RIGRUN_COULD_NOT_CHECK_FILE = ledgerPath;
});
test.afterEach(() => {
  delete process.env.RIGRUN_COULD_NOT_CHECK_FILE;
});

function ledgerLines(): Array<Record<string, unknown>> {
  if (!existsSync(ledgerPath)) return [];
  return readFileSync(ledgerPath, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

test.describe('Harness: a required hook that is absent is COULD NOT CHECK', () => {
  test('returns the panel and its discriminant when the hook is there', async ({ page }) => {
    // Verbatim in shape from content-panel.tsx: the root carries both
    // attributes, and `data-content-type` is the one the ledger row is about --
    // the `contentType` ladder computes it and used to spend it entirely on a
    // title string.
    await page.setContent(
      '<div data-testid="content-panel" data-content-type="code-mode">body</div>',
    );
    const found = await contentPanel(page, { expectOpen: true });
    expect(found).not.toBeNull();
    expect(found!.contentType).toBe('code-mode');
    expect(ledgerLines(), 'a successful check must record no fault').toHaveLength(0);
  });

  test('refuses a page with no panel hook, and says it is not a product verdict', async ({
    page,
  }) => {
    // The page 52A's drivers actually met. It is NOT empty -- it carries the
    // chat root, so a driver that anchored on "the app rendered" would have
    // been satisfied and gone on to report about a panel that was never there.
    await page.setContent('<main id="main-content">transcript, and no panel</main>');

    let thrown: unknown = null;
    await contentPanel(page, { expectOpen: true, context: 'ctx' }).catch((err) => {
      thrown = err;
    });

    expect(thrown, 'contentPanel resolved on a page with no content-panel hook').not.toBeNull();
    expect(thrown).toBeInstanceOf(MissingHookError);
    const message = String((thrown as Error).message);
    expect(message).toContain('COULD NOT CHECK');
    expect(message).toContain('[data-testid="content-panel"]');
    // The diagnosis must forbid BOTH readings, or it gets read as whichever
    // one the reader was already expecting.
    expect(message).toContain('Do NOT read this as a pass');
    expect(message).toContain('do NOT read it as a failure');
  });

  test('records the fault where the runner can see it', async ({ page }) => {
    await page.setContent('<main id="main-content">no panel</main>');
    await contentPanel(page, { expectOpen: true }).catch(() => {});

    // The ledger is the ONLY channel by which a missing hook becomes exit 2:
    // Playwright's own exit code cannot express "could not check".
    const lines = ledgerLines();
    expect(lines, 'the helper threw but wrote no ledger line').toHaveLength(1);
    expect(lines[0].kind).toBe('MissingHookError');
    expect(String(lines[0].selector)).toContain('content-panel');
    expect(couldNotCheckLedger()).toBe(ledgerPath);
  });

  test('a closed panel is null, not a missing hook', async ({ page }) => {
    // The distinction the whole helper exists for. "The panel is not open" is
    // a true statement about a working page; "the hook does not exist" is a
    // statement about a broken instrument. Collapsing them would re-create the
    // silent null one layer up.
    await page.setContent('<main id="main-content">no panel is open</main>');
    await expect(contentPanel(page, { expectOpen: false })).resolves.toBeNull();
    expect(ledgerLines(), 'a legitimately closed panel is not a fault').toHaveLength(0);
  });

  test('a panel present but with no content type is still COULD NOT CHECK', async ({ page }) => {
    // Half a hook is not a hook: a driver that finds the panel but cannot tell
    // WHICH panel it found is measuring something it cannot name.
    await page.setContent('<div data-testid="content-panel">body</div>');
    let thrown: unknown = null;
    await contentPanel(page, { expectOpen: true }).catch((err) => {
      thrown = err;
    });
    expect(thrown).toBeInstanceOf(MissingHookError);
    expect(String((thrown as Error).message)).toContain('data-content-type');
    expect(ledgerLines()).toHaveLength(1);
  });

  test('requiredLocator refuses any absent hook, not only this one', async ({ page }) => {
    // The generalisation is the point. P3-691's own comment says adding the
    // attribute alone *"moves the silent null to whichever hook is written
    // next"*, so the refusal must not be specific to the content panel.
    await page.setContent('<main id="main-content">nothing else</main>');
    await expect(
      requiredLocator(page, '[data-testid="a-hook-nobody-wrote"]', 'ctx', FAST),
    ).rejects.toThrow(MissingHookError);
    expect(ledgerLines()).toHaveLength(1);
    expect(String(ledgerLines()[0].selector)).toBe('[data-testid="a-hook-nobody-wrote"]');
  });
});
