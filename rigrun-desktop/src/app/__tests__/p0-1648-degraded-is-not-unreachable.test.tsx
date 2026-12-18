// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1648 — THE WIZARD'S FINAL STEP SAID "COULD NOT REACH THE
 * BACKEND" ABOUT A BACKEND THAT ANSWERED 200.
 *
 * MEASURED, not assumed. A real `rigrun-server.exe` was started with
 * `RIGRUN_BACKEND_URL` and `RIGRUN_OLLAMA_URL` pointed at a closed port
 * (127.0.0.1:59999) under a redirected HOME/USERPROFILE/LOCALAPPDATA and its
 * own RIGRUN_DATA_DIR, and `GET /health` answered:
 *
 *     HTTP/1.1 200 OK
 *     {"status":"degraded","version":"0.2.0","ollama_status":"unavailable",
 *      "cloud_status":"not_configured","memory_status":"ok", ...}
 *
 * The production static export, driven against that server through a
 * same-origin proxy, rendered a RED dot and "Could not reach the backend" —
 * and, because the same `status === 'ok'` guard gated everything else on the
 * screen, no backend version, no Ollama line, and none of the capability rows.
 * So the degraded case got the wrong sentence AND no diagnosis, on the screen
 * where a first-run user decides what to go and fix.
 *
 * [[P0-242]] and [[P0-365]] are that same sentence with two other causes.
 * Three causes and one string means the string is the defect, so the fix is a
 * classification — `unreachable` / `degraded` / `ok` — and not a reword.
 *
 * SAFETY. `fetch` answers only the URLs a case needs and throws on everything
 * else, so nothing here can reach the developer's live backend on :8787.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';
import { readSetupIncomplete } from '../setup-status';

const WELCOME_CONTINUE = /Get started|I acknowledge/i;

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The exact body the degraded server sent, trimmed to the fields read here. */
const DEGRADED_HEALTH = {
  status: 'degraded',
  version: '0.2.0',
  ollama_status: 'unavailable',
  cloud_status: 'not_configured',
  cache_enabled: true,
  memory_status: 'ok',
  sandbox: { status: 'ok', isolated: true, measured_age_seconds: 32 },
};

/**
 * A backend whose ENGINE is down: /health answers 200 degraded, /v1/models
 * answers with an empty list, and the one-token ping fails. That is what a
 * real engine-less backend does, and it is the combination the wizard has to
 * tell apart from a dead socket.
 */
