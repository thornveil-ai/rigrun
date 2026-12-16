// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-811, P0-813, P3-1000, P3-1001, P3-1008, P3-1009 -- the wave-70A
// half of the 2026-09-15 dumb-user audit's onboarding findings.
//
// Every one of these was GREEN to every gate in this repository, which is the
// point of a judgement finding: each control existed, was reachable, was
// clickable, and did what its handler said. What none of them could ask is
// whether the screen told the truth about what the control was about to do.
//
//   P0-811  "Continue" opened a dialog titled "Confirm this download".
//           The LABEL asked `isModelInstalled(selection)`. The CLICK asked the
//           parent, which asks `plannedModels(selection, backendMode)` -- a
//           list that in local mode also carries `nomic-embed-text`. Two
//           readers of one question, and on the audited build they disagreed.
//   P0-813  With Llama 4 Scout (67.4 GB) selected, "the button that would
//           start it names neither the model nor the size."
//   P3-1000 Two radio groups on one screen in two colours, one of them red:
//           `input[name="backend-mode"]` computed `accent-color: auto` while
//           `input[name="model-preference"]` 200 px below set the product
//           teal. Both assert "checked" identically to any DOM query.
//   P3-1001 The sticky footer is opaque, draws no scrollbar and had no
//           shadow, so a card sliced through its middle read as a broken
//           render rather than as content continuing underneath.
//   P3-1008 The six-step wizard opened and closed with the same sentence.
//   P3-1009 The finish screen printed `not_configured`.
//
// The harness is the one `p3-1821-model-cards-say-which-one-is-chosen.test.tsx`
// and `p0-1648-degraded-is-not-unreachable.test.tsx` already use, deliberately:
// a third way of driving this wizard would be a third thing to keep true.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';
// RELATIVE, not `@/locales/...`. `source-roots.test.ts` is right to refuse the
// alias here: `@/` is declared as `./src/*` THEN `./apps/desktop/src/*`, so an
// aliased locale import resolves into the second root only because the first
// happens not to carry that path -- and it would silently re-point the day
// somebody adds `src/locales/`. The bundles this asserts on are a specific
// pair of files, so they are named as a specific pair of files.
import enOnboarding from '../../../apps/desktop/src/locales/en/onboarding.json';
import arOnboarding from '../../../apps/desktop/src/locales/ar/onboarding.json';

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

const WELCOME_CONTINUE = /Get started|I acknowledge/i;

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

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

/**
 * The exact body the audited backend sent, trimmed to the fields this screen
 * reads. `cloud_status: 'not_configured'` is P3-1009's subject verbatim.
 */
const AUDITED_HEALTH = {
  status: 'degraded',
  version: '0.2.0',
  ollama_status: 'unavailable',
  cloud_status: 'not_configured',
  cache_enabled: true,
  memory_status: 'ok',
};

function stubAuditedBackend() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) return json(AUDITED_HEALTH);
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
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

/** The step-4 primary: the one between Back and Skip. */
function primaryButton(): HTMLButtonElement {
  const back = screen.getByRole('button', { name: /^Back$/i });
  const row = back.parentElement;
  if (row === null) throw new Error('step 4 button row not found');
  const buttons = Array.from(row.querySelectorAll('button'));
  const primary = buttons[1];
  if (primary === undefined) throw new Error('step 4 primary button not found');
  return primary;
}

function primaryLabel(): string {
  return (primaryButton().textContent ?? '').replace(/\s+/g, ' ').trim();
}

