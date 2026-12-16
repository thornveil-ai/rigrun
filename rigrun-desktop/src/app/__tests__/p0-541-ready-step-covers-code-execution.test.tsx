// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-541, the Ready-step half.
 *
 * The Ready step is this product's ONE consolidated degradation report -- the
 * screen a new user reads before landing in chat -- and it covered three
 * dependencies of eight. It was silent about the container engine, on a
 * product whose default configuration has none, so a stranger finished setup
 * with no statement anywhere that code the model writes would run on their own
 * machine.
 *
 * THE UNKNOWN CASE IS FIRST. The server sends `isolated: null` when its last
 * reading has expired; that is not `false`, and a row that renders it as
 * "runs on this machine" is making a claim about a machine nobody looked at.
 *
 * SAFETY. `fetch` is stubbed and answers `/health` only; every other URL
 * throws, so nothing here can reach the developer's live backend on :8787.
 * This is the same recorder shape onboarding-auth.test.tsx uses and for the
 * same reason: ReadyStep will not probe anything until health returns.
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
 * Answer the three requests ReadyStep makes, and NOTHING else.
 *
 * The model list and the one-token ping are answered successfully on purpose:
 * this case is about the code-execution row, and a failing chat probe would
 * put the step into `apiFetch`'s retry/backoff and make the assertion a race.
 * Every other URL throws, so nothing reaches a live backend.
 */
function stubHealth(sandbox: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) {
        return json({ status: 'ok', version: 'test', ollama_status: 'connected', sandbox });
      }
      if (url.endsWith('/v1/models')) return json({ data: [{ id: 'gemma3:4b' }] });
      if (url.endsWith('/v1/chat/completions')) {
        return json({ choices: [{ message: { content: 'ok' } }] });
      }
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

/** Walk the local path to the Ready step. Non-Electron, so two Continues. */
async function reachReady() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  await waitFor(() => expect(screen.queryByText('Code execution')).not.toBeNull());
}

describe('P0-541 - the Ready step covers code execution', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('a backend that reports no sandbox block says NOT KNOWN', async () => {
    stubHealth(undefined);
    await reachReady();
    const row = screen.getByText('Code execution').parentElement!;
    expect(row.textContent).toContain('Not known');
    expect(row.textContent).not.toContain('Runs on this machine');
    expect(row.textContent).not.toContain('Isolated in a container');
  });

  it('an EXPIRED reading (isolated: null) says NOT KNOWN, not "runs on this machine"', async () => {
    stubHealth({ status: 'unknown', isolated: null, measured_age_seconds: 900 });
    await reachReady();
    const row = screen.getByText('Code execution').parentElement!;
    expect(row.textContent).toContain('Not known');
    expect(row.textContent).not.toContain('Runs on this machine');
  });

  it('a machine with no container engine is told so, with no errand attached', async () => {
    stubHealth({ status: 'unavailable', isolated: false, measured_age_seconds: 2 });
    await reachReady();
    const row = screen.getByText('Code execution').parentElement!;
    expect(row.textContent).toContain('Runs on this machine, not in a container');
    // A Docker-less machine is a legitimate degradation of this product, not a
    // fault of the user's, and an onboarding step must not hand out homework.
    expect(row.textContent).not.toMatch(/install|download|https?:\/\//i);
  });

  it('an isolated backend earns the tick', async () => {
    stubHealth({ status: 'ok', isolated: true, measured_age_seconds: 1 });
    await reachReady();
    const row = screen.getByText('Code execution').parentElement!;
    expect(row.textContent).toContain('Isolated in a container');
  });
});
