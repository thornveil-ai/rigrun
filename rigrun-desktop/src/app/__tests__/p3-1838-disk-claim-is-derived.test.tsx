// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1838, second half — STEP 2'S PRE-SELECTED DEFAULT QUOTED A DISK
 * FIGURE DERIVED FROM NOTHING.
 *
 * The sentence under "Local", which is the option already selected when a
 * stranger first sees this screen, read:
 *
 *     "Installs Ollama and downloads models - 50-200 GB of disk, and a GPU
 *      with 6 GB of VRAM for the entry model, up to 67 GB for the largest."
 *
 * "50-200 GB" was a literal in the locale file. The catalogue the wizard goes
 * on to offer runs from 3.3 GB (`gemma3:4b`) to 67.4 GB (`llama4:scout`), and
 * the tag the fit ladder picks on a 6-8 GiB card is `gemma4:e4b` at 9.6 GB. So
 * the floor was overstated by roughly 15x on the path most first runs take —
 * to a person who has not yet seen the product answer a single message.
 *
 * The VRAM half of that same sentence was ALREADY derived, by
 * `localVramRangeGB()`, for exactly this reason (P3-34). The disk half was
 * not, and it is the half a stranger reads as the price of admission.
 *
 * This test re-derives the numbers from `MODEL_OPTIONS` by parsing the source,
 * the way p0-136 and p0-275 do, so the assertion cannot drift with the value
 * it is checking.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { Onboarding } from '../onboarding';

const ROOT = process.cwd();
const ONBOARDING_SRC = path.join(ROOT, 'src', 'app', 'onboarding.tsx');
const EN = path.join(ROOT, 'apps', 'desktop', 'src', 'locales', 'en', 'onboarding.json');
const AR = path.join(ROOT, 'apps', 'desktop', 'src', 'locales', 'ar', 'onboarding.json');

/** Every `sizeBytes` in MODEL_OPTIONS, read out of the source. */
function catalogueSizesGB(): number[] {
  const src = fs.readFileSync(ONBOARDING_SRC, 'utf8');
  const start = src.indexOf('const MODEL_OPTIONS: ModelOption[] = [');
  expect(start, 'MODEL_OPTIONS is gone — nothing was checked').toBeGreaterThan(-1);
  const block = src.slice(start, src.indexOf('\n]', start));
  const sizes = [...block.matchAll(/sizeBytes: ([0-9_]+)/g)].map(
    (m) => Number(m[1].replace(/_/g, '')) / 1e9,
  );
  expect(sizes.length, 'no rows parsed out of MODEL_OPTIONS').toBeGreaterThan(5);
  return sizes;
}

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

async function localModeDescription(): Promise<string> {
  // FINISH.md P3-136 -- THE DESKTOP BRIDGE IS INSTALLED, AND IT HAS TO BE.
  //
  // The sentence this file is about -- "Installs Ollama and downloads models
  // - {{minDisk}}-{{maxDisk}} GB of disk" -- is the DESKTOP one. A browser
  // build cannot install anything, so it now renders a different sentence
  // that quotes no disk figure at all (P3-136), and this helper used to
  // delete `window.rigrun` before rendering. That made the subject of every
  // case below the browser sentence, which makes no claim for P3-1838 to
  // check.
  //
  // Only `setup` is installed. That is the exact predicate the description
  // branches on, so this fixture states the one fact under test rather than
  // standing up a whole bridge and hoping nothing else notices.
  (window as unknown as { rigrun: unknown }).rigrun = {
    setup: { isFirstRun: async () => true },
    platform: 'win32',
  };
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: /Get started|I acknowledge/i }));
  const local = await waitFor(() => {
    const el = document.querySelector<HTMLInputElement>(
      'input[name="backend-mode"][value="local"]',
    );
    expect(el).not.toBeNull();
    return el!;
  });
  expect(local.checked, 'Local is no longer the pre-selected default').toBe(true);
  return (local.closest('label')?.textContent ?? '').replace(/\s+/g, ' ');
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

describe("step 2's disk claim comes from the catalogue it is about (P3-1838)", () => {
  it('does not quote the 50-200 GB figure that was in no table', async () => {
    const text = await localModeDescription();
    expect(text, 'the un-derived disk range is back').not.toMatch(/50-200 GB/);
    expect(text, 'the un-derived disk range is back').not.toMatch(/50 to 200/);
  });

  it('quotes the smallest and largest models the wizard actually offers', async () => {
    const sizes = catalogueSizesGB();
    const min = Math.round(Math.min(...sizes));
    const max = Math.round(Math.max(...sizes));

    const text = await localModeDescription();
    expect(text).toContain(`${min}-${max} GB of disk`);

    // And the claim is now plausible for the path a first run takes: the
    // floor must not exceed the entry model this wizard pulls.
    expect(min).toBeLessThanOrEqual(10);
  });

  it('keeps the VRAM half of the same sentence, which was already derived', async () => {
    const text = await localModeDescription();
    expect(text).toMatch(/GB of VRAM for the entry model/);
    expect(text).toMatch(/for the largest/);
  });

  it('interpolates the same placeholders in both shipped locales', () => {
    // An en-only edit here renders a literal `{{minDisk}}` to Arabic readers.
    const en = JSON.parse(fs.readFileSync(EN, 'utf8')) as Record<string, string>;
    const ar = JSON.parse(fs.readFileSync(AR, 'utf8')) as Record<string, string>;
    const names = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

    const key = 'configure.mode.local.description';
    expect(names(en[key])).toEqual(['maxDisk', 'maxVram', 'minDisk', 'minVram']);
    expect(names(ar[key]), 'ar interpolates different names').toEqual(names(en[key]));
  });
});
