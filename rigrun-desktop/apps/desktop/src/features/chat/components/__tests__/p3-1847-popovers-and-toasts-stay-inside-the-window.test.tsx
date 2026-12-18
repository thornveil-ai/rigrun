// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1847 -- TWO THINGS RENDERED WHERE THE USER COULD NOT READ THEM,
 * AND NEITHER HAD A SELECTOR THAT WOULD FAIL.
 *
 * WHAT THIS FILE CAN AND CANNOT PROVE, said first.
 * jsdom computes no layout: every rect is zero and no stylesheet is applied.
 * So it cannot reproduce "the tick sat at x~1176 of an 1184px window" and it
 * cannot ask a browser which element painted on top. The real pixel proof
 * belongs to e2e and is owed there.
 *
 * What it CAN hold is the two properties that made the pixels wrong, each a
 * plain fact about the tree rather than about its appearance:
 *
 *   1. THE MENU CHOOSES ITS SIDE. `getBoundingClientRect` is stubbed to put
 *      the trigger near the right edge of a known window width, and the panel
 *      must anchor to its right. Unstubbed -- a trigger at x=0 -- it must
 *      anchor left, so the assertion cannot be satisfied by hardcoding either
 *      side.
 *
 *   2. NOTIFICATIONS OUTRANK DIALOGS. settings-dialog.tsx reaches the screen
 *      through `createPortal(..., document.body)`, which appends it AFTER the
 *      app root that holds the toast layer. Both used to declare z-index 9999,
 *      and equal z-index inside one stacking context is decided by document
 *      order -- so the dialog won, and a failure raised while Settings was
 *      open was painted underneath it. The z is read out of the rendered class
 *      rather than from `getComputedStyle`, because no Tailwind CSS is loaded
 *      here and the class token is the thing that was wrong.
 */

import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// P0-218's rule: spread the real module and override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: () => undefined,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';
import { ToastContainer } from '@/components/Toast';

const WINDOW_WIDTH = 1184;

// motion/react's reduced-motion probe needs matchMedia in jsdom.
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

function localModel(name: string) {
  return {
    name,
    size: 4_000_000_000,
    size_human: '4.0 GB',
    digest: `sha256-${name}`,
    modified_at: '2026-01-01T00:00:00Z',
  };
}

/** The panel is the element carrying `dropdown-enter`. */
function panelClass(): string {
  const el = document.querySelector('.dropdown-enter');
  if (!el) throw new Error('the model menu did not open');
  return el.className.toString();
}

let rectSpy: { mockRestore: () => void } | null = null;

/** Put every element's left edge at `left`, which is all this component reads. */
function stubLeftEdge(left: number): void {
  rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({
      x: left, y: 0, left, top: 0, right: left + 120, bottom: 28,
      width: 120, height: 28, toJSON: () => ({}),
    } as DOMRect);
}

async function openTheMenu(): Promise<void> {
  render(<ModelSelector value="auto" onChange={() => {}} />);
  const trigger = document.querySelector('button') as HTMLElement;
  await act(async () => {
    trigger.click();
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: WINDOW_WIDTH, configurable: true });
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
  };
  useModelStore.setState({
    localModels: ['gemma4:e4b', 'qwen3:8b'].map(localModel),
    cloudModels: [],
    favoritedCloudModels: [],
    loadingLocal: false,
    loadingCloud: false,
    localError: null,
    servedModel: null,
  } as never);
});

afterEach(() => {
  rectSpy?.mockRestore();
  rectSpy = null;
  cleanup();
  vi.clearAllMocks();
});

describe('P3-1847 the model menu stays inside the window', () => {
  it('anchors to its right edge when the trigger is near the right of the window', async () => {
    // 1100 + the 280px floor = 1380, well past 1184.
    stubLeftEdge(1100);
    await openTheMenu();

    const cls = panelClass();
    expect(cls, `the menu still grows rightward off the window: ${cls}`).toContain('right-0');
    expect(cls).not.toContain('left-0');
  });

  it('anchors to its left edge when there is room, so the fix is not a constant', async () => {
    stubLeftEdge(0);
    await openTheMenu();

    const cls = panelClass();
    expect(cls).toContain('left-0');
    expect(cls).not.toContain('right-0');
  });

  it('cannot be wider than the window even when it does fit', async () => {
    stubLeftEdge(0);
    await openTheMenu();

    expect(
      panelClass(),
      'a window narrower than the panel must clip the panel, not push it off screen',
    ).toContain('max-w-[calc(100vw-1rem)]');
  });
});

describe('P3-1847 a notification outranks every dialog', () => {
  /** The numeric z from a Tailwind `z-[N]` class token. */
  function zOf(className: string): number {
    const m = /(?:^|\s)z-\[(\d+)\]/.exec(className);
    if (!m) throw new Error(`no z-[N] class on ${className}`);
    return Number(m[1]);
  }

  it('the toast layer declares a higher z-index than the settings dialog overlay', () => {
    render(<ToastContainer />);
    const toasts = screen.getByLabelText(/notifications/i);

    // The dialog's overlay class is read from its source rather than rendered:
    // SettingsDialog needs a dozen stores and a portal, and the NUMBER is what
    // this test is about.
    const src = readFileSync(
      join(__dirname, '..', '..', '..', 'sidebar', 'settings-dialog.tsx'),
      'utf8',
    );
    const overlay = /className="fixed inset-0 z-\[(\d+)\] flex items-center justify-center"/.exec(src);
    expect(overlay, 'settings-dialog.tsx no longer declares its overlay this way').toBeTruthy();

    expect(
      zOf(toasts.className.toString()),
      'the dialog is portalled to document.body, so at EQUAL z-index it paints last and covers ' +
        'every toast raised while it is open — which is the one moment this app most needs one',
    ).toBeGreaterThan(Number(overlay![1]));
  });
});
