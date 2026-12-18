// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2705.
 *
 * TWO HALVES, AND THE FIRST WAS ALREADY CLOSED.
 *
 * The row says the Ready step renders `{health.ollamaStatus}` -- a raw wire
 * token -- as its own UI. That was true when it was filed and is not any more:
 * P3-1009 added `humanHealthStatus`, and the five values the server can send
 * are named there. The first case below pins that, so it cannot quietly come
 * back.
 *
 * THE SECOND HALF WAS STILL OPEN AND IS WHAT THIS FILE IS FOR. `ollama_status`
 * is the LOCAL OLLAMA ENGINE and only that -- P0-1636 separated it from
 * `status` for exactly this reason -- so after the server ADOPTS a backend it
 * found on the machine, that field can honestly read "Not answering" while
 * chat answers 200. The screen showed that field and not the one about the
 * engine the product is USING. Both fields are individually defensible; the
 * screen was showing the wrong one, on the last page of the first run.
 *
 * SAFETY. `fetch` is stubbed and answers `/health`, `/v1/models` and the chat
 * ping only; every other URL throws, so nothing here can reach a live backend.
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

function stubHealth(health: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) return json({ status: 'ok', version: 'test', ...health });
      if (url.endsWith('/v1/models')) return json({ data: [{ id: 'gemma4:e4b' }] });
      if (url.endsWith('/v1/chat/completions')) {
        return json({ choices: [{ message: { content: 'ok' } }] });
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
  await waitFor(() => expect(screen.queryByText('Ollama')).not.toBeNull());
}

/** The value cell beside a label in the health-details list. */
function valueBeside(label: string): string {
  return screen.getByText(label).parentElement!.textContent!.replace(label, '').trim();
}

describe('P3-2705 - the Ready step names the engine that answers', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('never prints a raw wire token as its own UI', async () => {
    stubHealth({ ollama_status: 'not_configured', cloud_status: 'not_configured' });
    await reachReady();

    // The three tokens the server can send for these two fields. None of them
    // is a sentence and none of them may reach the screen.
    const body = document.body.textContent ?? '';
    for (const token of ['not_configured', 'unavailable']) {
      expect(body, `the wire token "${token}" is being rendered verbatim`).not.toContain(token);
    }
    expect(valueBeside('Ollama')).toBe('Not set up');
  });

  it('SAYS WHAT IS SERVING when the server adopted an engine it found', async () => {
    // The measured contradiction from the row: Ollama reports unavailable in
    // the same document that reports an adopted backend, while chat works.
    stubHealth({
      ollama_status: 'unavailable',
      cloud_status: 'not_configured',
      chat_backend: {
        state: 'adopted',
        base_url: 'http://127.0.0.1:11434',
        model: 'gemma4:e4b',
        elapsed_ms: 60_000,
        detail: 'found on this machine',
      },
    });
    await reachReady();

    // Pre-fix, this row did not exist: the screen said "Not answering" beside
    // Ollama and nothing at all about the engine that was serving.
    expect(
      valueBeside('Chat engine'),
      'the screen still says nothing about the engine the product is using',
    ).toContain('gemma4:e4b');
    // And the narrower field is still reported, honestly, rather than hidden.
    expect(valueBeside('Ollama')).toBe('Not answering');
  });

  it('names the model in words for a plain ready backend too', async () => {
    stubHealth({
      ollama_status: 'ok',
      cloud_status: 'not_configured',
      chat_backend: { state: 'ready', model: 'gemma4:e4b', elapsed_ms: 0 },
    });
    await reachReady();
    expect(valueBeside('Chat engine')).toBe('Answering with gemma4:e4b');
  });

  it('renders NO row at all when the backend does not report the field', async () => {
    // "or say nothing" -- the other half of the row's acceptance. A backend too
    // old to send `chat_backend` must not be described by a guess.
    stubHealth({ ollama_status: 'ok', cloud_status: 'not_configured' });
    await reachReady();
    expect(screen.queryByText('Chat engine')).toBeNull();
  });

  it('renders NO row for a state this build does not recognise', async () => {
    // Same rule one layer down, and the reason `readChatEngine` drops rather
    // than defaults: reporting an unknown state as `ready` is the P3-22 defect.
    stubHealth({
      ollama_status: 'ok',
      cloud_status: 'not_configured',
      chat_backend: { state: 'reticulating', model: 'x', elapsed_ms: 0 },
    });
    await reachReady();
    expect(screen.queryByText('Chat engine')).toBeNull();
  });
});
