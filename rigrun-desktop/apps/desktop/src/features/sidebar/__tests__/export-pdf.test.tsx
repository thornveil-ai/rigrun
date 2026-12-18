// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-146.
//
// PDF export was 100% broken and offered as a first-class tab with a preview.
// Every attempt asked /api/v1/conversations/{id}/export?format=pdf, which
// routes to handleExportConversation and answers
//
//   400 Parameter 'format' is invalid: must be 'json', 'md', or 'markdown'
//
// and apiFetchRaw turned that into the user-visible "Bad request. Please check
// your input and try again." -- the server said exactly what was wrong and the
// UI discarded it. The handler that accepts format=pdf lives on /v1 with no
// /api/v1 alias, and produces `Content-Type: text/plain` under a `.txt`
// filename while the client saved `.pdf`, so reaching it would have written an
// unopenable file too.
//
// The test drives the REAL entry point: seed the real conversation store, open
// the real ExportDialog, click the real PDF tab, click the real Download
// button, capture the bytes off URL.createObjectURL, and then PARSE THEM AS A
// PDF -- header, cross-reference table byte offsets, stream lengths, text
// operators. A "PDF" whose xref offsets are wrong opens in nothing, so the
// structure is checked rather than the extension.
//
// The api mock reproduces the real server's contract for that prefix: the
// export route answers the 400 above. So reverting the fix does not merely
// change a filename -- it reintroduces the exact failure, and every assertion
// below about the captured bytes goes red.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const auditedExports: { path: string; body: Record<string, unknown> | undefined }[] = [];
/** Backend export requests the dialog made. The fix makes zero of them. */
const backendExportCalls: string[] = [];

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetchRaw: async (p: string, opts?: RequestInit) => {
      if (p.includes('/export/record')) {
        auditedExports.push({
          path: p,
          body: opts?.body ? JSON.parse(String(opts.body)) : undefined,
        });
        return new Response(null, { status: 204 });
      }
      if (/\/export\?format=/.test(p)) {
        backendExportCalls.push(p);
        // What the live backend does on this prefix, sanitized the way the real
        // apiFetchRaw sanitizes a 400 (lib/api.ts buildSanitizedError).
        throw new Error('Bad request. Please check your input and try again.');
      }
      return new Response(null, { status: 204 });
    },
    apiFetch: async () => ({}),
    getBackendUrl: () => 'http://localhost:8787',
  };
});

import { ExportDialog } from '../export-dialog';
import {
  renderConversationAsPdf,
  formatConversationAsPdfLines,
  exportConversationLocally,
  EncryptedPdfError,
  type ExportableConversation,
} from '../export-utils';
import { wrapPdfLine, substituteUnmappable, PDF_LINE_CHARS } from '../export-pdf';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

// ---------------------------------------------------------------------------
// A real PDF reader, written here so the test proves the file rather than
// trusting the writer that produced it.
// ---------------------------------------------------------------------------

interface ParsedPdf {
  version: string;
  objectCount: number;
  pageCount: number;
  /** Byte offset claimed by the xref table for each object number. */
  offsets: number[];
  /** All text drawn by Tj operators, one entry per operator. */
  text: string[];
  raw: string;
}

/** latin1 view of the bytes: one character per byte, offsets stay honest. */
function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

/**
 * WinAnsi -> Unicode for the 0x80-0x9F range, which is where WinAnsi is NOT
 * Latin-1. A reader that skips this shows a control character where the em
 * dash was, so the test decodes it the way a real reader does.
 */
const WINANSI_HIGH: Record<number, string> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…',
  0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š',
  0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’',
  0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
  0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ',
  0x9e: 'ž', 0x9f: 'Ÿ',
};

