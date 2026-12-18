// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-57 — the composer sent HTML-escaped text to the model.
 *
 * `nodeToMarkdown` ended every non-code text node with
 *
 *     return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
 *
 * and that serialiser IS the outbound message: `rich-input-container.tsx`
 * calls `editor.getMarkdown()` and sends the result. So every `<`, `>`,
 * `Vec<T>`, `List<String>`, `<=`, shell redirect and XML snippet reached the
 * model as entities. It is invisible in the app because the bubble renders the
 * payload back through markdown to HTML, and the same escaped string is
 * persisted and fed to the title generator.
 *
 * WHY NOT A DECODE PASS AT THE END
 * --------------------------------
 * Because the escaping is not self-consistent: `&` and `"` pass through raw, so
 * `&lt;` on the wire is ambiguous between "the user typed a less-than" and "the
 * user typed the five characters `&lt;`". Any decode pass has to guess, and it
 * guesses wrong for the second user. The entity has to stop being introduced.
 *
 * WHERE THE ESCAPE ACTUALLY BELONGED
 * ----------------------------------
 * The comment on the line said "so they survive the markdown round-trip", and
 * there IS a real round-trip hazard — it is just at the other end. `setContent`
 * restores a saved draft with
 *
 *     editor.commands.setContent(`<p>${markdown.replace(/\n/g, '<br>')}</p>`)
 *
 * i.e. it interpolates the text into an HTML STRING. Escaping at the point of
 * HTML construction is correct and total; escaping at the point of
 * serialisation corrupted the wire to protect it.
 *
 * This test drives the real Tiptap editor through its real imperative handle
 * and asserts the round trip is now byte-exact in both directions.
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';

import { TiptapEditor, type TiptapEditorHandle } from '../tiptap-editor';

afterEach(() => cleanup());

/** Mount the real editor and hand back its imperative handle. */
function mountEditor(): React.RefObject<TiptapEditorHandle | null> {
  const ref = React.createRef<TiptapEditorHandle>();
  render(<TiptapEditor ref={ref} />);
  return ref;
}

/** Put `text` in the editor the way a restored draft does, then read it back. */
function roundTrip(text: string): string {
  const ref = mountEditor();
  act(() => {
    ref.current?.setContent(text);
  });
  return ref.current?.getMarkdown() ?? '<editor did not mount>';
}

describe('P3-57 — what the user typed is what the model receives', () => {
  it('the exact string from the row survives byte for byte', () => {
    // Captured on the wire in the row: this went out as
    //   `if a &lt; b && c &gt; d then "x" & y`
    const typed = 'if a < b && c > d then "x" & y';
    expect(roundTrip(typed)).toBe(typed);
  });

  it.each([
    ['a generic', 'Vec<T>'],
    ['a nested generic', 'Map<String, List<Integer>>'],
    ['a comparison', 'if (n <= 10 && n >= 2)'],
    ['a shell redirect', 'cat a.txt > b.txt 2>&1'],
    ['an XML snippet', '<config enabled="true"/>'],
    ['an arrow', 'x -> y <- z'],
  ])('%s reaches the model unescaped', (_label, typed) => {
    expect(roundTrip(typed)).toBe(typed);
  });

  it('a literal entity the USER typed is not silently decoded', () => {
    // The case a decode-at-the-end fix gets wrong. Someone writing about HTML
    // escaping must be able to say `&lt;` and have it arrive as `&lt;`.
    expect(roundTrip('write &lt; to escape a less-than')).toBe(
      'write &lt; to escape a less-than',
    );
  });

  it('an ampersand is not turned into an entity either', () => {
    expect(roundTrip('Tom & Jerry &amp; friends')).toBe('Tom & Jerry &amp; friends');
  });

  it('markup in a restored draft is TEXT, not markup — the hazard the escape existed for', () => {
    // `setContent` builds an HTML string. If the draft is interpolated raw, a
    // draft reading `<b>hi</b>` comes back as bold "hi" and the tags are gone;
    // worse, `<img onerror=...>` would be parsed rather than shown.
    const ref = mountEditor();
    act(() => {
      ref.current?.setContent('<b>hi</b>');
    });
    expect(ref.current?.getMarkdown()).toBe('<b>hi</b>');
    // proven as text rather than as a <b> element
    expect(document.querySelector('.ProseMirror b')).toBeNull();
    expect(ref.current?.getText()).toBe('<b>hi</b>');
  });

  it('newlines in a restored draft still become separate lines', () => {
    // The one thing `setContent`'s HTML interpolation is legitimately for. The
    // escaping must run BEFORE the <br> substitution or it eats it.
    const ref = mountEditor();
    act(() => {
      ref.current?.setContent('first < line\nsecond > line');
    });
    // `<br>` serialises back as a markdown hard break — two trailing spaces
    // then the newline. That is pre-existing and deliberate (see the `br` case
    // in nodeToMarkdown); what matters here is that the `<` and `>` survived
    // and the line break was not eaten by the escaping.
    expect(ref.current?.getMarkdown()).toBe('first < line  \nsecond > line');
  });

  it('code spans and blocks are unchanged — they were never escaped', () => {
    const ref = mountEditor();
    act(() => {
      ref.current?.setContent('use Vec<u8> here');
    });
    // The pre-existing carve-out for code/pre ancestors is not what this row is
    // about; this asserts the ordinary path now matches it instead of differing.
    expect(ref.current?.getMarkdown()).toBe('use Vec<u8> here');
  });

  it('the escaping regex is gone from the serialiser', () => {
    // Source-level pin. The behavioural assertions above would also pass if
    // someone added a decode pass downstream, which is the fix this row
    // explicitly rejects. This one only passes if the entity is never
    // introduced.
    const src = fs.readFileSync(path.join(__dirname, '..', 'tiptap-editor.tsx'), 'utf8');
    const start = src.indexOf('function nodeToMarkdown');
    expect(start).toBeGreaterThan(-1);
    const serialiser = src
      .slice(start, src.indexOf('export const TiptapEditor'))
      // Comment lines are stripped: the deleted expression is QUOTED in the
      // explanation above it, and a pin that cannot tell code from the comment
      // describing it would fail on a correct fix.
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(serialiser).not.toContain("replace(/</g, '&lt;')");
    expect(serialiser).not.toContain("replace(/>/g, '&gt;')");
  });
});
