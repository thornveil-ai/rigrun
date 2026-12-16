// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1856 / P3-2884 — AN ENGINE THAT CANNOT RUN GOT THE CONFIDENT
 * PRIMARY BUTTON.
 *
 * Separate from P3-1846's colour, and found while fixing it. The Engine step's
 * footer branched its primary action on `ollamaInstalled || ollamaRunning`:
 *
 *   "Ollama installed but not running"  BLOCKING   full-accent "Choose model"
 *   "Ollama not found"                  BLOCKING   outlined    "Skip for now"
 *
 * The state that can be recovered from was styled as success; the one needing
 * an install was styled as retreat. A button's weight is a claim about whether
 * the step succeeded.
 *
 * It was also a TWO-primary screen: P0-1649 put a full-accent "Start now" in
 * the card body for exactly this state, so the one thing the user should press
 * and the thing that walks past it were drawn identically. The fix moves the
 * footer to the outlined treatment when the engine is not running, which leaves
 * a single primary on the card and does not take the continue affordance away.
 *
 * Like P3-1846 this asserts the DECLARATION, not the pixel: jsdom does not
 * resolve custom properties.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

const WELCOME_CONTINUE = /Get started|I acknowledge/i;

function installOfflineFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

function stubShell(state: 'not-found' | 'installed-not-running' | 'running') {
  (window as unknown as Record<string, unknown>).rigrun = {
    setup: {
      ollamaStatus: async () => ({
        running: state === 'running',
        host: 'http://127.0.0.1:11434',
        source: 'default',
        onThisMachine: true,
        supervised: false,
      }),
      checkOllama: async () => ({ installed: state !== 'not-found' }),
      startOllama: async () => ({ ready: state === 'running' }),
      listModels: async () => ({ models: [] }),
    },
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
  };
}

async function atEngineStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: /Local AI engine/i })).not.toBeNull(),
  );
}

/** Every button on the card whose background is declared as the accent token. */
function accentButtons(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('button')).filter((b) =>
    (b.style.backgroundColor || '').includes('--c-accent'),
  );
}

beforeEach(() => {
  installOfflineFetch();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

describe('an engine that cannot run is not the primary action (P3-1856)', () => {
  it('does not give "Choose model" the primary weight while the engine is down', async () => {
    stubShell('installed-not-running');
    await atEngineStep();
    await waitFor(() =>
      expect(screen.queryByText(/Ollama installed but not running/i)).not.toBeNull(),
    );

    const choose = await screen.findByRole('button', { name: /Choose model/i });
    expect(
      choose.style.backgroundColor,
      'a blocking state still styles the walk-past as success',
    ).not.toContain('--c-accent');

    // The step must still be escapable — the row's objection is the weight,
    // not the existence of the control.
    expect(choose).toBeEnabled();

    // And there is exactly one primary on the card: P0-1649's "Start now".
    const primaries = accentButtons();
    expect(primaries.map((b) => b.textContent)).toEqual(
      expect.arrayContaining([expect.stringMatching(/Start/i)]),
    );
    expect(primaries.length, 'two primaries on one card').toBe(1);
  });

  it('gives "Choose model" the primary weight once the engine IS running', async () => {
    stubShell('running');
    await atEngineStep();
    await waitFor(() => expect(screen.queryByText(/Ollama is running/i)).not.toBeNull());

    const choose = await screen.findByRole('button', { name: /Choose model/i });
    expect(choose.style.backgroundColor).toContain('--c-accent');
  });

  it('leaves "not found" on the outlined skip, because it was already right', async () => {
    stubShell('not-found');
    await atEngineStep();
    await waitFor(() => expect(screen.queryByText(/Ollama not found/i)).not.toBeNull());

    const skip = await screen.findByRole('button', { name: /Skip for now/i });
    expect(skip.style.backgroundColor || '').not.toContain('--c-accent');
  });
});