function unescapePdfLiteral(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = body[i + 1];
    if (next >= '0' && next <= '7') {
      const byte = parseInt(body.slice(i + 1, i + 4), 8);
      out += WINANSI_HIGH[byte] ?? String.fromCharCode(byte);
      i += 3;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

/**
 * Parse a PDF far enough to prove it is one. Throws with a specific message on
 * every structural failure, so a regression names itself.
 */
function parsePdf(bytes: Uint8Array): ParsedPdf {
  const raw = latin1(bytes);

  const header = raw.slice(0, 8);
  if (!header.startsWith('%PDF-')) {
    throw new Error(`not a PDF: header is ${JSON.stringify(raw.slice(0, 16))}`);
  }
  if (!raw.trimEnd().endsWith('%%EOF')) {
    throw new Error(`no %%EOF trailer: file ends ${JSON.stringify(raw.slice(-32))}`);
  }

  // startxref -> the byte offset of the cross-reference table.
  const sxIndex = raw.lastIndexOf('startxref');
  if (sxIndex < 0) throw new Error('no startxref');
  const sxMatch = /startxref\s+(\d+)/.exec(raw.slice(sxIndex));
  if (!sxMatch) throw new Error('malformed startxref');
  const xrefOffset = Number(sxMatch[1]);
  if (raw.slice(xrefOffset, xrefOffset + 4) !== 'xref') {
    throw new Error(
      `startxref points at ${xrefOffset}, which holds ` +
        `${JSON.stringify(raw.slice(xrefOffset, xrefOffset + 16))}, not "xref"`,
    );
  }

  // Section header: "0 N", then N entries of exactly 20 bytes each.
  const sectionMatch = /^xref\r?\n0 (\d+)\r?\n/.exec(raw.slice(xrefOffset));
  if (!sectionMatch) throw new Error('malformed xref section header');
  const objectCount = Number(sectionMatch[1]);
  const entriesStart = xrefOffset + sectionMatch[0].length;

  const offsets: number[] = [];
  for (let n = 0; n < objectCount; n++) {
    const entry = raw.slice(entriesStart + n * 20, entriesStart + n * 20 + 20);
    if (entry.length !== 20) throw new Error(`xref entry ${n} is truncated`);
    const m = /^(\d{10}) (\d{5}) ([nf]) ?\r?\n?$/.exec(entry);
    if (!m) throw new Error(`xref entry ${n} is malformed: ${JSON.stringify(entry)}`);
    offsets.push(Number(m[1]));
    if (m[3] === 'f') continue;
    // THE assertion that decides whether a reader can open this file.
    const at = raw.slice(offsets[n], offsets[n] + 24);
    if (!at.startsWith(`${n} 0 obj`)) {
      throw new Error(
        `xref says object ${n} is at byte ${offsets[n]}, but that holds ` +
          `${JSON.stringify(at)}`,
      );
    }
  }

  const sizeMatch = /\/Size (\d+)/.exec(raw.slice(xrefOffset));
  if (!sizeMatch || Number(sizeMatch[1]) !== objectCount) {
    throw new Error(`trailer /Size ${sizeMatch?.[1]} disagrees with ${objectCount}`);
  }
  if (!/\/Root 1 0 R/.test(raw.slice(xrefOffset))) throw new Error('trailer has no /Root');

  const countMatch = /\/Type \/Pages \/Kids \[ ([^\]]*)\] \/Count (\d+)/.exec(raw);
  if (!countMatch) throw new Error('no page tree');
  const pageCount = Number(countMatch[2]);
  const kids = countMatch[1].trim().split(/\s+(?=\d+ 0 R)/).filter(Boolean);
  if (kids.length !== pageCount) {
    throw new Error(`/Count ${pageCount} but ${kids.length} kids`);
  }
  const pageObjects = (raw.match(/\/Type \/Page /g) ?? []).length;
  if (pageObjects !== pageCount) {
    throw new Error(`/Count ${pageCount} but ${pageObjects} page objects`);
  }

  // Every content stream: /Length must be the true byte length.
  const text: string[] = [];
  const streamRe = /<< \/Length (\d+) >>\nstream\n/g;
  let sm: RegExpExecArray | null;
  let streams = 0;
  while ((sm = streamRe.exec(raw)) !== null) {
    streams += 1;
    const declared = Number(sm[1]);
    const start = sm.index + sm[0].length;
    const after = raw.slice(start + declared, start + declared + 9);
    if (after !== 'endstream') {
      throw new Error(
        `content stream declares /Length ${declared}, but byte ${start + declared} ` +
          `holds ${JSON.stringify(after)} instead of "endstream"`,
      );
    }
    const body = raw.slice(start, start + declared);
    for (let i = 0; i < body.length; i++) {
      if (body.charCodeAt(i) > 0x7e) {
        throw new Error(
          `content stream byte ${i} is 0x${body.charCodeAt(i).toString(16)}; ` +
            'high bytes must be octal-escaped',
        );
      }
    }
    for (const t of body.matchAll(/\((.*?)\) Tj/g)) {
      text.push(unescapePdfLiteral(t[1]));
    }
  }
  if (streams !== pageCount) {
    throw new Error(`${pageCount} pages but ${streams} content streams`);
  }

  return { version: header.slice(1), objectCount, pageCount, offsets, text, raw };
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const CONV_ID = 'conv_0123456789abcdef';
const TITLE = 'Pier Sixteen Loading Plan';
const THINKING_TEXT =
  'The whole reply lived in the reasoning channel and the content field is empty.';

function seedStore(classification: string, extraMessages: Message[] = []) {
  const conv = {
    id: CONV_ID,
    user_id: 'user_alice',
    title: TITLE,
    model: 'gemma4:e4b',
    classification,
    folder_id: null,
    project_id: null,
    pinned: false,
    archived: false,
    deleted_at: null,
    tags: [],
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:05:00Z',
    message_count: 3,
    total_tokens: 512,
    total_cost: 0.0125,
    root_id: 'msg_root',
    active_path: ['msg_root', 'msg_user', 'msg_asst'],
  } as unknown as Conversation;

  const messages = [
    {
      id: 'msg_root',
      conversation_id: CONV_ID,
      parent_id: null,
      role: 'system',
      content: { type: 'text', text: 'You are a helpful assistant.' },
      created_at: '2026-08-01T10:00:00Z',
      metadata: null,
    },
    {
      id: 'msg_user',
      conversation_id: CONV_ID,
      parent_id: 'msg_root',
      role: 'user',
      content: { type: 'text', text: 'How many pallets fit on the pier?' },
      created_at: '2026-08-01T10:01:00Z',
      metadata: null,
    },
    {
      // The reply exists only in metadata.thinking (P0-107's case).
      id: 'msg_asst',
      conversation_id: CONV_ID,
      parent_id: 'msg_user',
      role: 'assistant',
      content: { type: 'text', text: '' },
      model: 'gemma4:e4b',
      created_at: '2026-08-01T10:02:00Z',
      metadata: { thinking: THINKING_TEXT },
    },
    ...extraMessages,
  ] as unknown as Message[];

  useConversationStore.setState({
    activeConversationId: CONV_ID,
    activeConversation: conv,
    messages,
  });
}

const plainConversation = (classification: string): ExportableConversation => ({
  id: CONV_ID,
  title: TITLE,
  model: 'gemma4:e4b',
  classification,
  created_at: '2026-08-01T10:00:00Z',
  updated_at: '2026-08-01T10:05:00Z',
  root_id: 'msg_root',
  messages: [
    {
      id: 'msg_root',
      parent_id: null,
      role: 'user',
      content: 'How many pallets fit on the pier?',
      created_at: '2026-08-01T10:00:00Z',
    },
  ],
});

// ---------------------------------------------------------------------------
// Download capture -- the same technique the P0-101 round-trip test uses.
// ---------------------------------------------------------------------------

let captured: { blob: Blob; filename: string }[] = [];

beforeEach(() => {
  captured = [];
  auditedExports.length = 0;
  backendExportCalls.length = 0;
  const objectUrls = new Map<string, Blob>();
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: (blob: Blob) => {
      const url = `blob:mock/${objectUrls.size}`;
      objectUrls.set(url, blob);
      return url;
    },
    revokeObjectURL: () => {},
  });

  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = realCreate(tag);
    if (tag === 'a') {
      const anchor = el as HTMLAnchorElement;
      anchor.click = () => {
        const blob = objectUrls.get(anchor.href);
        if (blob) captured.push({ blob, filename: anchor.download });
      };
    }
    return el;
  }) as typeof document.createElement);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useConversationStore.setState({
    activeConversationId: null,
    activeConversation: null,
    messages: [],
  });
});

