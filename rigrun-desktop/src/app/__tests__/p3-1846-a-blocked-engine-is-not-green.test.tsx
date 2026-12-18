// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1846 — THE ENGINE STEP'S FAILURE DOT WAS 60% THE SUCCESS
 * COLOUR.
 *
 * Two blocking states, two very different dots:
 *
 *   "Ollama not found"              hsl(var(--destructive))            — red
 *   "Ollama installed but not
 *    running"                       color-mix(accent 60%, #EAB308)
 *
 * The second resolves, in the shipped dark theme, to
 * `color(srgb 0.548 0.685 0.427)` = rgb(140, 175, 109) — measured with
 * `getComputedStyle` on the production static export with the theme set to
 * dark. That is a yellow-green at hue 92 degrees. It sits beside a success dot
 * of `--c-accent` (#4DACB0) on the SAME card, and the screen also offers the
 * full-accent primary button "Choose model", so nothing about the rendering
 * says the engine cannot run. By sight the two states differ only by reading
 * the sentence.
 *
 * `--c-warning` already exists in globals.css for exactly this — #E0A84D in
 * dark, #7F5614 in light — and is what the rest of the app warns in.
 *
 * WHY THIS TEST ASSERTS THE DECLARATION AND NOT THE PIXEL: jsdom does not
 * resolve custom properties or `color-mix`, so `getComputedStyle` returns the
 * declaration verbatim. The measurement above is the by-sight half and lives
 * in the comment; this file pins the two facts a regression would have to
 * break — that the blocked states do not reuse the success token, and that
 * they use the warning token.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { Onboarding } from '../onboarding';

const ONBOARDING_SRC = path.join(process.cwd(), 'src', 'app', 'onboarding.tsx');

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

/**
 * The minimum preload surface `OllamaSetupStep` consults, answering one
 * engine state. This is the only way to reach those branches: without
 * `window.rigrun` the step renders its browser panel instead.
 */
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
    preferences: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
  };
}

/** The status dot on the engine card — the first 3x3 dot inside it. */
function engineDot(): HTMLElement {
  const dots = document.querySelectorAll<HTMLElement>('div.h-3.w-3.rounded-full');
  expect(dots.length, 'the engine card has no status dot').toBeGreaterThan(0);
  return dots[0];
}

async function atEngineStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: /Local AI engine/i })).not.toBeNull(),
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

describe('a blocked engine is not drawn in the success colour (P3-1846)', () => {
  it('draws "installed but not running" in the warning token', async () => {
    stubShell('installed-not-running');
    await atEngineStep();
    await waitFor(() =>
      expect(screen.queryByText(/Ollama installed but not running/i)).not.toBeNull(),
    );

    const bg = engineDot().style.backgroundColor;
    expect(bg, 'a blocking state is still drawn from the success token').not.toContain('--c-accent');
    expect(bg).toContain('--c-warning');
  });

  it('still draws a RUNNING engine in the success colour', async () => {
    // The other direction: the fix must not repaint the good state.
    stubShell('running');
    await atEngineStep();
    await waitFor(() => expect(screen.queryByText(/Ollama is running/i)).not.toBeNull());
    expect(engineDot().style.backgroundColor).toContain('--c-accent');
  });

  it('leaves "not found" red, because it was already right', async () => {
    stubShell('not-found');
    await atEngineStep();
    await waitFor(() => expect(screen.queryByText(/Ollama not found/i)).not.toBeNull());
    expect(engineDot().style.backgroundColor).toContain('--destructive');
  });

  it('has no 60%-of-accent blend left anywhere in the wizard', async () => {
    // The same expression appeared twice — the local engine line and the
    // remote-engine-not-answering line — and fixing one would have left the
    // other. Read as text so the second site cannot be missed.
    const src = fs.readFileSync(ONBOARDING_SRC, 'utf8');
    // Comments stripped, because this row's own explanation QUOTES the
    // expression it removed. A scanner that reads its own documentation as
    // evidence of the defect is the false-positive shape wave 59 spent a day
    // on; the assertion below is falsified against HEAD to prove it still
    // catches the real thing.
    const live = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(live, 'a 60% blend of the success colour is back').not.toMatch(
      /var\(--c-accent\)\s*60%/,
    );
    expect(live, 'the hardcoded amber literal is back').not.toContain('#EAB308');
  });
});
