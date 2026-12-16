// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1951 — OWNER DECISION, TAKEN 2026-09-21: FILTER AT PASTE.
 *
 * [[P0-1681]] filters at `sendMessage`, the right boundary for the store, the
 * model and the transcript — and it meant that between pasting and pressing
 * Enter, the EDITOR rendered the spoofed text. The persisted draft held the
 * same bytes across a restart. The row named the trade and did not take it;
 * the owner did: what the composer renders must be what would be sent, and
 * losing native HTML paste is the accepted cost.
 *
 * THREE PROPERTIES, and they are separable on purpose:
 *
 *   1. the paste transformation filters;
 *   2. it does not destroy a multi-line paste doing so — the obvious
 *      implementation (`tr.insertText`) collapses every newline to a space,
 *      which would silently ruin every pasted code block. That failure is
 *      quiet, which is the class WAVES.md wave 64 is about;
 *   3. the draft that comes back after a restart is filtered too, INCLUDING a
 *      draft written before this change existed.
 *
 * WHAT IS ASSERTED BY READING SOURCE, AND WHY: a ProseMirror paste event
 * cannot be raised in jsdom without a live view, and a test that arranged one
 * would be testing Tiptap. So the transformation is a pure exported function
 * driven directly, and the single remaining claim — that `handlePaste` calls
 * it and prevents the native path — is a source read, which is honest about
 * being one. `p3-1952`'s test makes the same split for the same reason.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { filteredPasteContent } from '../tiptap-editor';
import { readDraft, writeDraft, clearDraft } from '../../composer-draft';

const EDITOR = path.resolve(__dirname, '..', 'tiptap-editor.tsx');

/** The Trojan-Source shape the filter exists for, plus an isolate and a NUL. */
const HOSTILE =
  'transfer 10 USD\u202Eresu ot\u202C to attacker\0 and \u2066spoofed\u2069';

const BIDI = /[\u202A-\u202E\u2066-\u2069]/;

function textOf(content: ReturnType<typeof filteredPasteContent>): string {
  return content.map((p) => p.content?.[0]?.text ?? '').join('\n');
}

// ---------------------------------------------------------------------------
// 1. the paste is filtered
// ---------------------------------------------------------------------------

describe('P3-1951 — what the composer renders is what would be sent', () => {
  it('removes the direction overrides and the NUL from a paste', () => {
    const out = textOf(filteredPasteContent(HOSTILE));
    expect(out, 'a direction override survived into the editor').not.toMatch(BIDI);
    expect(out.includes('\0')).toBe(false);
    expect(out, 'the visible text must survive intact').toContain('transfer 10 USD');
  });

  it('leaves a legitimate ZWJ emoji and Persian ZWNJ alone', () => {
    // The measurement that made P0-1681 a SECOND function rather than a second
    // call site. A filter wide enough to catch the overrides above and also
    // ZWJ/ZWNJ breaks every multi-person emoji and an entire shipped locale —
    // so the paste path must be the narrow filter, not `sanitizeTextInput`.
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F466}';
    const persian = 'می\u200Cخواهم';
    const out = textOf(filteredPasteContent(`${family} ${persian}`));
    expect(out).toContain(family);
    expect(out).toContain(persian);
  });
});

// ---------------------------------------------------------------------------
// 2. the fix does not destroy a multi-line paste
// ---------------------------------------------------------------------------

describe('P3-1951 — a pasted code block survives the filter', () => {
  it('produces one paragraph per line', () => {
    const code = 'def f(xs):\n    return len(xs)\n\nprint(f([1]))';
    const content = filteredPasteContent(code);
    expect(
      content.length,
      'the paste was flattened. A newline inside one ProseMirror text node renders as a ' +
        'space, so the obvious insertText implementation silently ruins every pasted code ' +
        'block while passing every assertion about filtering.',
    ).toBe(4);
    expect(textOf(content)).toBe(code);
  });

  it('keeps an empty line as an empty paragraph rather than dropping it', () => {
    const content = filteredPasteContent('a\n\nb');
    expect(content.map((p) => p.content?.[0]?.text ?? '')).toEqual(['a', '', 'b']);
  });

  it('normalises CRLF and lone CR the same way', () => {
    expect(textOf(filteredPasteContent('a\r\nb\rc'))).toBe('a\nb\nc');
  });
});

// ---------------------------------------------------------------------------
// 3. the editor actually uses it, and the native path is prevented
// ---------------------------------------------------------------------------

describe('P3-1951 — handlePaste takes the filtered path', () => {
  it('calls the filter and prevents the native paste', () => {
    const src = readFileSync(EDITOR, 'utf8');
    expect(
      /insertContent\(filteredPasteContent\(pastedText\)\)/.test(src),
      'handlePaste does not insert the filtered content, so the editor is rendering ' +
        'whatever Tiptap parsed from the clipboard',
    ).toBe(true);
    // Without the preventDefault the native handler also runs and the text is
    // inserted twice — once filtered, once not.
    const branch = src.slice(src.indexOf('if (pastedText && editor)'));
    expect(branch.slice(0, 400)).toContain('event.preventDefault()');
  });

  it('does not gate the text filter on the optional file callback', () => {
    // The trap this nearly shipped with: the handler opened
    // `if (!event.clipboardData || !onFilePaste) return false;`, so a composer
    // mounted without `onFilePaste` — an optional prop — took the native path
    // and rendered the spoofed text. The fix would have been live on one
    // mounting of this component and absent on another.
    // COMMENTS STRIPPED FIRST, and this test failed once for exactly the
    // reason WAVES.md records as a standing trap: the fix's own comment quotes
    // the old guard verbatim to say what it used to be, so a raw
    // `not.toContain` finds the DOCUMENTATION of the fix and reports the fix
    // as absent. Assert on the code.
    const code = readFileSync(EDITOR, 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    expect(code).not.toContain('|| !onFilePaste) return false;');
    expect(code).toContain('if (!event.clipboardData) return false;');
  });
});

// ---------------------------------------------------------------------------
// 4. the persisted draft
// ---------------------------------------------------------------------------

describe('P3-1951 — a restored draft is filtered too', () => {
  beforeEach(() => {
    clearDraft('conv_p3_1951');
  });

  it('filters a draft written before this change existed', () => {
    // Written straight into storage, which is exactly the state a user upgrading
    // into this build is in: their draft predates the paste filter entirely.
    localStorage.setItem('rigrun:draft:conv_p3_1951', HOSTILE);

    const back = readDraft('conv_p3_1951');
    expect(
      back,
      'the restored draft still carries a direction override, so a restart puts the spoofed ' +
        'text back on screen — the half the paste filter cannot reach.',
    ).not.toMatch(BIDI);
    expect(back).toContain('transfer 10 USD');
  });

  it('round-trips ordinary text unchanged', () => {
    // The inverse arm: a filter applied on read must not quietly rewrite the
    // thing it is protecting.
    const ordinary = 'Ship the installer\n\nthen write the notes.';
    writeDraft('conv_p3_1951', ordinary);
    expect(readDraft('conv_p3_1951')).toBe(ordinary);
  });
});
