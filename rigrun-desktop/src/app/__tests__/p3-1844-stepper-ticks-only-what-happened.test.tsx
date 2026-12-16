// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1844 and P3-1838 — THE ONBOARDING STEPPER PAINTED COMPLETION
 * TICKS ON STEPS THE USER SKIPPED.
 *
 * `isCompleted = i < currentIndex` — POSITION, not completion.
 *
 * TWO INDEPENDENT REPRODUCTIONS on a static production export:
 *
 *   P3-1844  Pressing "Skip for now" on the Engine step (Ollama not found)
 *            jumps to Ready, and the rail then shows Welcome / Configure /
 *            Engine / Model / Download ALL TICKED — with Model and Download
 *            never rendered and the engine never installed.
 *   P3-1838  One press of Continue on step 3 in a browser landed on step 6
 *            with Model and Download ticked. Same mechanism: that button is
 *            wired to the same `onSkip`.
 *
 * Driven at 1366x768 on the shipped build, the rail read
 * "WelcomeConfigureEngineModelDownload6Ready" with five checkmark glyphs,
 * while the body copy two inches below said "Setup is not finished. You can
 * skip, but chat will not work yet." The graphic contradicted the text beside
 * it.
 *
 * P3-39 had already fixed the remote/shared case by SHORTENING the rail. That
 * works only when the skip is known before the step list is built, which is
 * why the user-performed skip survived it.
 *
 * SAFETY. `fetch` records then throws; nothing reaches :8787.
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

type StepKey =
  | 'welcome'
  | 'configure'
  | 'ollama-setup'
  | 'model-select'
  | 'model-download'
  | 'ready';

/** What the rail CLAIMS about one step: 'done' | 'current' | 'not-done'. */
function stepState(key: StepKey): string | null {
  const el = screen.queryByTestId(`onboarding-step-${key}`);
  return el ? el.getAttribute('data-state') : null;
}

/** Every step the rail is currently drawing a completion tick on. */
function ticked(): StepKey[] {
  return (
    [
      'welcome',
      'configure',
      'ollama-setup',
      'model-select',
      'model-download',
      'ready',
    ] as StepKey[]
  ).filter((k) => stepState(k) === 'done');
}

/** The tick glyph is the claim a user reads. Count the drawn ones. */
function tickGlyphCount(): number {
  const rail = document.querySelector('div.mb-8.flex.items-center') as HTMLElement | null;
  return rail ? rail.querySelectorAll('svg').length : -1;
}

beforeEach(() => {
  installOfflineFetch();
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('the rail reports what happened, not where the user is (P3-1844/P3-1838)', () => {
  it('ticks nothing on the first screen', async () => {
    render(<Onboarding onComplete={() => {}} />);
    await waitFor(() => expect(stepState('welcome')).toBe('current'));
    expect(ticked()).toEqual([]);
    expect(tickGlyphCount()).toBe(0);
  });

  it('ticks Welcome once it has been acknowledged, and nothing else', async () => {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    await waitFor(() => expect(stepState('configure')).toBe('current'));
    expect(ticked()).toEqual(['welcome']);
  });

  it('does NOT tick the step that was skipped, or the two that never rendered', async () => {
    // THE P3-1844 / P3-1838 CASE. In a browser the Engine step's only button
    // is wired to `onSkip` — the same callback the desktop's "Skip for now"
    // uses — so this is the shipped skip path, not a stand-in for it.
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Ready' })).not.toBeNull());

    expect(ticked(), 'the rail ticked steps nobody performed').toEqual(['welcome', 'configure']);
    expect(stepState('ollama-setup'), 'the SKIPPED step was ticked').toBe('not-done');
    expect(stepState('model-select'), 'a step that never rendered was ticked').toBe('not-done');
    expect(stepState('model-download'), 'a step that never rendered was ticked').toBe('not-done');
    expect(stepState('ready')).toBe('current');
    expect(tickGlyphCount(), 'five checkmarks were drawn for two completed steps').toBe(2);
  });

  it('does not contradict the sentence printed beside it', async () => {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    // The honest half, which was always there. It waits for `apiFetch` to
    // finish retrying the dead socket, which is why the window is wide.
    await waitFor(() => expect(screen.queryByText(/Setup is not finished/i)).not.toBeNull(), {
      timeout: 25_000,
    });
    // The graphic half, which said the opposite.
    expect(ticked()).not.toContain('ollama-setup');
    expect(ticked()).not.toContain('model-download');
  }, 40_000);

  it('does not fill the connector behind a step that was skipped', async () => {
    // The connector is the same claim drawn as a line, and it was keyed on
    // `i < currentIndex` too.
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Ready' })).not.toBeNull());

    const rail = document.querySelector('div.mb-8.flex.items-center') as HTMLElement;
    const filled = [...rail.querySelectorAll<HTMLElement>('div.h-px')].filter((d) =>
      d.style.backgroundColor.includes('--c-accent'),
    );
    // Welcome -> Configure, Configure -> Engine. Not the three after it.
    expect(filled.length).toBe(2);
  });

  it('keeps the rail short on the remote path, which is P3-39 and still holds', async () => {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));

    const shared = document.querySelector(
      'input[name="backend-mode"][value="shared"]',
    ) as HTMLInputElement;
    fireEvent.click(shared);
    const url = document.getElementById('onboarding-remote-url') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'http://192.0.2.10:8787' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Ready' })).not.toBeNull());
    // The three steps this path does not have are not drawn at all — so there
    // is nothing to tick and nothing to explain away.
    expect(stepState('ollama-setup')).toBeNull();
    expect(stepState('model-select')).toBeNull();
    expect(stepState('model-download')).toBeNull();
    expect(ticked()).toEqual(['welcome', 'configure']);
  });
});