function stubDegradedBackend() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) return json(DEGRADED_HEALTH);
      if (url.endsWith('/v1/models')) return json({ data: [] });
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(JSON.stringify({ error: 'no model' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/** Nothing answers at all — the state the old sentence was written for. */
function stubDeadBackend() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

function stubHealthyBackend() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) {
        return json({ status: 'ok', version: '0.2.0', ollama_status: 'ok' });
      }
      if (url.endsWith('/v1/models')) return json({ data: [{ id: 'gemma3:4b' }] });
      if (url.endsWith('/v1/chat/completions')) {
        return json({ choices: [{ message: { content: 'ok' } }] });
      }
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/** Walk the local path to Ready. Non-Electron, so two Continues. */
async function reachReady() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Ready' })).not.toBeNull());
}

function statusDot(): HTMLElement {
  return screen.getByTestId('ready-status-dot');
}

/** What the status line SAYS, whitespace-normalised. */
function statusText(): string {
  return (statusDot().parentElement?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('a degraded backend is not reported as an unreachable one (P0-1648)', () => {
  it('does not say the backend could not be reached when it answered 200', async () => {
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('degraded'));

    expect(statusText(), 'the transport sentence survived a 200 answer').not.toMatch(
      /could not reach the backend/i,
    );
    expect(statusText()).toMatch(/model engine is not available/i);
  });

  it('still says exactly that when nothing answers', async () => {
    // The falsification in the other direction: the sentence is not wrong, it
    // was attached to the wrong state, and it must keep the right one.
    stubDeadBackend();
    await reachReady();
    // `apiFetch` retries a dead socket with backoff before it gives up, so
    // this case is slow by design and the window has to cover the retries. A
    // short wait here would assert on `testing`, which is neither answer.
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('unreachable'), {
      timeout: 25_000,
    });
    expect(statusText()).toMatch(/could not reach the backend/i);
  }, 40_000);

  it('says connected when the backend says ok', async () => {
    stubHealthyBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('ok'));
    expect(statusText()).toMatch(/connected/i);
  });

  it('draws the degraded state in the warning colour, not the failure colour', async () => {
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('degraded'));

    // jsdom does not resolve custom properties, so the declaration is the
    // subject. `hsl(var(--destructive))` is the dead-socket colour and
    // `var(--c-accent)` is the success colour; degraded is neither.
    const bg = statusDot().style.backgroundColor;
    expect(bg).toContain('--c-warning');
  });

  it('REPORTS the engine problem instead of withholding the whole diagnosis', async () => {
    // The same `status === 'ok'` guard gated the health detail rows and the
    // capability block, so the one state that needed them showed neither.
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('degraded'));

    const card = statusDot().closest('div.rounded-lg') as HTMLElement;
    const text = (card.textContent ?? '').replace(/\s+/g, ' ');
    expect(text, 'the backend version was withheld').toContain('0.2.0');
    // FINISH.md P3-1009. This read `toContain('unavailable')` -- the SERVER's
    // identifier, which this screen used to print verbatim, alongside
    // `not_configured` on the row below it. The subject of the assertion is
    // the sentence in the message beside it: the engine's status must not be
    // withheld. That is unchanged and is still what fails if the row goes
    // away; only the spelling on screen moved from a wire value to English.
    expect(text, "the engine's own status was withheld").toContain('Not answering');

    await waitFor(() => expect(screen.queryByText('Chat')).not.toBeNull());
    await waitFor(() => expect(screen.queryByText('Code execution')).not.toBeNull());
  });

  it('keeps the capability LABEL out of the sentence it labels', async () => {
    // Found by sight on the fixed screen, against a real degraded backend.
    // The rows were `items-center justify-between` with two free-flowing
    // spans, so a long bad-state sentence wrapped AROUND the label and the
    // two ran together: "...answered and then Chatrefused the request".
    // jsdom does not lay text out, so the CONTRACT is the subject: a label
    // that cannot shrink, and a value that takes the remaining width and
    // aligns right.
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(screen.queryByText('Chat')).not.toBeNull());

    const label = screen.getByText('Chat');
    const row = label.parentElement as HTMLElement;
    expect(label.className, 'the label can be squeezed by a long value').toContain('shrink-0');
    expect(row.className).toContain('items-start');
    const value = row.lastElementChild as HTMLElement;
    expect(value).not.toBe(label);
    expect(value.className).toContain('text-right');
    expect(value.className).toContain('flex-1');
  });

  it('offers the retry, because an engine that is still starting will answer next time', async () => {
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('degraded'));
    expect(screen.queryByRole('button', { name: /Retry connection/i })).not.toBeNull();
  });

  it('does not offer "Get started" on a backend that cannot answer a message', async () => {
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('degraded'));

    expect(screen.queryByText(/Setup is not finished/i)).not.toBeNull();
    expect(screen.queryByRole('button', { name: /^Get started$/i })).toBeNull();
  });

  it('records WHICH thing was broken, so the banner does not repeat the wrong sentence', async () => {
    stubDegradedBackend();
    await reachReady();
    await waitFor(() => expect(statusDot().getAttribute('data-reach')).toBe('degraded'));

    fireEvent.click(screen.getByRole('button', { name: /Skip - finish setup later/i }));
    // 'backend-unreachable' renders "RigRun cannot reach its own server right
    // now" — the same false statement, one screen later and after the wizard
    // has closed.
    await waitFor(() => expect(readSetupIncomplete()).toBe('no-model-server'));
  });
});
