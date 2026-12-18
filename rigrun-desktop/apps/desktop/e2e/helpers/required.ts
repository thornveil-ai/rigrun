// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import type { Locator, Page } from '@playwright/test';

// ---------------------------------------------------------------------------
// required.ts -- FINISH.md P3-691.
//
// AN INSTRUMENT THAT HAS LOST ITS SUBJECT MUST SAY SO.
//
// 52A, driving the packaged build: *"there is NO `data-testid="content-panel"`
// anywhere in the tree. Three of this lane's drivers queried it and silently
// got `null`."* Three measurements were taken, three came back empty, and
// three runs reported a result anyway.
//
// That is the same class as the twelve vacuous gates and as P3-499's
// flat-glob census: a query whose subject does not exist returns an answer
// shaped exactly like "nothing is wrong". The hook now exists
// (`content-panel.tsx`), and adding it is NOT the whole fix -- it moves the
// silent null to whichever hook is written next. The other half is here.
//
// WAVES.md: *"if a gate's input does not resolve to something real, exit 2"*,
// and three exit codes: 0 pass, 1 fail, **2 could not check**. A missing hook
// is a 2. It is not a product failure and it must not be reported as one --
// but it is emphatically not a pass either.
// ---------------------------------------------------------------------------

/**
 * Where a "could not check" is recorded so the RUNNER can see it.
 *
 * P0-410's second half. Playwright decides the process exit code from
 * pass/fail alone -- there is no reporter hook that can raise it to 2 -- so a
 * missing hook would exit 1, which says "the product is wrong" about a fault
 * that is entirely ours. The instrument therefore writes its own fault down at
 * the moment it happens, and `scripts/e2e-run.mjs` reads the file and maps it
 * to exit 2.
 *
 * Deliberately recorded HERE rather than in a reporter: an ad-hoc driver -- the
 * kind 52A actually ran against the packaged build -- imports this helper and
 * never loads a Playwright config, and it must be covered too.
 */
export function couldNotCheckLedger(): string {
  return (
    process.env.RIGRUN_COULD_NOT_CHECK_FILE ??
    resolve(process.cwd(), 'test-results', 'could-not-check.jsonl')
  );
}

/**
 * Append one line to the ledger. Best-effort by design, and that is stated
 * rather than left to be discovered: a read-only or absent directory must not
 * turn an instrument fault into a second, unrelated failure. The THROW is the
 * enforcement; this is how the runner learns the throw's KIND.
 */
function recordCouldNotCheck(selector: string, context: string): void {
  // Resolved per call, not once at import: a spec that exercises this helper
  // must be able to redirect the ledger, or proving the recorder works would
  // itself write a fault into the run's real ledger and exit the whole suite 2.
  const ledger = couldNotCheckLedger();
  try {
    mkdirSync(dirname(ledger), { recursive: true });
    appendFileSync(
      ledger,
      JSON.stringify({
        kind: 'MissingHookError',
        selector,
        context,
        at: new Date().toISOString(),
        worker: process.env.TEST_WORKER_INDEX,
      }) + '\n',
      'utf8',
    );
  } catch {
    // Intentionally silent. See the doc comment above.
  }
}

/** Thrown when a required hook is absent from the page. Distinct type so a
 *  runner can map it to exit 2 rather than to a product failure.
 *
 *  CONSTRUCTING ONE IS THE EVENT. The ledger write lives in the constructor
 *  because every path that reports "could not check" builds one of these, and
 *  a recorder the caller has to remember to call is the same defect this class
 *  exists to stop -- an instrument whose report depends on someone not
 *  forgetting. */
export class MissingHookError extends Error {
  readonly selector: string;
  constructor(selector: string, context: string) {
    super(
      `COULD NOT CHECK: no element matches ${selector}. ` +
        `${context} ` +
        `This is an instrument fault, not a product verdict: the driver asked ` +
        `a question the page has no way to answer. Do NOT read this as a pass ` +
        `and do NOT read it as a failure -- fix the hook or fix the selector. ` +
        `(FINISH.md P3-691)`,
    );
    this.name = 'MissingHookError';
    this.selector = selector;
    recordCouldNotCheck(selector, context);
  }
}

/**
 * Resolve a selector that the caller asserts MUST exist, or throw.
 *
 * Use this for structural hooks -- the ones whose absence means the driver is
 * measuring nothing. Do NOT use it for a control whose absence is the thing
 * under test; that is an ordinary assertion and `expect(...).toHaveCount(0)`
 * says it better.
 */
export async function requiredLocator(
  page: Page,
  selector: string,
  context: string,
  timeoutMs = 5_000,
): Promise<Locator> {
  const locator = page.locator(selector);
  try {
    await locator.first().waitFor({ state: 'attached', timeout: timeoutMs });
  } catch {
    throw new MissingHookError(selector, context);
  }
  return locator.first();
}

/**
 * The content panel, addressed by the hook 52A's drivers assumed existed.
 *
 * Returns null when the panel is legitimately CLOSED -- that is a real answer
 * about a real page, and the panel not being open is an ordinary state. It
 * throws only when the page is in a state where a panel should be present and
 * the hook cannot be found at all, which the caller signals by passing
 * `expectOpen`.
 */
export async function contentPanel(
  page: Page,
  opts: { expectOpen: boolean; context?: string } = { expectOpen: true },
): Promise<{ locator: Locator; contentType: string } | null> {
  const selector = '[data-testid="content-panel"]';
  if (!opts.expectOpen) {
    const count = await page.locator(selector).count();
    if (count === 0) return null;
  } else {
    await requiredLocator(
      page,
      selector,
      opts.context ??
        'The content panel was expected to be open. `content-panel.tsx` renders ' +
          'this attribute on its root whenever `isOpen` is true, so either the panel ' +
          'never opened or the hook was removed.',
    );
  }
  const locator = page.locator(selector).first();
  const contentType = (await locator.getAttribute('data-content-type')) ?? '';
  if (!contentType) {
    throw new MissingHookError(
      `${selector}[data-content-type]`,
      'The panel is present but carries no content type, so a driver cannot ' +
        'tell WHICH panel it found.',
    );
  }
  return { locator, contentType };
}
