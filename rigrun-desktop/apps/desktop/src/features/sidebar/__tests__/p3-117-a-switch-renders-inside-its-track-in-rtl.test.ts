// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-117 (1) -- every switch in Settings rendered its knob OUTSIDE
// its track under dir="rtl".
//
// The knob is `position: absolute` with no horizontal inset, so its static
// position is the CONTENT START of the track. Under dir="rtl" that is the
// track's RIGHT edge, and `transform: translateX(22px)` then pushes it a
// further 22px to the right -- clear of the pill. Three separate copies of the
// same switch are written out in this directory and all three did it.
//
// WHY THIS IS A SOURCE READ AND SAYS SO (WAVES.md checklist item 8): jsdom
// computes no layout. There is no geometry to assert on and no browser in this
// suite, so "the knob is inside the track" is not measurable here. What IS
// measurable, and what the defect actually is, is WHICH CSS PROPERTY anchors
// the knob -- a name in a style object. That is the same argument
// p3-3221-an-on-switch-is-not-the-fainter-one.test.tsx makes for the colour
// half of the same elements.
//
// THE TRAP THIS GUARDS, and it is the reason the rule is written as a ban
// rather than a requirement: `insetInlineStart: 0` LOOKS like the modern,
// direction-aware answer and REPRODUCES THE BUG EXACTLY, because the inline
// start is the content start. Only a physical `left` is written against a
// positive translateX.
//
// WHAT NEITHER THIS NOR ANY TEST HERE CAN SEE:
//   - the rendered position. A browser is required and this suite has none.
//   - that the knob travels the idiomatic way in RTL. It does not: it still
//     moves left-to-right. That is inside the track and readable, and flipping
//     the travel means a direction-aware transform -- which is the string
//     p3-3221 enumerates knobs by, so it belongs to whoever owns both rows.
//   - P3-117 (2), the bidi half. Untranslated English inside an RTL container
//     still has its trailing punctuation moved to the front.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const SIDEBAR = path.resolve(__dirname, '..');

/** The transform is what makes an element a toggle knob. */
const KNOB = /transform:\s*\w+\s*\?\s*'translateX\(22px\)'/g;

function sidebarFiles(): string[] {
  return fs
    .readdirSync(SIDEBAR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.tsx'))
    .map((e) => path.join(SIDEBAR, e.name));
}

describe('P3-117 -- a toggle knob is anchored physically, not by inline start', () => {
  it('finds every knob in the sidebar, so this is not vacuous', () => {
    const withKnobs = sidebarFiles().filter((f) => KNOB.test(fs.readFileSync(f, 'utf8')));
    KNOB.lastIndex = 0;
    expect(withKnobs.length, 'COULD NOT CHECK: no toggle knob found at all').toBeGreaterThanOrEqual(3);
  });

  it('every knob carries `left: 0` and none carries insetInlineStart', () => {
    const missing: string[] = [];
    const logical: string[] = [];
    for (const f of sidebarFiles()) {
      const src = fs.readFileSync(f, 'utf8');
      KNOB.lastIndex = 0;
      if (!KNOB.test(src)) continue;
      KNOB.lastIndex = 0;
      // The style object holding the transform must also hold the anchor. The
      // window is generous on purpose: this is about the declaration being
      // present in the same object, not about line order.
      for (const m of src.matchAll(KNOB)) {
        const from = Math.max(0, (m.index ?? 0) - 1400);
        const to = Math.min(src.length, (m.index ?? 0) + 400);
        // COMMENTS STRIPPED FIRST, and this file learned it the hard way: the
        // comment explaining WHY the logical property is wrong made the rule
        // fire on the documentation of its own fix, in all three files at once.
        // WAVES.md names this exactly -- assert on the structure you created,
        // and scope an absence check to the CODE, which is what every gate in
        // this repository already does.
        const around = src
          .slice(from, to)
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        if (!/\bleft:\s*0\b/.test(around)) missing.push(path.basename(f));
        if (/insetInlineStart/.test(around)) logical.push(path.basename(f));
      }
    }
    expect(missing, 'these knobs have no physical anchor, so dir="rtl" puts them outside the track')
      .toEqual([]);
    expect(logical, 'insetInlineStart IS the content start -- it reproduces the bug it looks like it fixes')
      .toEqual([]);
  });
});
