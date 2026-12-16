// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// P3-1821 (and P3-1005) — ELEVEN BUTTONS, AND NOTHING SAID WHICH ONE HOLDS.
//
// Onboarding step 4 asks a pick-one-of-eleven question and renders the answers
// as plain `<button>`s. `querySelectorAll('input[type=radio]')` returned `[]`;
// there was no `role="radio"`, no `aria-checked` and no `aria-pressed`. The
// ONLY signal of which model the wizard will act on was a `card-selected-glow`
// class and a border colour.
//
// Step 2 of the SAME wizard asks the same kind of question with real
// `<input type="radio">` and `name` groups, so the wizard contains both the
// defect and its remedy, one screen apart. Two lanes found this independently.
//
// It is not cosmetic: step 4 is the screen that spends the user's disk and
// their download budget, and the primary button's own text changes with the
// selection ("Download & continue" vs "Continue"). A user who cannot perceive
// the selection cannot predict what the button will do.
//
// WHY `aria-checked` AND NOT `aria-pressed`: pressed describes a toggle that
// stands alone; checked describes a member of a group where exactly one holds.
// The row already draws itself a radio dot, so checked is what it looks like as
// well as what it is.
//
// EVERY ASSERTION IS THE ROLE QUERY THAT THREW BEFORE THE FIX.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

interface GpuFacts {
  present: boolean;
  name: string | null;
  type: string;
  vramGB: number | null;
  vramKnown: boolean;
  vramSource: string | null;
  detectedAt: string | null;
  error: string | null;
}

const RX_9070_XT: GpuFacts = {
  present: true,
  name: 'AMD Radeon RX 9070 XT',
  type: 'amd',
  vramGB: 16,
  vramKnown: true,
  vramSource: 'windows-registry-qwMemorySize',
  detectedAt: '2026-09-13T00:00:00Z',
  error: null,
};

function installBackendOffline() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

function installElectronShell(gpu: GpuFacts, installed: string[]) {
  const prefs = new Map<string, string>();
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup: {
      checkOllama: async () => ({ installed: true, path: '/usr/bin/ollama' }),
      ollamaStatus: async () => ({ running: true }),
      startOllama: async () => ({ ready: true }),
      listModels: async () => ({ models: installed.map((name) => ({ name, size: 0 })) }),
      installOllama: async () => ({ success: true }),
      pullModel: async () => ({ success: true }),
      gpuInfo: async () => gpu,
      onInstallStatus: () => () => {},
      onPullProgress: () => () => {},
      complete: async () => true,
    },
  };
}

async function walkToModelStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

describe('P3-1821 — the model list says which model is chosen', () => {
  it('the cards are a named group of radios, not eleven unrelated buttons', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // Verbatim the query that threw before the fix.
    const group = screen.getByRole('radiogroup', { name: /choose (your|a) model|model/i });
    const cards = screen.getAllByRole('radio');
    expect(cards.length).toBe(11);
    expect(cards.every((c) => group.contains(c))).toBe(true);
  }, 30_000);

  it('exactly one is checked, and it is the one the screen has highlighted', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    const cards = screen.getAllByRole('radio');
    const checked = cards.filter((c) => c.getAttribute('aria-checked') === 'true');
    expect(
      checked.length,
      'the selection existed only as a CSS class; the accessibility tree was told nothing',
    ).toBe(1);
    // The class and the ARIA state are two statements of one fact, so they are
    // asserted to agree rather than separately.
    expect(checked[0].className).toContain('card-selected-glow');
    for (const other of cards.filter((c) => c !== checked[0])) {
      expect(other.className).not.toContain('card-selected-glow');
    }
  }, 30_000);

  it('choosing another moves the checked state, not just the glow', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    const cards = screen.getAllByRole('radio');
    const first = cards.findIndex((c) => c.getAttribute('aria-checked') === 'true');
    const target = cards[(first + 1) % cards.length];

    fireEvent.click(target);

    await waitFor(() => {
      expect(target.getAttribute('aria-checked')).toBe('true');
    });
    const nowChecked = screen.getAllByRole('radio').filter(
      (c) => c.getAttribute('aria-checked') === 'true',
    );
    expect(nowChecked.length).toBe(1);
    expect(cards[first].getAttribute('aria-checked')).toBe('false');
  }, 30_000);
});
