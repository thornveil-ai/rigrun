// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-43 — "Skip Setup" on a crashed wizard has to persist.
//
// WHAT HAPPENED
// -------------
// `page.tsx` wraps the wizard in an ErrorBoundary whose fallback offers Retry
// and Skip Setup. Skip Setup called `handleOnboardingComplete`, which sets a
// React state variable and NOTHING ELSE -- no encrypted preference, no
// electron-store `setupComplete` flag, no localStorage. Both of the flags
// `checkOnboarding` consults on the next launch were therefore untouched, so a
// user whose onboarding crashed met the identical crash on every subsequent
// start, and the only control offered was the one that had already failed to
// help them.
//
// It writes the flags now, and records WHY, so the install is not left looking
// finished when nothing was configured (P3-39's banner reads that reason).
//
// SAFETY: the wizard is replaced with a component that throws, so this file
// never renders the real one and issues no request. `fetch` is stubbed to
// throw regardless; :8787 on this workstation may be a live backend.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SETUP_INCOMPLETE_KEY } from '../setup-status';
// FINISH.md P3-229. This used to be `await import('../page')` INSIDE the test
// body. page.tsx pulls in most of the application -- sidebar, chat, stores,
// shiki, katex, xlsx -- and Vite transforms and loads that graph at the moment
// the import is evaluated. Measured here: 2.7s of a 2.8s test body in
// isolation, and 18.3s of the test's 30s budget in a quiet FULL run, because
// 32 forks are pushing their own graphs through the same transform pipeline at
// the same time. Under 2x CPU oversubscription it crossed 30s and the test
// reported as a failure -- four times out of five full runs. Nothing about the
// behaviour under test had changed; the module loader had simply eaten the
// budget meant for the assertion.
//
// A static import is loaded during COLLECTION, which vitest does not charge
// against testTimeout, and `vi.mock` below is still hoisted above it -- the
// wizard throws exactly as before. The bespoke 30s test timeout and the two
// 15s waitFor budgets that used to paper over this are gone with it: each
// assertion now gets the suite's ordinary budget, because each assertion is
// now the only thing inside it.
import Home from '../page';

// The wizard, replaced by one that cannot render. This is the state the
// ErrorBoundary exists for and the only way to reach its fallback.
vi.mock('@/app/onboarding', () => ({
  Onboarding: () => {
    throw new Error('boom during setup');
  },
  HAS_DOD_CONSENT_BANNER: false,
}));

function installMatchMedia() {
  if (typeof window.matchMedia === 'function') return;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  installMatchMedia();
  // React logs the caught render error; the throw is the point of the case.
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      throw new Error('network blocked in tests: ' + String(input));
    }),
  );
});

afterEach(() => {
  cleanup();
  consoleError.mockRestore();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('skipping a crashed wizard survives a restart (P3-43)', () => {
  it('writes the completion flag and records that nothing was configured', async () => {
    render(<Home />);

    // page.tsx resolves the onboarding flag before it renders the wizard at
    // all, but that resolution is microtasks -- there is no window.rigrun here
    // so it reads localStorage directly. 88ms, measured.
    const skip = await screen.findByRole('button', { name: /Skip Setup/i });
    expect(localStorage.getItem('rigrun_onboarding_completed')).toBeNull();

    fireEvent.click(skip);

    // The whole finding: this used to persist nothing, so the crash returned
    // on every launch.
    await waitFor(() =>
      expect(localStorage.getItem('rigrun_onboarding_completed')).toBe('true'),
    );
    // ...and the install is not left looking finished.
    expect(localStorage.getItem(SETUP_INCOMPLETE_KEY)).toBe('setup-crashed');
  });
});