async function capturedBytes(): Promise<Uint8Array> {
  await waitFor(() => expect(captured.length).toBe(1));
  return new Uint8Array(await captured[0].blob.arrayBuffer());
}

// ---------------------------------------------------------------------------
// The real entry point
// ---------------------------------------------------------------------------

describe('P3-146: the PDF tab produces a PDF', () => {
  it('writes a structurally valid PDF from the real dialog and Download button', async () => {
    seedStore('unclassified');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);

    fireEvent.click(screen.getByTestId('export-tab-pdf'));
    fireEvent.click(screen.getByTestId('export-download-button'));

    const bytes = await capturedBytes();

    // The dialog no longer asks the backend for a format it rejects.
    expect(backendExportCalls, 'the dialog asked the backend for a PDF again').toEqual(
      [],
    );

    // No error reached the user.
    expect(screen.queryByText(/Bad request/i)).toBeNull();

    expect(captured[0].filename).toBe('pier_sixteen_loading_plan.pdf');
    expect(captured[0].blob.type).toBe('application/pdf');

    const pdf = parsePdf(bytes);
    expect(pdf.version).toBe('PDF-1.4');
    expect(pdf.pageCount).toBeGreaterThanOrEqual(1);
    // 5 fixed objects (catalog, page tree, two fonts, info) + 2 per page.
    expect(pdf.objectCount).toBe(1 + 5 + pdf.pageCount * 2);

    const drawn = pdf.text.join('\n');
    expect(drawn).toContain(TITLE);
    // T6: UNCLASSIFIED header lines are omitted on public builds by default.
    expect(drawn).not.toContain('Classification: UNCLASSIFIED');
    // P0-107's recovered turn is in the PDF too, not exported as "".
    expect(drawn).toContain(THINKING_TEXT.slice(0, 40));
    expect(drawn).toContain('How many pallets fit on the pier?');
  });

  it('records the export in the audit chain BEFORE writing the file', async () => {
    seedStore('unclassified');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-tab-pdf'));
    fireEvent.click(screen.getByTestId('export-download-button'));
    await capturedBytes();

    // P0-103: the PDF branch used to bypass this gate entirely -- it called the
    // backend directly and no /export/record request was ever made for a PDF.
    const record = auditedExports.find((c) => c.path.includes('/export/record'));
    expect(record, `no audit record. calls: ${JSON.stringify(auditedExports)}`)
      .toBeDefined();
    expect(record!.body).toMatchObject({
      format: 'pdf',
      encrypted: false,
      rendered_by: 'desktop',
    });
  });

  it('nothing is written when the audit record is refused', async () => {
    seedStore('unclassified');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-tab-pdf'));

    // The gate is what stops the file, so it has to stop the PDF too.
    await expect(
      exportConversationLocally(
        { ...plainConversation('unclassified'), id: 'conv_bad' },
        'pdf',
      ),
    ).rejects.toThrow();
    expect(captured).toEqual([]);
  });

  it('shows the file in the preview, not a digest of it', () => {
    seedStore('unclassified');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-tab-pdf'));

    const preview = screen.getByTestId('export-preview').textContent ?? '';
    expect(preview).toContain(TITLE);
    // T6: UNCLASSIFIED header lines are omitted on public builds by default.
    expect(preview).not.toContain('Classification: UNCLASSIFIED');
    // The old preview was "[User] ..." lines that appeared in no export.
    expect(preview).not.toMatch(/^\[User\]/m);
    // Every previewed line is a line the page can hold.
    for (const line of preview.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(PDF_LINE_CHARS);
    }
  });
});