function selectModelCard(match: RegExp) {
  const card = screen
    .getAllByRole('radio')
    .find((el) => match.test(el.textContent ?? ''));
  if (card === undefined) throw new Error('no model card matching ' + String(match));
  fireEvent.click(card);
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

describe('P0-811 -- the label and the click answer the same question', () => {
  it('does not say "Continue" when the click will open the download confirmation', async () => {
    installBackendOffline();
    // The audited machine: the CHAT model is on disk, the embedding model local
    // mode appends on the user's behalf is not. This is the exact state in
    // which the button said "Continue" and the modal said "Confirm this
    // download" for Nomic Embed Text (0.3 GB).
    installElectronShell(RX_9070_XT, ['gemma4:e4b']);
    await walkToModelStep();
    selectModelCard(/Gemma 4 E4B/);

    // Verbatim the assertion that failed before the fix.
    expect(primaryLabel()).not.toBe('Continue');
    expect(primaryLabel()).toMatch(/^Download /);
  });

  it('says "Continue" only when nothing at all will be downloaded', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, ['gemma4:e4b', 'nomic-embed-text']);
    await walkToModelStep();
    selectModelCard(/Gemma 4 E4B/);

    expect(primaryLabel()).toBe('Continue');
  });

  it('I4: treats nomic-embed-text:latest from Ollama as already installed so button says Continue and skips confirm', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, ['gemma3:4b', 'nomic-embed-text:latest']);
    await walkToModelStep();
    selectModelCard(/Gemma 3 4B/);

    expect(primaryLabel()).toBe('Continue');
    fireEvent.click(primaryButton());
    expect(screen.queryByTestId('download-confirm')).toBeNull();
  });

  it('I4: lists nomic-embed-text:latest as already on disk in confirm dialog when only chat model is missing', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, ['nomic-embed-text:latest']);
    await walkToModelStep();
    selectModelCard(/Gemma 3 12B/);

    expect(primaryLabel()).toBe('Download 8.1 GB & continue');
    fireEvent.click(primaryButton());
    const dialog = await screen.findByTestId('download-confirm');
    const text = (dialog.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toMatch(/One model file will be downloaded/i);
    expect(text).toMatch(/Nomic Embed Text.*already on disk/i);
  });
});

describe('P0-813 -- the button that spends the bytes says how many', () => {
  it('names the size of everything it is about to pull', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, ['gemma4:e4b']);
    await walkToModelStep();
    selectModelCard(/Gemma 4 E4B/);

    // 274,302,450 bytes of nomic-embed-text and nothing else: the one row the
    // wizard never showed the user. `downloadSizeGB` divides by 1e9.
    expect(primaryLabel()).toBe('Download 0.3 GB & continue');
  });

  it('names the size on the row the audit measured, Llama 4 Scout', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();
    selectModelCard(/Llama 4 Scout/);

    // The assertion is the SHAPE, not the constant: the model table is edited
    // often and a hard-coded 67.4 would make this test a bookkeeping chore
    // rather than a statement about the button. What must hold is that a
    // two-figure download is named on the control that starts it.
    expect(primaryLabel()).toMatch(/^Download \d+\.\d GB & continue$/);
  });
});

describe('P3-1000 -- one accent colour for both radio groups', () => {
  it('the deployment radios do not fall back to the platform accent', async () => {
    installBackendOffline();
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    await screen.findByRole('button', { name: /Continue/i });

    const deployment = document.querySelectorAll<HTMLInputElement>('input[name="backend-mode"]');
    const routing = document.querySelectorAll<HTMLInputElement>('input[name="model-preference"]');
    expect(deployment.length).toBeGreaterThan(0);
    expect(routing.length).toBeGreaterThan(0);

    // The inline style, not the computed value: jsdom resolves `accent-color:
    // auto` and the product's `var(--c-accent)` to the same empty string, so a
    // computed-style assertion here would pass against the defect. What the
    // fix changed is that both groups now DECLARE the same thing.
    for (const input of Array.from(deployment)) {
      expect(input.style.accentColor).toBe('var(--c-accent)');
    }
    for (const input of Array.from(routing)) {
      expect(input.style.accentColor).toBe('var(--c-accent)');
    }
  });

  it('the sticky footer declares that content continues underneath it', async () => {
    // P3-1001. The strip is opaque and the card behind it draws no scrollbar,
    // so without a shadow its border-top reads as the bottom of the page.
    installBackendOffline();
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    const continueBtn = await screen.findByRole('button', { name: /Continue/i });
    const strip = continueBtn.closest<HTMLElement>('.sticky');
    expect(strip).not.toBeNull();
    expect(strip?.style.boxShadow ?? '').not.toBe('');
  });
});

