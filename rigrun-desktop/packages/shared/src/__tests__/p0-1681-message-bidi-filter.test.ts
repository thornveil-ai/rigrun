// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1681 — the filter for chat message bodies, and the measurement
 * that says why it is not `sanitizeTextInput`.
 *
 * The row's finding is that `sanitize.ts` strips bidi overrides for titles,
 * previews and templates and is applied to NO part of the chat path. The
 * one-line repair is to call `sanitizeTextInput` on message text as well.
 * **That repair is wrong, and this file is the evidence.** `sanitizeTextInput`
 * strips the whole of `U+200B-U+200F`, which contains ZWJ (`U+200D`) and ZWNJ
 * (`U+200C`) — the characters that hold every multi-person emoji together and
 * that Persian and Indic orthography spell words with.
 *
 * So there are two halves here and both must hold:
 *
 *   THE HOLE IS CLOSED        every bidi embedding, override and isolate is
 *                             removed, in both the override and the isolate
 *                             spelling of the filename spoof.
 *   THE CURE COSTS NOTHING    emoji, Persian, Hindi and Arabic come back byte
 *                             for byte, and the WRONG cure is shown failing
 *                             the same cases so the choice is reviewable
 *                             rather than asserted.
 *
 * The second half is the part that would be missing if this had been written
 * as "call the existing function". A test suite that only proves the payload
 * is gone passes just as happily for a filter that also eats the product.
 */

import { describe, it, expect } from 'vitest';
import { sanitizeMessageText, sanitizeTextInput } from '../sanitize';

/** The row's own payload: U+202E RIGHT-TO-LEFT OVERRIDE plus a ZWSP. */
const ROW_PAYLOAD = 'invoice\u202Egnp.exe\u200B';

/** Text that must survive untouched, with the codepoint that makes it fragile. */
const MUST_SURVIVE: ReadonlyArray<readonly [string, string]> = [
  ['man technologist emoji (U+200D ZWJ)', '\u{1F468}\u200D\u{1F4BB}'],
  ['family emoji (two U+200D ZWJ)', '\u{1F468}\u200D\u{1F469}\u200D\u{1F466}'],
  ['rainbow flag (U+FE0F + U+200D)', '\u{1F3F3}\uFE0F\u200D\u{1F308}'],
  ['Persian mi-khaham (U+200C ZWNJ)', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645'],
  ['Hindi conjunct (U+200D ZWJ)', '\u0915\u094D\u200D\u0937'],
  ['Arabic, no formatting characters', '\u0645\u0631\u062D\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645'],
  ['a left-to-right MARK, which cannot override', 'invoice\u200Egnp.exe'],
  ['a right-to-left MARK, which cannot override', 'invoice\u200Fgnp.exe'],
  ['a code block: tab, newline, angle brackets', 'fn main() {\n\tlet v: Vec<u8> = vec![];\n}'],
  ['plain ascii', 'the quick brown fox'],
];

/** Text that must be altered, and the codepoint that must be gone from it. */
const MUST_BE_STRIPPED: ReadonlyArray<readonly [string, string, string]> = [
  ['RLO filename spoof', 'invoice\u202Egnp.exe', '\u202E'],
  ['LRO', 'a\u202Db', '\u202D'],
  ['RLE embedding', 'a\u202Bb', '\u202B'],
  ['LRE embedding', 'a\u202Ab', '\u202A'],
  ['PDF pop-directional-format', 'a\u202Cb', '\u202C'],
  ['LRI isolate', 'a\u2066b', '\u2066'],
  ['RLI isolate spoof', 'invoice\u2067gnp.exe\u2069', '\u2067'],
  ['FSI isolate', 'a\u2068b', '\u2068'],
  ['PDI isolate', 'a\u2069b', '\u2069'],
  ['zero-width space', 'IT\u200BAR', '\u200B'],
  ['byte-order mark mid-string', 'a\uFEFFb', '\uFEFF'],
  ['a NUL byte', 'a\u0000b', '\u0000'],
  ['an ESC control', 'a\u001Bb', '\u001B'],
];

describe('P0-1681 — the spoofing class is closed', () => {
  it('the exact payload from the row comes back without the override', () => {
    expect(sanitizeMessageText(ROW_PAYLOAD)).toBe('invoicegnp.exe');
  });

  it.each(MUST_BE_STRIPPED)('%s is removed', (_label, input, codepoint) => {
    const out = sanitizeMessageText(input);
    expect(out).not.toContain(codepoint);
    expect(out).not.toBe(input);
  });

  it('leaves nothing that can reverse a run of strong characters', () => {
    // The generalisation, stated as a sweep rather than as the cases above:
    // every Unicode bidi FORMATTING character, which is exactly
    // U+202A..U+202E and U+2066..U+2069, must be gone. A future edit that
    // narrows the class to "the one in the row" fails here.
    const all = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]
      .map((c) => String.fromCodePoint(c))
      .join('x');
    const out = sanitizeMessageText(all);
    expect(out).toBe('xxxxxxxx');
  });
});

