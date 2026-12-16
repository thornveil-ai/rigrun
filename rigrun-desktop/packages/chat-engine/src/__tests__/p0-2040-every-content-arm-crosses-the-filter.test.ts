// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2040 / P0-2041 -- every string a content arm carries crosses the
 * same filter, and the legitimate ones survive it.
 *
 * [[P0-1681]] closed the `text` arm. `MessageContent` has five more, and
 * `sanitizeTextContent` returned all five by reference, untouched.
 *
 * THIS FILE IS DELIBERATELY PURE ASCII.
 *
 * Wave 63 shipped a bidi filter whose source had five of nine class members
 * invisible, two NUL bytes, and a literal U+202E inside the test for U+202E --
 * all runtime-identical, so no test could see any of it. Every codepoint under
 * test here is built with `String.fromCodePoint`, and
 * `packages/shared/src/__tests__/p0-2044-no-invisible-characters-in-the-filter-
 * sources.test.ts` reads this file back off disk and fails on any literal
 * invisible or direction-changing character in it.
 */

import { describe, expect, it } from 'vitest';
import { ingestMessage } from '../types';
import type { Message, MessageContent } from '../types';

// -- codepoints, spelled as numbers so the source stays ASCII ----------------

const cp = (...points: number[]): string => String.fromCodePoint(...points);

/** RIGHT-TO-LEFT OVERRIDE. The character the parent row is about. */
const RLO = cp(0x202e);
/** RIGHT-TO-LEFT ISOLATE / POP DIRECTIONAL ISOLATE -- the same attack, newer. */
const RLI = cp(0x2067);
const PDI = cp(0x2069);
/** ZERO WIDTH SPACE. Invisible, no legitimate use in a message body. */
const ZWSP = cp(0x200b);
/** ZERO WIDTH JOINER / NON-JOINER. LOAD-BEARING. Must survive. */
const ZWJ = cp(0x200d);
const ZWNJ = cp(0x200c);

/** `invoice<RLO>gnp.exe` -- renders as `invoiceexe.png`. */
const SPOOFED_FILENAME = 'invoice' + RLO + 'gnp.exe';
const CLEAN_FILENAME = 'invoicegnp.exe';

/** The same spoof through an isolate rather than an override. */
const SPOOFED_VIA_ISOLATE = 'report' + RLI + 'fdp.exe' + PDI;
const CLEAN_VIA_ISOLATE = 'reportfdp.exe';

/** U+1F468 ZWJ U+1F4BB -- man technologist. One grapheme, three codepoints. */
const MAN_TECHNOLOGIST = cp(0x1f468) + ZWJ + cp(0x1f4bb);
/** U+1F468 ZWJ U+1F469 ZWJ U+1F466 -- family. One grapheme, five codepoints. */
const FAMILY = cp(0x1f468) + ZWJ + cp(0x1f469) + ZWJ + cp(0x1f466);
/**
 * Persian `mi-khaham` ("I want"), spelled with the ZWNJ that separates the
 * `mi-` prefix from the verb. Without it the two join into a different word.
 */
const PERSIAN_MIKHAHAM =
  cp(0x0645, 0x06cc) + ZWNJ + cp(0x062e, 0x0648, 0x0627, 0x0647, 0x0645);
/** Hindi `k` + virama + ZWJ + `ss` -- a half-form the ZWJ selects. */
const HINDI_CONJUNCT = cp(0x0915, 0x094d) + ZWJ + cp(0x0937);
/** A LEFT-TO-RIGHT MARK: a mark, not an override. Cannot reverse a run. */
const LRM = cp(0x200e);

// -- message envelope --------------------------------------------------------

let n = 0;
function messageWith(content: MessageContent): Message {
  n += 1;
  return {
    id: 'm' + n,
    conversation_id: 'c1',
    parent_id: null,
    active_child_id: null,
    role: 'assistant',
    content,
    model: null,
    tier: null,
    tokens_input: null,
    tokens_output: null,
    cost: null,
    created_at: '2026-09-20T00:00:00Z',
    edited_at: null,
    status: 'delivered',
    metadata: null,
  };
}