describe('P3-1003 / P3-1004 / I2 -- model cards carry compact tags and one accurate footnote under the list', () => {
  it('does not call the reader\'s own card "a different machine" in the footnote under the list', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    const footnote = screen.getByTestId('model-vram-footnote');
    const said = footnote.textContent ?? '';

    expect(said).not.toContain('a different machine');
    expect(said).toContain('same card as yours');
    expect(said).toContain('not read from your GPU');
  });

  it('keeps the honest sentence in the footnote when the card is genuinely different', async () => {
    installBackendOffline();
    installElectronShell({ ...RX_9070_XT, name: 'NVIDIA GeForce RTX 4080' }, []);
    await walkToModelStep();

    const said = screen.getByTestId('model-vram-footnote').textContent ?? '';
    expect(said).toContain('a different machine');
    expect(said).not.toContain('same card as yours');
  });

  it('an installed model says its bytes are on disk, not that they will be downloaded', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, ['gemma4:e4b']);
    await walkToModelStep();

    const row = screen
      .getAllByRole('radio')
      .find((el) => /Gemma 4 E4B/.test(el.textContent ?? ''));
    if (row === undefined) throw new Error('Gemma 4 E4B row not found');
    const text = (row.textContent ?? '').replace(/\s+/g, ' ');

    // The pill and the size line are drawn from the same `isInstalled`.
    expect(text).toContain('Installed');
    expect(text).toMatch(/\d+\.\d GB on disk/);
    expect(text).not.toMatch(/\d+\.\d GB download/);
  });
});

describe('P3-1006 -- Skip is legible and says what skipping costs', () => {
  it('is the same type size as the controls beside it, and has an accessible name', async () => {
    installBackendOffline();
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    const back = screen.getByRole('button', { name: /^Back$/i });
    const row = back.parentElement;
    if (row === null) throw new Error('step 4 button row not found');
    const buttons = Array.from(row.querySelectorAll('button'));
    const skip = buttons[2];
    if (skip === undefined) throw new Error('Skip not found');

    expect(skip.textContent?.trim()).toBe('Skip');
    // 11 px of grey with no title and no aria-label is what the audit
    // measured. `text-xs` is the class that produced it.
    expect(skip.className).toContain('text-sm');
    expect(skip.className).not.toContain('text-xs');
    expect(skip.getAttribute('aria-label') ?? '').toMatch(/without downloading/i);

    // AND IT IS STILL THE QUIETEST OF THE THREE. Without this the assertions
    // above also pass against a Skip promoted to a third competing call to
    // action, which is the defect with the volume turned up.
    expect(skip.style.backgroundColor).toBe('');
    expect(skip.style.border).toBe('');
  });
});

describe('P3-1008 -- the wizard does not end with the sentence it opened with', () => {
  it('the first and last primary buttons say different things, in every locale', () => {
    // A locale assertion rather than a six-step walk, because the defect is
    // that two STRINGS were equal and a walk would prove it in one language.
    const locales: [string, Record<string, string>][] = [
      ['en', enOnboarding as unknown as Record<string, string>],
      ['ar', arOnboarding as unknown as Record<string, string>],
    ];
    for (const [name, bundle] of locales) {
      expect(bundle['welcome.start'], name).toBeTruthy();
      expect(bundle['ready.getStarted'], name).toBeTruthy();
      expect(bundle['ready.getStarted'], name).not.toBe(bundle['welcome.start']);
    }
  });
});

describe('P3-1009 -- the finish screen does not print a server identifier', () => {
  it('renders cloud_status as a sentence rather than as `not_configured`', async () => {
    stubAuditedBackend();
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Ready' })).not.toBeNull());

    await waitFor(() => {
      expect(screen.queryByText('Not set up')).not.toBeNull();
    });
    // Verbatim the string the audit photographed on the finish screen.
    expect(document.body.textContent ?? '').not.toContain('not_configured');
  });

  it('I5: does not offer "Probe now" or "Probe my tailnet" on the onboarding Ready step', async () => {
    stubAuditedBackend();
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Ready' })).not.toBeNull());

    expect(screen.queryByRole('button', { name: /Probe now/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Probe my tailnet/i })).toBeNull();
  });
});
