// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-41 -- THE FIRST KEYBOARD ACTION IN THE PRODUCT WAS A DEAD LINK.
 *
 * Three findings, one screen, and they compound in the order a keyboard or
 * screen-reader user meets them:
 *
 *  1. "Skip to content" is rendered by `src/app/layout.tsx` on every page and
 *     is the FIRST Tab stop anywhere in the app. It targets `#main-content`,
 *     which exists only on `<main>` in the CHAT branch of page.tsx. During
 *     onboarding that element is not in the document, so the very first key
 *     press a new user can make goes nowhere.
 *  2. Activating a step left `document.activeElement` on `BODY` with no live
 *     region anywhere and a silently swapped `<h1>`, so nothing told a screen
 *     reader that the screen had changed -- and recovering meant Tabbing from
 *     the top, which starts at the dead link in (1).
 *  3. The deployment radio group -- the single most consequential choice in
 *     the wizard, where the product will run -- had an `sr-only` legend and no
 *     visible heading, while the LESS important Model Routing group below it
 *     had one.
 *
 * THE FIXES DELIBERATELY ADD NO NEW COPY. (1) is an id. (2) moves focus to the
 * new step, which is the standard SPA route-change remedy and is what makes a
 * screen reader read the new heading -- an `aria-live` region would have
 * needed a sentence, and a sentence needs a key in every locale. (3) unhides a
 * legend that already exists and is already translated.
 *
 * SAFETY: `fetch` records and throws, as in the sibling onboarding files, so
 * nothing here can reach a backend on :8787.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { Onboarding } from '../onboarding';

let attempted: string[] = [];

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempted.push(url);
      throw new Error('network blocked in tests: ' + url);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** The id `layout.tsx`'s skip link points at. Read, not retyped. */
const SKIP_TARGET = 'main-content';

function startWizard() {
  render(<Onboarding onComplete={() => {}} />);
}

function welcomeButton(): HTMLElement {
  return screen.getByRole('button', { name: /Get started|I acknowledge/i });
}

describe('P3-41 the skip link resolves during onboarding', () => {
  it('has the element the app-wide skip link targets', () => {
    startWizard();
    expect(
      document.getElementById(SKIP_TARGET),
      'the first Tab stop in the product is "Skip to content", and during onboarding its ' +
        `target #${SKIP_TARGET} is not in the document`,
    ).not.toBeNull();
  });
});

describe('P3-41 a step change is announced', () => {
  it('moves focus into the new step instead of leaving it on BODY', async () => {
    startWizard();

    await act(async () => {
      fireEvent.click(welcomeButton());
    });

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
    });

    await waitFor(() => {
      const active = document.activeElement;
      expect(
        active && active !== document.body,
        'after a step change focus is still on BODY, so nothing tells a screen-reader user ' +
          'that the screen changed and the only recovery is Tabbing from the top',
      ).toBe(true);
    });
  });
});

describe('P3-41 the deployment group has a visible heading', () => {
  it('does not hide the legend of the most consequential choice on the page', async () => {
    startWizard();
    await act(async () => {
      fireEvent.click(welcomeButton());
    });

    await waitFor(() => expect(document.querySelector('input[name="backend-mode"]')).not.toBeNull());

    const fieldset = document
      .querySelector('input[name="backend-mode"]')!
      .closest('fieldset');
    const legend = fieldset?.querySelector('legend');
    expect(legend, 'the deployment radio group has no legend at all').toBeTruthy();
    expect(
      legend!.className.includes('sr-only'),
      'the deployment group — where the product will RUN — is the only group on this screen ' +
        'with no visible heading, while Model Routing below it has one',
    ).toBe(false);
    expect((legend!.textContent ?? '').trim().length).toBeGreaterThan(0);
  });
});
