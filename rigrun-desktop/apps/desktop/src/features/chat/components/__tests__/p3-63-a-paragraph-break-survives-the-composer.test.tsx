// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-63, clause (3), second half: "the paragraph serialiser emits a
 * single newline so Shift+Enter breaks flatten in markdown."
 *
 * `nodeToMarkdown`'s `p` arm returned `${children}\n`. Markdown joins two lines
 * separated by ONE newline into a single paragraph, so every paragraph break in
 * the composer reached the model — and the transcript — flattened into the line
 * above it. `rich-input-container` sends `editor.getMarkdown()`, so this
 * function IS the outbound message; there is no later stage that could repair
 * it.
 *
 * WHY IT STOPPED BEING COSMETIC. [[P3-1951]] made every paste insert one
 * paragraph per line (a newline inside one ProseMirror text node collapses to a
 * space, so paragraphs were the only faithful shape). With the old serialiser a
 * pasted code block would therefore have gone out as one run-on line: the fix
 * for one row would have manufactured an instance of the other. That is the
 * pairing WAVES.md wave 32 records — two items changing opposite ends of one
 * path belong in the same wave.
 *
 * WHY THIS DRIVES THE FUNCTION AND NOT THE EDITOR. The cases that matter are
 * multi-PARAGRAPH documents, and the editor's own `setContent` cannot build
 * one: it escapes its input and turns newlines into `<br>`. A test that mounted
 * the editor could not reach the `p` arm at all. `p3-57`'s tests still drive
 * the real editor for everything the editor can produce.
 *
 * THE INVERSE ARMS MATTER HERE. Emitting two newlines everywhere is the kind of
 * fix that looks right and quietly changes a shipped surface, so the hard-break
 * case ([[P3-57]]'s), the single-paragraph case and the list case are all
 * pinned unchanged.
 */

import { describe, it, expect } from 'vitest';

import { htmlToMarkdown, filteredPasteContent } from '../tiptap-editor';

/**
 * The document a paste produces, as HTML, built from the SAME function the
 * paste handler uses. Going through `filteredPasteContent` rather than
 * hand-writing `<p>` tags is what makes this a test of the pair rather than of
 * two independent guesses about what a paste looks like.
 */
function pastedHtml(text: string): string {
  return filteredPasteContent(text)
    .map((p) => '<p>' + (p.content?.[0]?.text ?? '') + '</p>')
    .join('');
}

describe('P3-63 (3) - a paragraph break survives the composer', () => {
  it('separates two paragraphs by a blank line', () => {
    expect(
      htmlToMarkdown('<p>first</p><p>second</p>'),
      'the two paragraphs are separated by a single newline, which markdown renders as ONE ' +
        'paragraph. Everything the user separated arrives joined.',
    ).toBe('first\n\nsecond');
  });

  it('keeps a pasted multi-line block as multiple lines', () => {
    // The end-to-end shape: the text a user pastes, through the real paste
    // transformation, through the real serialiser.
    const code = 'def f(xs):\n    return len(xs)\nprint(f([1]))';
    expect(htmlToMarkdown(pastedHtml(code)).split('\n\n')).toEqual([
      'def f(xs):',
      '    return len(xs)',
      'print(f([1]))',
    ]);
  });

  it('leaves a single paragraph exactly as it was', () => {
    // htmlToMarkdown trims, so the common case must not acquire trailing
    // whitespace. A message ending in blank lines is a visible change to every
    // send.
    expect(htmlToMarkdown('<p>just one line</p>')).toBe('just one line');
  });

  it('does not disturb a hard break', () => {
    // P3-57's case, pinned unchanged: Shift+Enter is a <br>, which serialises
    // as two trailing spaces then a newline - a markdown hard break, NOT a
    // paragraph. Widening the `p` arm must not reach it.
    expect(htmlToMarkdown('<p>first line<br>second line</p>')).toBe('first line  \nsecond line');
  });

  it('does not disturb a list', () => {
    // The other neighbour of the `p` arm. `li` emits its own single newline,
    // and a blank line between list items would break one list into three.
    expect(htmlToMarkdown('<ul><li>a</li><li>b</li></ul>')).toBe('- a\n- b');
  });
});
