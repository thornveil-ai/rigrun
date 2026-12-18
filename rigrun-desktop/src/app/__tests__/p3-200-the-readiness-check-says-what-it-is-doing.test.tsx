// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-200.
 *
 * MEASURED ON THE LIVE APP: the Ready screen parked on a disabled "Checking..."
 * button for ~25 seconds. Polled every 5 s, the controls read
 * `["Back","Checking... [DISABLED]"]` at t+0 and were unchanged at t+20, then
 * `["Back","Get started"]` at t+25. For nearly half a minute the last screen of
 * setup offered exactly one working control -- Back -- and gave no reason to
 * believe anything was happening. A first-time user's most likely reading is
 * that setup has hung, and going backwards is their only affordance.
 *
 * ONE HALF OF THE ROW WAS ALREADY CLOSED and is pinned here so it cannot come
 * back: the button that eventually appeared said "Get started", the identical
 * string to the FIRST screen of the wizard, so the first and last steps
 * presented the same sentence. P3-1008 changed the value to "Start chatting".
 *
 * THE OTHER HALF is what these cases are for. The wait is not evenly spread:
 * `/health` and `/v1/models` answer immediately and effectively all of the time
 * is the one-token chat probe waiting for a model to load. So the fix is to say
 * which check is running and what the bound is, not to add a spinner.
 *
 * SAFETY. `fetch` is stubbed; every URL not answered here throws.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

const WELCOME_CONTINUE = /Get started|I acknowledge/i;

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Health and the model list answer at once; the CHAT probe never resolves.
 *
 * That is the state the row measured -- the screen waiting on the one slow
 * check -- and holding it open is what makes the phase sentence observable at
 * all. A probe that resolves would flash past it.
 */
function stubStuckOnChat() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) {
        return json({ status: 'ok', version: 'test', ollama_status: 'ok' });
      }
      if (url.endsWith('/v1/models')) return json({ data: [{ id: 'gemma4:e4b' }] });
      if (url.endsWith('/v1/chat/completions')) {
        // Never settles. The component's own deadline is the only way out,
        // which is exactly the 25 seconds the row is about.
        return new Promise<Response>(() => {});
      }
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

async function reachReady() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
}

describe('P3-200 - the readiness check says what it is doing', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('names the check that is taking the time, and how long it may take', async () => {
    stubStuckOnChat();
    await reachReady();

    // Pre-fix the whole wait rendered one sentence -- "Testing connection..."
    // -- which says nothing about which of three checks is running.
    const status = await screen.findByText(/test message/i, undefined, { timeout: 10_000 });
    expect(
      status.textContent,
      'the wait states no bound, so a user cannot tell a slow check from a hung one',
    ).toMatch(/\d+ seconds/);
  });

  it('states the bound the code actually enforces, not a retyped number', async () => {
    // FALSIFICATION OF THE SENTENCE ITSELF. A hand-typed "45 seconds" beside a
    // deadline somebody later moved is the stale-published-figure defect; the
    // sentence reads READINESS_PROBE_TIMEOUT_MS, so this compares the rendered
    // number against the module's own constant rather than against a literal.
    const { READINESS_PROBE_TIMEOUT_MS } = await import('../onboarding');
    stubStuckOnChat();
    await reachReady();

    const status = await screen.findByText(/test message/i, undefined, { timeout: 10_000 });
    expect(status.textContent).toContain(
      `${Math.round(READINESS_PROBE_TIMEOUT_MS / 1000)} seconds`,
    );
  });

  it('does not end the wizard with the sentence it opened with', async () => {
    // The already-closed half of the row (P3-1008), pinned. `welcome.start` is
    // "Get started"; the Ready step's finish button must not be the same string.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/health')) {
          return json({ status: 'ok', version: 'test', ollama_status: 'ok' });
        }
        if (url.endsWith('/v1/models')) return json({ data: [{ id: 'gemma4:e4b' }] });
        if (url.endsWith('/v1/chat/completions')) {
          return json({ choices: [{ message: { content: 'ok' } }] });
        }
        throw new Error('network blocked in tests: ' + url);
      }),
    );
    await reachReady();

    const finish = await waitFor(
      () => {
        const btn = screen
          .getAllByRole('button')
          .find((b) => /start chatting|get started/i.test(b.textContent ?? ''));
        if (!btn) throw new Error('no finish button yet');
        return btn;
      },
      { timeout: 10_000 },
    );
    expect(
      finish.textContent,
      'the last screen of the wizard repeats the first screen’s button',
    ).not.toMatch(/^Get started$/);
  });
});