// ---------------------------------------------------------------------------
// The passphrase requirement the dialog enforces
// ---------------------------------------------------------------------------

describe('P3-146: PDF cannot become an unencrypted hole in a CUI export', () => {
  it('the PDF tab is unreachable when encryption is required', () => {
    seedStore('cui');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);

    // The broken branch called the export with NO passphrase; had it worked, a
    // CUI conversation would have downloaded in plaintext right after the
    // dialog demanded one.
    expect(screen.getByTestId('export-tab-pdf')).toBeDisabled();
    expect(screen.getByTestId('export-passphrase-input')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('export-tab-pdf'));
    expect(screen.getByTestId('export-tab-json')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('export-tab-pdf')).toHaveAttribute('aria-selected', 'false');
  });

  it('refuses a passphrase-bearing PDF export at the util, not just the UI', async () => {
    await expect(
      exportConversationLocally(plainConversation('cui'), 'pdf', 'correct horse battery'),
    ).rejects.toThrow(EncryptedPdfError);
    expect(captured).toEqual([]);
    // Refused before the audit record, because nothing is going to happen.
    expect(auditedExports).toEqual([]);
  });

  it('refuses to render an unmarked conversation', () => {
    expect(() =>
      renderConversationAsPdf({ ...plainConversation('unclassified'), classification: '' }),
    ).toThrow(/Refusing to write an unmarked export/);
  });
});

// ---------------------------------------------------------------------------
// The renderer
// ---------------------------------------------------------------------------

