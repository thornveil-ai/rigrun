// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The colour tokens must pass WCAG AA as PAIRS, not as tokens.
//
// FINISH.md P3-7. `--c-text-secondary` was fixed once against `--c-bg-primary`,
// the passing ratio was written into a comment beside the token, and the class
// was declared closed. It was 4.25:1 on `--c-bg-secondary`, 3.94:1 on
// `--c-bg-tertiary` and 3.82:1 on `--c-bg-hover` the whole time. A DOM census of
// the running app (both themes, chat + settings) found text-secondary rendered
// on four distinct surfaces and text-tertiary on two, so there was never a
// single background to verify against.
//
// This test enumerates the two sets and checks the whole cross-product. The
// point is not to re-derive what a screenshot crawl already measures —
// `apps/desktop/e2e/qa-capture.spec.ts` does that, on the sixteen screens it
// visits, at rest. This runs on all pairs, including surfaces a crawl never
// sees: `--c-bg-hover` mostly exists while a pointer is over a row.
//
// FINISH.md P3-308. The token lists, the WCAG arithmetic and the globals.css
// parser used to live HERE, and a second, weaker copy of the same idea lived
// in scripts/validate-contrast.js — nine hand-typed pairs out of 26 tokens,
// over design-system/tokens.json, which nothing ships. They now share one
// definition, scripts/design-token-roles.mjs, so the two cannot drift apart
// again and the script cannot be the weaker of the pair. That module's header
// carries the full statement of what neither of them checks.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import {
  TEXT_TOKENS,
  SURFACE_TOKENS,
  THEMES,
  KNOWN_GAPS,
  AA_NORMAL,
  contrast,
  derivePairs,
  parseThemes,
} from '../../../scripts/design-token-roles.mjs';

const CSS = fs.readFileSync(path.resolve(__dirname, '..', 'globals.css'), 'utf8');

describe('design token contrast', () => {
  const themes = parseThemes(CSS);

  it('defines every token the contract names, in both themes', () => {
    for (const theme of ['light', 'dark'] as const) {
      for (const t of [...TEXT_TOKENS, ...SURFACE_TOKENS]) {
        expect(themes[theme][t], `${t} is undefined in ${theme}`).toMatch(/^#[0-9A-Fa-f]{6}$/);
      }
    }
  });

  it('shares its pair definition with scripts/validate-contrast.js', () => {
    // The point of P3-308. If someone re-adds a private list to either side,
    // the cross-product stops being one number and the CLI gate silently
    // becomes the weaker of two checks again.
    expect(TEXT_TOKENS).toContain('--c-accent');
    expect(THEMES).toEqual(['light', 'dark']);
    expect(derivePairs(themes)).toHaveLength(
      TEXT_TOKENS.length * SURFACE_TOKENS.length * THEMES.length,
    );
  });

  it('every text token clears WCAG AA 4.5:1 on every surface token', () => {
    const failures: string[] = [];
    const gapsThatNowPass: string[] = [];
    let checked = 0;

    for (const p of derivePairs(themes)) {
      const ratio = contrast(p.fgHex, p.bgHex);
      checked += 1;
      const known = KNOWN_GAPS[p.key];
      if (ratio < AA_NORMAL) {
        if (!known) failures.push(`${p.theme}: ${p.fg} ${p.fgHex} on ${p.bg} ${p.bgHex} = ${ratio.toFixed(2)}:1`);
      } else if (known) {
        gapsThatNowPass.push(`${p.key} = ${ratio.toFixed(2)}:1 — remove it from KNOWN_GAPS`);
      }
    }

    // The count is the work: a loop that skipped pairs would be reporting a
    // number it had not earned, which is the defect this file was joined to.
    expect(checked).toBe(TEXT_TOKENS.length * SURFACE_TOKENS.length * THEMES.length);
    expect(failures, `contrast pairs below AA:\n${failures.join('\n')}`).toEqual([]);
    // A known gap that has been fixed must stop being described as a gap.
    expect(gapsThatNowPass, `stale KNOWN_GAPS entries:\n${gapsThatNowPass.join('\n')}`).toEqual([]);
  });

  it('keeps a visible three-step text hierarchy in both themes', () => {
    // Raising every grey until it passes collapses the ramp: before this change
    // dark secondary and tertiary sat at 4.96:1 and 4.94:1 against
    // --c-bg-primary — one colour wearing two names.
    for (const theme of ['light', 'dark'] as const) {
      const bg = themes[theme]['--c-bg-primary'];
      const primary = contrast(themes[theme]['--c-text-primary'], bg);
      const secondary = contrast(themes[theme]['--c-text-secondary'], bg);
      const tertiary = contrast(themes[theme]['--c-text-tertiary'], bg);
      expect(primary, `${theme}: primary must outrank secondary`).toBeGreaterThan(secondary * 1.2);
      expect(secondary, `${theme}: secondary must outrank tertiary`).toBeGreaterThan(tertiary * 1.2);
    }
  });

  it('puts readable text on the tokens that are used as button fills', () => {
    // A fill token is a surface too. Light --c-danger carried #fff at 3.76:1.
    expect(contrast('#FFFFFF', themes.light['--c-danger'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(themes.dark['--c-bg-primary'], themes.dark['--c-danger'])).toBeGreaterThanOrEqual(4.5);

    // --c-bg-primary is the established label colour on an accent fill: forty
    // call sites use that pair for the primary button. In light theme it read
    // 2.36:1, which is how "I ACKNOWLEDGE" and "Skip to content" turned up in
    // the crawl. Both themes now, or the button regresses silently again.
    for (const theme of ['light', 'dark'] as const) {
      expect(
        contrast(themes[theme]['--c-bg-primary'], themes[theme]['--c-accent']),
        `${theme}: the primary button's own label fails on its fill`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(themes[theme]['--c-bg-primary'], themes[theme]['--c-accent-hover']),
        `${theme}: the primary button's label fails once hovered`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('puts a readable label on every status fill a button uses', () => {
    // FINISH.md P3-15. Six buttons filled a status colour and hardcoded
    // `color: '#fff'` on top of it — Cancel on --c-danger (2.77:1 in dark),
    // Approve on #10b981 (2.54:1), Pause on #f59e0b (2.15:1), Promote Winner
    // on #22c55e (2.28:1). All six now use --c-bg-primary as the label, which
    // is the pair the primary button has always used on --c-accent.
    //
    // Asserted here so the label cannot regress by a token moving underneath
    // it. That no component writes '#fff' there again is a different claim,
    // and literal-colour-pairs.test.ts is the one that makes it.
    for (const theme of ['light', 'dark'] as const) {
      for (const fill of ['--c-danger', '--c-warning', '--c-success', '--c-accent'] as const) {
        expect(
          contrast(themes[theme]['--c-bg-primary'], themes[theme][fill]),
          `${theme}: a button label on ${fill} ${themes[theme][fill]} fails AA`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
