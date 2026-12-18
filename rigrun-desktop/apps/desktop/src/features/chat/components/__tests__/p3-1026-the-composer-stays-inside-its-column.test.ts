// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1026 -- "Arming Research while a panel is open hides the send
// button." The audit measured `button[aria-label="Send message"]` at x = 781
// with the content panel's left edge at x = 785: 40 of the button's 44 pixels
// behind the panel, and `elementFromPoint` at its centre returning something
// else.
//
// THE STATED MECHANISM IS REFUTED AT HEAD, AND THE REFUTATION IS STRUCTURAL
// RATHER THAN A RE-MEASUREMENT. For a flex row to push a child under its
// sibling permanently, one of three things has to be true, and none of them is:
//
//   1. the chat column cannot shrink -- a flex item's default `min-width:auto`
//      is the classic cause. `<main>` carries `min-w-0`.
//   2. the panel overlays instead of taking space -- it does not; it is an
//      ordinary `shrink-0` flex sibling with an explicit `width`.
//   3. the composer has a floor -- it has `max-w-[var(--chat-measure)]` and
//      `mx-auto`, a ceiling and a centring, never a minimum.
//
// WHAT THAT DOES NOT PROVE, said plainly: it does not prove the screenshot was
// wrong. The panel animates (`transition: width 200ms ease`), so a reading
// taken while it opens sees a reflow that has not finished, and the audit's
// own numbers are consistent with that -- a settled layout would put a
// right-aligned 44 px button near x = 725, not x = 781. Settling it needs a
// browser measuring after `transitionend`, which no runner in this repository
// does. [[P3-1024]] removed the width pressure that made this row's section
// fall apart; this file pins the three structural facts so the PERMANENT form
// of the defect cannot be reintroduced without a test saying so.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(here, '..', '..', '..', '..', '..', '..', '..');
const read = (...p: string[]) => readFileSync(path.join(DESKTOP, ...p), 'utf8');

const page = read('src', 'app', 'page.tsx');
const panel = read('apps', 'desktop', 'src', 'features', 'chat', 'components', 'content-panel.tsx');
const composer = read(
  'apps', 'desktop', 'src', 'features', 'chat', 'components', 'rich-input-container.tsx',
);

describe('P3-1026 the chat column yields to the content panel instead of running under it', () => {
  it('the chat column is allowed to shrink', () => {
    // Without `min-w-0` a flex item refuses to go below its content width, and
    // the column -- composer included -- runs under the panel. This is the one
    // of the three that is a single missing class.
    const main = /<main[^>]*className="([^"]*)"/.exec(page);
    expect(main, 'page.tsx no longer renders a <main> with a className').not.toBeNull();
    expect(main![1].split(/\s+/)).toContain('min-w-0');
  });

  it('the panel takes space in the row rather than covering it', () => {
    // A panel positioned `fixed` or `absolute` would leave the chat column at
    // full width and simply paint over it, which is the shape that produces
    // exactly the audit's reading and cannot be fixed from the chat side.
    expect(panel).toContain('className="panel-slide-in relative flex h-full shrink-0 flex-col"');
  });

  it('the composer has a ceiling and no floor', () => {
    expect(composer).toContain('max-w-[var(--chat-measure)]');
    // No fixed or minimum width anywhere in the composer: either would stop
    // the column shrinking no matter what `main` allows.
    const floors = composer.match(/\bmin-w-\[[^\]]+\]|minWidth\s*:/g) ?? [];
    expect(floors, `the composer declares a width floor: ${floors.join(', ')}`).toEqual([]);
  });
});