/** Read one field back off the ingested message without narrowing gymnastics. */
function field(m: Message, key: string): unknown {
  return (m.content as unknown as Record<string, unknown>)[key];
}

describe('P0-2040 -- the arms [[P0-1681]] did not close', () => {
  it('file.filename: the archetypal target of the attack the parent row is about', () => {
    const out = ingestMessage(
      messageWith({
        type: 'file',
        file_id: 'f1',
        filename: SPOOFED_FILENAME,
        mime_type: 'application/octet-stream',
        size_bytes: 12,
      }),
    );
    expect(field(out, 'filename')).toBe(CLEAN_FILENAME);
  });

  it('file.filename: closed against the isolate spelling too, not only the override', () => {
    const out = ingestMessage(
      messageWith({
        type: 'file',
        file_id: 'f2',
        filename: SPOOFED_VIA_ISOLATE,
        mime_type: 'application/octet-stream',
        size_bytes: 12,
      }),
    );
    expect(field(out, 'filename')).toBe(CLEAN_VIA_ISOLATE);
  });

  it('tool_result.output: model-adjacent text the user never authored', () => {
    const out = ingestMessage(
      messageWith({
        type: 'tool_result',
        tool_use_id: 't1',
        output: 'wrote ' + SPOOFED_FILENAME + ZWSP + ' to disk',
        is_error: false,
      }),
    );
    expect(field(out, 'output')).toBe('wrote ' + CLEAN_FILENAME + ' to disk');
  });

  it('error.message: the one arm besides text that message-bubble.tsx renders today', () => {
    const out = ingestMessage(
      messageWith({
        type: 'error',
        error_type: 'upload_failed',
        message: 'could not read ' + SPOOFED_FILENAME,
        retryable: false,
      }),
    );
    expect(field(out, 'message')).toBe('could not read ' + CLEAN_FILENAME);
  });

  it('error.offers: the array the renderer narrows and paints as buttons', () => {
    const out = ingestMessage(
      messageWith({
        type: 'error',
        error_type: 'upload_failed',
        message: 'no',
        retryable: false,
        offers: ['open' + RLO + 'settings'],
      }),
    );
    expect(field(out, 'offers')).toEqual(['opensettings']);
  });

  it('image.alt_text', () => {
    const out = ingestMessage(
      messageWith({ type: 'image', url: 'https://x/y.png', alt_text: SPOOFED_FILENAME }),
    );
    expect(field(out, 'alt_text')).toBe(CLEAN_FILENAME);
  });

  it('tool_use.input, as a bare string', () => {
    const out = ingestMessage(
      messageWith({ type: 'tool_use', tool_id: 'u1', tool_name: 'bash', input: SPOOFED_FILENAME }),
    );
    expect(field(out, 'input')).toBe(CLEAN_FILENAME);
  });

  it('tool_use.input, nested -- the walk reaches strings the union puts inside objects', () => {
    const out = ingestMessage(
      messageWith({
        type: 'tool_use',
        tool_id: 'u2',
        tool_name: 'write_file',
        input: { path: SPOOFED_FILENAME, opts: { label: SPOOFED_VIA_ISOLATE }, retries: 3, force: true },
      }),
    );
    expect(field(out, 'input')).toEqual({
      path: CLEAN_FILENAME,
      opts: { label: CLEAN_VIA_ISOLATE },
      retries: 3,
      force: true,
    });
  });

  it('tool_use.input, inside an array', () => {
    const out = ingestMessage(
      messageWith({
        type: 'tool_use',
        tool_id: 'u3',
        tool_name: 'grep',
        input: { args: [SPOOFED_FILENAME, 7, null, false] },
      }),
    );
    expect(field(out, 'input')).toEqual({ args: [CLEAN_FILENAME, 7, null, false] });
  });

  it('tool_name and the id fields cross the filter too -- the walk has no allow-list', () => {
    const out = ingestMessage(
      messageWith({ type: 'tool_use', tool_id: 'u' + RLO + '4', tool_name: 'ba' + ZWSP + 'sh', input: 'x' }),
    );
    expect(field(out, 'tool_id')).toBe('u4');
    expect(field(out, 'tool_name')).toBe('bash');
  });

  it('the text arm [[P0-1681]] closed is still closed', () => {
    const out = ingestMessage(messageWith({ type: 'text', text: SPOOFED_FILENAME }));
    expect(field(out, 'text')).toBe(CLEAN_FILENAME);
  });

  it('non-string values are not coerced: numbers, booleans and null survive as themselves', () => {
    const out = ingestMessage(
      messageWith({
        type: 'file',
        file_id: 'f3',
        filename: 'ok.txt',
        mime_type: 'text/plain',
        size_bytes: 0,
      }),
    );
    expect(field(out, 'size_bytes')).toBe(0);
    expect(typeof field(out, 'size_bytes')).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// THE CALIBRATION ARM.
//
// A filter that passes every attack case by destroying everything is the
// vacuous shape inverted, and [[P0-1752]] measured exactly that: the OLDER
// function, `sanitizeTextInput`, strips the whole of U+200B-U+200F, which
// contains ZWJ and ZWNJ. Aliasing the new function to the old one turns the
// block above green and the block below red. Both blocks, or neither.
// ---------------------------------------------------------------------------

describe('P0-2041 -- the legitimate input survives, on every arm', () => {
  const LEGITIMATE: ReadonlyArray<readonly [string, string]> = [
    ['man technologist (ZWJ)', MAN_TECHNOLOGIST],
    ['family of three (two ZWJ)', FAMILY],
    ['Persian mi-khaham (ZWNJ)', PERSIAN_MIKHAHAM],
    ['Hindi conjunct (ZWJ)', HINDI_CONJUNCT],
    ['left-to-right MARK, which cannot override', 'a' + LRM + 'b'],
  ];

  it('the ZWJ emoji really are one grapheme each, so the fixture is not vacuous', () => {
    // If these ever stop being multi-codepoint sequences the cases above would
    // pass for a reason unrelated to the filter.
    expect(Array.from(MAN_TECHNOLOGIST)).toHaveLength(3);
    expect(Array.from(FAMILY)).toHaveLength(5);
    expect(PERSIAN_MIKHAHAM).toContain(ZWNJ);
    expect(HINDI_CONJUNCT).toContain(ZWJ);
  });

  for (const [name, value] of LEGITIMATE) {
    it('file.filename keeps ' + name, () => {
      const out = ingestMessage(
        messageWith({
          type: 'file',
          file_id: 'g1',
          filename: value,
          mime_type: 'text/plain',
          size_bytes: 1,
        }),
      );
      expect(field(out, 'filename')).toBe(value);
    });

    it('tool_result.output keeps ' + name, () => {
      const out = ingestMessage(
        messageWith({ type: 'tool_result', tool_use_id: 'g2', output: value, is_error: false }),
      );
      expect(field(out, 'output')).toBe(value);
    });

    it('error.message keeps ' + name, () => {
      const out = ingestMessage(
        messageWith({ type: 'error', error_type: 'x', message: value, retryable: true }),
      );
      expect(field(out, 'message')).toBe(value);
    });

    it('tool_use.input keeps ' + name + ' at depth', () => {
      const out = ingestMessage(
        messageWith({ type: 'tool_use', tool_id: 'g3', tool_name: 'say', input: { a: { b: value } } }),
      );
      expect(field(out, 'input')).toEqual({ a: { b: value } });
    });
  }
});

// ---------------------------------------------------------------------------
// The identity promise. `ingestMessage` documents that a well-formed message is
// returned BY REFERENCE, and the streaming path relies on it.
// ---------------------------------------------------------------------------

describe('P0-2040 -- nothing to remove means nothing is allocated', () => {
  it('a clean message is the same object', () => {
    const m = messageWith({
      type: 'file',
      file_id: 'h1',
      filename: 'quarterly' + MAN_TECHNOLOGIST + '.pdf',
      mime_type: 'application/pdf',
      size_bytes: 9,
    });
    expect(ingestMessage(m)).toBe(m);
  });

  it('a clean tool_use with a nested object is the same object, to the leaf', () => {
    const input = { path: 'a/b.txt', opts: { label: PERSIAN_MIKHAHAM }, n: 1 };
    const m = messageWith({ type: 'tool_use', tool_id: 'h2', tool_name: 'write', input });
    const out = ingestMessage(m);
    expect(out).toBe(m);
    expect(field(out, 'input')).toBe(input);
  });

  it('a DIRTY message is a new object and the original is not mutated', () => {
    const content: MessageContent = {
      type: 'file',
      file_id: 'h3',
      filename: SPOOFED_FILENAME,
      mime_type: 'text/plain',
      size_bytes: 1,
    };
    const m = messageWith(content);
    const out = ingestMessage(m);
    expect(out).not.toBe(m);
    expect(content.filename).toBe(SPOOFED_FILENAME);
    expect(field(out, 'filename')).toBe(CLEAN_FILENAME);
  });

  it('only the dirty branch of a nested input is reallocated', () => {
    const clean = { keep: 'me' };
    const input: Record<string, unknown> = { dirty: SPOOFED_FILENAME, clean };
    const m = messageWith({
      type: 'tool_use',
      tool_id: 'h4',
      tool_name: 'write',
      input: input as never,
    });
    const out = ingestMessage(m);
    expect(out).not.toBe(m);
    expect((field(out, 'input') as Record<string, unknown>).clean).toBe(clean);
  });
});

// ---------------------------------------------------------------------------
// [[P3-1954]] / [[P3-2040]]: this is a DESKTOP RENDERER control and the stored bytes are
// unchanged. Asserted rather than asserted-in-prose, so the next reader cannot
// mistake "the desktop is clean" for "the data is clean".
// ---------------------------------------------------------------------------

describe('P3-2040 -- the scope of the control, asserted', () => {
  it('ingestMessage does not rewrite the object it was handed', () => {
    const content = {
      type: 'tool_result' as const,
      tool_use_id: 'i1',
      output: SPOOFED_FILENAME,
      is_error: false,
    };
    const m = messageWith(content);
    ingestMessage(m);
    expect(content.output).toBe(SPOOFED_FILENAME);
    expect(m.content).toBe(content);
  });

  it('does NOT reach Message.metadata, which is the stated limit', () => {
    // [[P3-2040]]. `metadata.research.reportMarkdown` is rendered by
    // research-card.tsx and inlined into the next prompt by
    // llmContentForMessage, and it is NOT filtered -- a door measured and
    // deliberately left, because `metadata` is an open Record carrying
    // structured data a blanket walk would flatten.
    //
    // Asserted in the direction that costs something: this test FAILS if
    // someone starts filtering metadata without updating the scope note in
    // types.ts, and it fails if someone reads the note and assumes it is
    // already filtered. Either way the record and the code move together.
    const m = messageWith({ type: 'text', text: 'ordinary' });
    const withMeta = {
      ...m,
      metadata: { research: { reportMarkdown: SPOOFED_FILENAME } },
    } as Message;

    const out = ingestMessage(withMeta);
    expect(
      (out.metadata as { research: { reportMarkdown: string } }).research.reportMarkdown,
      'metadata is now being filtered -- update the WHAT THIS CONTROL DOES NOT REACH ' +
        'note in packages/chat-engine/src/types.ts in the same change',
    ).toBe(SPOOFED_FILENAME);
  });
});
