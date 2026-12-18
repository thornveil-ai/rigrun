// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1855 / P3-2899 — STEP 4 GAVE TWO ANSWERS TO "WHICH MODEL" AND
 * NEITHER SAID WHICH QUESTION IT ANSWERED.
 *
 * P3-1831 removed the third answer (a static "The recommended default" blurb
 * sitting on a value `bestFitIndex` derives per machine). The remaining two are
 * deliberate and were undocumented:
 *
 *   the `Recommended` badge  ->  `bestFitIndex`          most capable that FITS
 *   the PRE-SELECTED row     ->  `bestInstalledFitIndex` most capable ON DISK
 *
 * Different questions with different right answers, presented as two bare
 * highlights on one screen. Two recommendations are fine; two unexplained ones
 * are a coin toss.
 *
 * The fix is copy in the step's own subtitle rather than two new badges, and it
 * uses a key that already exists in both locales — minting a pair of new keys
 * for one sentence is how a locale bundle grows an orphan (the shape
 * `rolling-memory-degraded-banner.tsx` records at length).
 */

import { describe, it, expect } from 'vitest';
import en from '@/locales/en/onboarding.json';
import ar from '@/locales/ar/onboarding.json';

const SUB = 'model.subtitle';

describe('P3-1855 two highlights say which question they answer', () => {
  it('the English subtitle distinguishes the badge from the pre-selection', () => {
    const s = en[SUB];
    expect(s).toBeTruthy();
    // The badge's question: what fits this GPU.
    expect(s.toLowerCase()).toContain('badge');
    // The pre-selection's question: what is already here.
    expect(s.toLowerCase()).toMatch(/downloaded already|already downloaded/);
    // And it still says what the step is for.
    expect(s.toLowerCase()).toContain('download');
  });

  it('Arabic carries the same two clauses', () => {
    const s = ar[SUB];
    expect(s).toBeTruthy();
    expect(s.length, 'the Arabic subtitle was not extended with it').toBeGreaterThan(
      en[SUB].length / 3,
    );
    // "already downloaded" — the clause that names the pre-selection's question.
    expect(s).toContain('مُنزّل');
  });

  it('the badge label is unchanged, because the explanation is not a new badge', () => {
    expect(en['model.recommended']).toBe('Recommended');
  });
});
