// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1741 — the `apiFetch` deadline is EXERCISED, not read.
 *
 * WHY, MEASURED (FINISH.md P0-1682). Lane 63B replaced all four
 * `AbortSignal.timeout(effectiveTimeout)` constructions in `apps/desktop/src/
 * lib/api.ts` (lines 1309, 1346, 1486, 1518) with `new AbortController().
 * signal` — a signal that is handed to `fetch` and never fires. The product
 * then has no client deadline at all. Measured on that tree:
 *
 *     vitest --project unit         313 files / 2776 tests   ALL GREEN
 *     node scripts/long-call-gate.mjs                        exit 0
 *
 * That second line is the point. `long-call-gate.mjs` is P0-362's gate and its
 * whole subject is client deadlines — but it READS SOURCE. It checks that each
 * call SITE declares a budget appropriate to its Go handler. It cannot see
 * that the budget is never armed, because arming happens one layer down in
 * `apiFetch` itself and no source rule covers it. A source-reading gate cannot
 * see a behavioural revert; this file is the behavioural half, and the two are
 * complements, not substitutes.
 *
 * P3-502 records the OTHER half of this lesson and it is not contradicted
 * here: a test asserting ELAPSED TIME cannot distinguish a 30 s budget from a
 * 120 s one at unit speed, so per-call-site budgets are pinned as OPTIONS.
 * What that test cannot do is prove the option reaches a signal that aborts.
 * This one does, and it does it WITHOUT a wall-clock budget on the pass/fail
 * line:
 *
 *   - the request is given a 25 ms budget, deliberately tiny;
 *   - the assertion is "the signal handed to fetch FIRED", not "it fired in
 *     under N ms";
 *   - the ceiling that ends the wait is 5,000 ms — two hundred times the
 *     budget — and crossing it means the signal never fires at all, which is
 *     the defect, not a slow machine. A loaded box still delivers an abort.
 *
 * WHAT THIS DOES NOT COVER, stated rather than left to be discovered:
 *   - the VALUE of the default budget. `DEFAULT_TIMEOUT_MS` could be changed
 *     to 30 hours and these tests would pass. Per-site budgets are P0-362 /
 *     P3-608's `long-call-gate.mjs`, which is the source-reading complement.
 *   - the Electron `backend:health` IPC path, which has no deadline at all —
 *     that is FINISH.md P3-1880, one transport over.
 *   - retry scheduling. Every request here uses POST, which `isRetryableMethod`
 *     excludes, so exactly one attempt is made. That is deliberate: a GET
 *     would spend the real 1s/2s/4s `RETRY_DELAYS_MS` backoff before settling
 *     and put a seven-second wall-clock cost on the pass/fail line for no gain
 *     — the signal under test is constructed identically on every attempt. The
 *     "fresh signal per attempt" fix (api.ts:1303-1308) is NOT covered here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/** Two hundred times the budget under test. See the header. */
const NEVER_FIRED_CEILING_MS = 5_000;
const TINY_BUDGET_MS = 25;

type Captured = { signal: AbortSignal | undefined };

/**
 * A `fetch` that never answers. It resolves only if its signal aborts, which
 * makes the signal — not the clock — the thing the test reads.
 */
function hangingFetch(captured: Captured[]) {
  return vi.fn((_input: unknown, init?: RequestInit) => {
    captured.push({ signal: init?.signal ?? undefined });
    return new Promise<Response>((_resolve, reject) => {
      const s = init?.signal;
      if (!s) return; // no signal at all: hangs forever, and the test says so
      if (s.aborted) return reject(s.reason);
      s.addEventListener('abort', () => reject(s.reason), { once: true });
    });
  });
}

/** Resolves true when the signal aborts, false if the ceiling is reached. */
function waitForAbort(signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (!signal) return resolve(false);
    if (signal.aborted) return resolve(true);
    const timer = setTimeout(() => resolve(false), NEVER_FIRED_CEILING_MS);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );
  });
}

const realFetch = globalThis.fetch;

describe('P0-1741 — the client deadline is armed, not merely declared', () => {
  let captured: Captured[];

  beforeEach(() => {
    captured = [];
    globalThis.fetch = hangingFetch(captured) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('apiFetch hands fetch a signal that actually fires', async () => {
    const { apiFetch } = await import('@/lib/api');

    // POST, so there is exactly one attempt (see the header). The rejection is
    // swallowed; what is read is the signal that attempt was given.
    const call = apiFetch('/v1/never-answers', { method: 'POST', timeoutMs: TINY_BUDGET_MS }).catch(() => undefined);

    // The first attempt must have started and must have been given a signal.
    await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0), { timeout: NEVER_FIRED_CEILING_MS });
    const signal = captured[0].signal;

    expect(
      signal,
      'apiFetch passed NO signal to fetch — there is no deadline to fire',
    ).toBeInstanceOf(AbortSignal);

    const fired = await waitForAbort(signal);
    expect(
      fired,
      `the signal apiFetch gave fetch never aborted within ${NEVER_FIRED_CEILING_MS}ms against a ` +
        `${TINY_BUDGET_MS}ms budget. The deadline is declared and not armed: a hung backend hangs ` +
        'the product. This is the state FINISH.md P0-1682 measured, in which the whole suite and ' +
        'long-call-gate.mjs both stayed green.',
    ).toBe(true);

    expect(
      signal!.reason?.name,
      'the abort must come from the DEADLINE (TimeoutError), not from a caller cancelling',
    ).toBe('TimeoutError');

    await call;
  });

  it('apiFetchRaw hands fetch a signal that actually fires', async () => {
    const { apiFetchRaw } = await import('@/lib/api');

    const call = apiFetchRaw('/v1/never-answers', { method: 'POST', timeoutMs: TINY_BUDGET_MS }).catch(() => undefined);

    await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0), { timeout: NEVER_FIRED_CEILING_MS });
    const signal = captured[0].signal;

    expect(signal, 'apiFetchRaw passed NO signal to fetch').toBeInstanceOf(AbortSignal);
    expect(
      await waitForAbort(signal),
      'apiFetchRaw declares a budget it never arms. Streaming call sites — chat, research, ' +
        'the orchestrator — all run through here.',
    ).toBe(true);

    await call;
  });

  it("a caller's own signal does not displace the deadline", async () => {
    // The composition path (`AbortSignal.any`) is the one that regressed
    // before: a caller signal used to REPLACE the per-attempt timeout. A
    // caller controller that is never aborted must still end up under a
    // deadline.
    const { apiFetch } = await import('@/lib/api');
    const callerController = new AbortController();

    const call = apiFetch('/v1/never-answers', {
      method: 'POST',
      timeoutMs: TINY_BUDGET_MS,
      signal: callerController.signal,
    }).catch(() => undefined);

    await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0), { timeout: NEVER_FIRED_CEILING_MS });
    const signal = captured[0].signal;

    expect(signal, 'no signal reached fetch on the caller-signal path').toBeInstanceOf(AbortSignal);
    expect(
      await waitForAbort(signal),
      'the caller supplied a signal and the deadline was dropped. A request with a cancel ' +
        'button would then hang forever if the user never pressed it.',
    ).toBe(true);
    expect(callerController.signal.aborted, "the caller's own signal must not have been aborted").toBe(
      false,
    );

    await call;
  });
});
