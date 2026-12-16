// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1024 -- "Arming Research makes the composer row fall apart",
// 2026-09-15 dumb-user audit.
//
// MEASURED, with a content panel open: the composer's control row became six
// controls in about 300 px, and the `Web search` pill came out 65 px wide and
// 34 px TALL against the 19 px of the Quick / Standard / Deep group beside
// it, because its label wrapped to two lines INSIDE the pill and the pill
// bulged to fit. That broke the row's baseline.
//
// The cause is one CSS default. A flex child is `flex-shrink: 1`, so the row's
// answer to not enough space was to squeeze each pill until its text broke.
// The row now wraps and the pills do not: each keeps its natural width and one
// line, and the ones that do not fit move to a second line.
//
// WHY THIS TEST IS A SOURCE READ, WHICH IS A WEAKER INSTRUMENT AND IS SAID SO
// HERE RATHER THAN LEFT TO BE NOTICED. The subject is genuinely two CSS
// declarations, and the only runner in this repository that could observe the
// symptom is a browser measuring layout at a constrained width -- jsdom
// computes none, and the audit's own note explains why no existing test saw
// it: the label fits on one line whenever nothing is squeezing the composer,
// so a fixed-width harness cannot reproduce it at all.
//
// WHAT IT CANNOT SEE: whether the wrapped row LOOKS right, whether 34 px
// became 19 px, and whether some later class overrides `white-space`. It can
// see that the declaration is present on every pill in the row rather than on
// the one the audit happened to photograph, which is the part a future edit
// is most likely to get wrong.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.resolve(here, '..', 'rich-input-container.tsx'), 'utf8');

/** The class string every pill in the composer's control row shares. */
const PILL = 'rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors';

describe('the composer control row wraps instead of breaking (P3-1024)', () => {
  it('the row is allowed to wrap', () => {
    expect(source).toContain(
      '<div className="flex flex-wrap items-center justify-end gap-2 px-2 pb-1.5 pt-0.5">',
    );
  });

  it('every pill in that row refuses to break its own label', () => {
    // Count both spellings rather than asserting the absence of the old one:
    // the comment beside the fix quotes the class string it replaced, so a
    // test that grepped for the old form would find the DOCUMENTATION of the
    // fix and report the fix as missing.
    const guarded = source.split(`whitespace-nowrap ${PILL}`).length - 1;
    const total = source.split(PILL).length - 1;

    expect(guarded).toBeGreaterThan(0);
    // The audit measured one pill. The class string is shared by the whole
    // row, so fixing only the photographed one would leave the same defect
    // one control over.
    expect(guarded).toBe(total);
  });
});