describe('P0-1681 — the cure costs nothing, and the WRONG cure costs the product', () => {
  it.each(MUST_SURVIVE)('%s survives byte for byte', (_label, input) => {
    expect(sanitizeMessageText(input)).toBe(input);
  });

  it('THE CONTROL: sanitizeTextInput would have broken seven of those cases', () => {
    // This is why the chat path did not simply get a call to the function that
    // already existed. If someone later "simplifies" sanitizeMessageText into
    // a re-export of sanitizeTextInput, the case above goes red and so does
    // this one — which says what the simplification would cost.
    const broken = MUST_SURVIVE.filter(([, input]) => sanitizeTextInput(input) !== input).map(
      ([label]) => label,
    );
    expect(broken).toEqual([
      'man technologist emoji (U+200D ZWJ)',
      'family emoji (two U+200D ZWJ)',
      'rainbow flag (U+FE0F + U+200D)',
      'Persian mi-khaham (U+200C ZWNJ)',
      'Hindi conjunct (U+200D ZWJ)',
      'a left-to-right MARK, which cannot override',
      'a right-to-left MARK, which cannot override',
    ]);
    // Named concretely so the cost is not an abstraction: a two-person emoji
    // becomes two separate people.
    expect(Array.from(sanitizeTextInput('\u{1F468}\u200D\u{1F4BB}'))).toHaveLength(2);
    expect(Array.from(sanitizeMessageText('\u{1F468}\u200D\u{1F4BB}'))).toHaveLength(3);
  });

  it('and sanitizeTextInput DOES still close the spoof — it is not wrong, it is wrong HERE', () => {
    // The positive control in the other direction. The existing function is
    // correct for the boundaries it guards; nothing in this row asks for it to
    // change, and a reading of this file that concludes otherwise is wrong.
    expect(sanitizeTextInput(ROW_PAYLOAD)).toBe('invoicegnp.exe');
  });
});

describe('P0-1681 — the identity promise the streaming path relies on', () => {
  it('returns the same reference when nothing had to be removed', () => {
    // `ingestMessage` promises well-formed messages come back unchanged, and
    // the SSE handler runs this once per delta. Both depend on a clean string
    // costing one scan and no allocation.
    const clean = 'nothing to strip here';
    expect(sanitizeMessageText(clean)).toBe(clean);
    const emoji = '\u{1F468}\u200D\u{1F4BB}';
    expect(sanitizeMessageText(emoji)).toBe(emoji);
  });

  it('is idempotent and safe on an empty string', () => {
    expect(sanitizeMessageText('')).toBe('');
    const once = sanitizeMessageText(ROW_PAYLOAD);
    expect(sanitizeMessageText(once)).toBe(once);
  });

  it('the regex is not left with a stale lastIndex between calls', () => {
    // A `/g` regex used with `.test()` advances `lastIndex` and the NEXT call
    // resumes from there — which makes a global-flag filter miss a payload at
    // the start of the following string. Two calls in a row, same payload.
    expect(sanitizeMessageText(ROW_PAYLOAD)).toBe('invoicegnp.exe');
    expect(sanitizeMessageText(ROW_PAYLOAD)).toBe('invoicegnp.exe');
    expect(sanitizeMessageText('\u202Ea')).toBe('a');
    expect(sanitizeMessageText('\u202Ea')).toBe('a');
  });
});