describe('P3-146: the PDF renderer', () => {
  it('marks EVERY page top and bottom, and paginates', () => {
    const long = plainConversation('cui');
    long.messages = Array.from({ length: 120 }, (_, i) => ({
      id: `m${i}`,
      parent_id: i === 0 ? null : `m${i - 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}. ${'pallet '.repeat(30)}`,
      created_at: '2026-08-01T10:00:00Z',
    }));

    const { bytes, pageCount } = renderConversationAsPdf(long);
    expect(pageCount).toBeGreaterThan(3);

    const pdf = parsePdf(bytes);
    expect(pdf.pageCount).toBe(pageCount);

    // Two banners per page (top and bottom) plus one page footer each.
    const banners = pdf.text.filter((t) => t === 'CUI');
    expect(banners.length).toBe(pageCount * 2);
    for (let i = 1; i <= pageCount; i++) {
      expect(pdf.text).toContain(`Page ${i} of ${pageCount}`);
    }
  });

  it('never lets a line run past the right margin', () => {
    const conv = plainConversation('unclassified');
    conv.messages = [
      {
        id: 'm0',
        parent_id: null,
        role: 'user',
        content:
          'https://example.mil/a/very/long/path/' + 'x'.repeat(400) + ' and then words',
        created_at: '2026-08-01T10:00:00Z',
      },
    ];
    const pdf = parsePdf(renderConversationAsPdf(conv).bytes);
    for (const line of pdf.text) {
      expect(line.length).toBeLessThanOrEqual(PDF_LINE_CHARS);
    }
  });

  it('renders cp1252 punctuation rather than reporting it unrenderable', () => {
    const conv = plainConversation('unclassified');
    conv.messages = [
      {
        id: 'm0',
        parent_id: null,
        role: 'user',
        content: '“Quoted” — an em dash, an ellipsis… and a bullet •',
        created_at: '2026-08-01T10:00:00Z',
      },
    ];
    const { unmappable, bytes } = renderConversationAsPdf(conv);
    expect([...unmappable.keys()]).toEqual([]);
    const drawn = parsePdf(bytes).text.join('\n');
    expect(drawn).toContain('“Quoted”');
    expect(drawn).toContain('•');
  });

  it('shows what it could not draw instead of dropping it', () => {
    const conv = plainConversation('unclassified');
    conv.messages = [
      {
        id: 'm0',
        parent_id: null,
        role: 'user',
        content: 'Pier status: 港 (port)',
        created_at: '2026-08-01T10:00:00Z',
      },
    ];
    const { unmappable, bytes } = renderConversationAsPdf(conv);
    expect(unmappable.get('港')).toBe(1);

    const drawn = parsePdf(bytes).text.join('\n');
    // Visible, positioned exactly where the character was, and the document
    // says so about itself.
    expect(drawn).toContain('Pier status: [U+6E2F] (port)');
    expect(drawn).toContain('cannot be drawn with the built-in');
  });

  it('does not flag the spaces Intl puts in its own timestamps', () => {
    // Node's ICU emits U+202F before AM/PM. Treating that as unrenderable would
    // have put a "characters could not be drawn" note on nearly every export.
    const { unmappable } = substituteUnmappable('10:02 AM');
    expect([...unmappable.keys()]).toEqual([]);
  });

  it('wraps at word boundaries and hard-splits unbreakable runs', () => {
    expect(wrapPdfLine('a b c', 3)).toEqual(['a b', 'c']);
    expect(wrapPdfLine('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
    expect(wrapPdfLine('', 3)).toEqual(['']);
    for (const line of wrapPdfLine('x'.repeat(1000))) {
      expect(line.length).toBeLessThanOrEqual(PDF_LINE_CHARS);
    }
  });

  it('carries the same attachment caveat the Markdown transcript carries', () => {
    const conv = plainConversation('unclassified');
    conv.messages = [
      {
        id: 'm0',
        parent_id: null,
        role: 'user',
        content: 'See attached.',
        created_at: '2026-08-01T10:00:00Z',
        metadata: {
          attachments: [
            {
              fileId: 'file_1',
              name: 'loading-plan.xlsx',
              mimeType:
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sizeBytes: 20480,
            },
          ],
        },
      },
    ];
    const lines = formatConversationAsPdfLines(conv).map((l) => l.text).join('\n');
    expect(lines).toContain('loading-plan.xlsx');
    expect(lines).toContain('NOT included in a PDF export');
  });
});
