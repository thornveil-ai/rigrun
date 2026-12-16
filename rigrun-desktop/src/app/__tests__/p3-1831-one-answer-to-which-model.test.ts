// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1831, the half that is not a design question — A STATIC BLURB
 * CLAIMED TO BE THE RECOMMENDATION.
 *
 * Step 4 gave three different answers to "which model should I pick": the
 * pre-selected row was *Gemma 4 12B*, the `Recommended` badge sat on
 * *Gemma 3 12B - vision*, and *Gemma 4 E4B*'s body text read
 * "The recommended default."
 *
 * Two of those three are a deliberate design: the badge is derived per machine
 * by `bestFitIndex`, and the pre-selection prefers a model already on disk
 * (P0-1044). They answer different questions and the screen does not yet say
 * so — that stays open.
 *
 * The third is not a design question at all. `model.opt.gemma4-e4b` is a
 * hardcoded per-model sentence, and no hardcoded sentence can be the authority
 * on a value `bestFitIndex` computes from the user's own VRAM: the ladder puts
 * the recommendation on `gemma3:12b` at 12 and 16 GiB and on `gemma4:31b` at
 * 24 and 32 GiB, so on most cards the sentence was simply false. It is gone.
 *
 * The gate is over the LOCALE FILES rather than a render, because the defect
 * was a value in them and because the same claim must not reappear on any
 * other row's blurb.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const EN = path.join(ROOT, 'apps', 'desktop', 'src', 'locales', 'en', 'onboarding.json');

function locale(p: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, string>;
}

describe("no model blurb claims to be the recommendation (P3-1831)", () => {
  it('leaves the word "recommended" to the derived badge and the derived CTA', () => {
    const en = locale(EN);
    const offenders = Object.entries(en)
      .filter(([k]) => k.startsWith('model.opt.'))
      .filter(([, v]) => /recommend/i.test(v))
      .map(([k, v]) => `${k}: ${v}`);
    expect(
      offenders,
      'a per-model blurb is asserting a recommendation that bestFitIndex derives per machine',
    ).toEqual([]);
  });

  it('still keeps the badge and the CTA, which ARE derived', () => {
    // The other direction: this must not have been "fixed" by deleting the
    // recommendation vocabulary from the screen entirely.
    const en = locale(EN);
    expect(en['model.recommended']).toBeTruthy();
    expect(en['model.downloadStack']).toMatch(/recommended/i);
  });
});
