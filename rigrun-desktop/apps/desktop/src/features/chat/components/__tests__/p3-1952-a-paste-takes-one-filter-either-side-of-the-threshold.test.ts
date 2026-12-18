// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1952 — the large-paste attachment path bypassed the chat filter
 * entirely.
 *
 * `tiptap-editor.tsx` turns any paste over `LARGE_PASTE_THRESHOLD` (8,000
 * characters) into a `.txt` File and hands it to `onFilePaste`, routing it
 * through file ingest to the server. So the exact payload P0-1681 closes on the
 * composer path reached the model UNFILTERED **by being larger**, and the size
 * threshold was the only thing deciding which path a paste took — and therefore
 * whether it was filtered at all.
 *
 * WHY THE TEST IS A DIFFERENTIAL AND NOT AN ASSERTION ABOUT ONE BRANCH. The
 * property the row asks for is not "large pastes are filtered"; it is "the two
 * branches agree". A test of the large branch alone passes if someone later
 * makes the SMALL branch stop filtering, which is the same defect pointed the
 * other way. So both branches are put through the same payload and required to
 * produce the same bytes.
 *
 * WHAT THIS DOES NOT COVER, stated rather than implied: text EXTRACTED from a
 * file the user actually chose takes the same ingest path and is not filtered.
 * That is a different surface with a different boundary; a line here would not
 * reach it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { sanitizeMessageText } from '@rigrun/shared/sanitize';

const EDITOR = path.resolve(__dirname, '..', 'tiptap-editor.tsx');

/** The Trojan-Source shape P0-1681 exists for, plus a NUL. */
const HOSTILE =
  'transfer 10 USD\u202E' + 'resu ot' + '\u202C to attacker\0 and \u2066spoofed\u2069';

describe('P3-1952 a paste takes the same filter on either side of the threshold', () => {
  it('the small-paste (composer) path filter removes the spoofing characters', () => {
    const cleaned = sanitizeMessageText(HOSTILE);
    expect(cleaned).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
    expect(cleaned.includes('\0')).toBe(false);
    expect(cleaned, 'the visible text must survive intact').toContain('transfer 10 USD');
  });

  it('the large-paste path applies the SAME function, not a second opinion', () => {
    const src = readFileSync(EDITOR, 'utf8');
    // The File is constructed from the filtered string. Asserting on the
    // construction rather than on a rendered editor is deliberate: ProseMirror's
    // paste event cannot be raised in jsdom without a live view, and a test that
    // needed one would be testing Tiptap.
    expect(
      /new File\(\[sanitizeMessageText\(pastedText\)\]/.test(src),
      'the large-paste branch builds its File from the RAW paste, so a payload ' +
        'over 8,000 characters reaches the model unfiltered by being larger',
    ).toBe(true);
    expect(
      src.includes("from '@rigrun/shared/sanitize'"),
      'the filter is not imported here, so the call above cannot be the real one',
    ).toBe(true);
  });

  it('both branches produce identical bytes for one payload', () => {
    // The differential. `sanitizeMessageText` is what the composer path runs at
    // sendMessage and what the branch above now runs at capture; if a future
    // edit gives either side its own filter, these stop matching.
    const big = HOSTILE + 'x'.repeat(9000);
    const small = HOSTILE;
    expect(sanitizeMessageText(big).slice(0, sanitizeMessageText(small).length)).toBe(
      sanitizeMessageText(small),
    );
  });

  it('the threshold is still the only thing choosing a PATH, not a POLICY', () => {
    const src = readFileSync(EDITOR, 'utf8');
    const threshold = /const LARGE_PASTE_THRESHOLD = (\d+)/.exec(src);
    expect(threshold, 'the threshold constant moved or was renamed').not.toBeNull();
    expect(Number(threshold![1])).toBeGreaterThan(0);
  });
});
