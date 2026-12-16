// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// export-pdf -- a minimal, dependency-free PDF 1.4 writer.
//
// FINISH.md P3-146.
//
// The PDF tab was offered as a first-class format, with a preview, and could
// never succeed: the client asked /api/v1/conversations/{id}/export?format=pdf,
// that prefix routes to handleExportConversation, and that handler answers
//
//   400 Parameter 'format' is invalid: must be 'json', 'md', or 'markdown'
//
// The handler that DOES accept format=pdf, handleExportConversationV1, is
// registered on /v1/ with no /api/v1 alias, so the desktop app could not reach
// it -- and reaching it would not have helped, because what it produces for
// "pdf" is a plain-text dump served as `Content-Type: text/plain` under a
// filename ending `.txt`, while the client saved it as `.pdf`. There was no PDF
// anywhere in this product: not in the renderer, not in Go.
//
// So this module is the PDF. It is deliberately small and deliberately has no
// dependency:
//
//   - A PDF generator is a supply-chain surface on the one path that handles
//     marked content, and this product ships to disconnected installs.
//   - Only the base-14 Type1 fonts are used, so nothing has to be embedded or
//     subsetted, and the file opens in every reader without a font resource.
//
// The font is Courier. That is a decision, not a shortcut: every glyph is
// exactly 0.6 em wide, so line wrapping is exact arithmetic rather than a
// width table that can be wrong, and a fixed-width transcript is what a marked
// record is normally rendered as anyway.
//
// The cost of base-14 is that its encoding is WinAnsi -- Latin-1 plus the
// cp1252 punctuation a language model actually emits (curly quotes, em dashes,
// bullets, the ellipsis). Anything outside that (CJK, Arabic, emoji) cannot be
// drawn. It is NOT dropped: it is written as a visible `[U+XXXX]` and counted,
// and the caller is told how many, for the same reason renderContentPart names
// an image part it cannot render instead of emitting "". A reader must never be
// unable to tell that something was there.
// ---------------------------------------------------------------------------

/** One logical line of the document, before wrapping. */
export interface PdfLine {
  text: string;
  /** Draw in Courier-Bold. Headings and the banner. */
  bold?: boolean;
}

export interface PdfDocument {
  /** Document title, written to the Info dictionary. */
  title: string;
  /** Classification marking, drawn at the top and bottom of EVERY page. */
  banner: string;
  lines: PdfLine[];
}

export interface PdfBuildResult {
  bytes: Uint8Array;
  pageCount: number;
  /**
   * Characters that WinAnsi cannot represent, and how often each appeared.
   * Empty when the document rendered exactly.
   */
  unmappable: Map<string, number>;
}

// ---------------------------------------------------------------------------
// Page geometry (US Letter, 72dpi user space)
// ---------------------------------------------------------------------------

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_X = 54;
const FONT_SIZE = 9;
const LEADING = 12;
/** Courier: every glyph is 600/1000 em. */
const CHAR_WIDTH = FONT_SIZE * 0.6;

const BANNER_TOP_Y = PAGE_HEIGHT - 40;
const BODY_TOP_Y = PAGE_HEIGHT - 68;
const BODY_BOTTOM_Y = 54;
const BANNER_BOTTOM_Y = 32;

/** Characters that fit on one body line. Exact, because Courier is monospaced. */
export const PDF_LINE_CHARS = Math.floor((PAGE_WIDTH - 2 * MARGIN_X) / CHAR_WIDTH);
const LINES_PER_PAGE = Math.floor((BODY_TOP_Y - BODY_BOTTOM_Y) / LEADING) + 1;

// ---------------------------------------------------------------------------
// WinAnsiEncoding
// ---------------------------------------------------------------------------

/**
 * The cp1252 range 0x80-0x9F, which is where WinAnsi differs from Latin-1 and
 * where every piece of punctuation a language model emits happens to live.
 */
const CP1252_HIGH: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85,
  0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a,
  0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92,
  0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c,
  0x017e: 0x9e, 0x0178: 0x9f,
};

/**
 * Typographic separators that are the SAME CHARACTER as their WinAnsi
 * counterpart, differing only in breaking behaviour.
 *
 * This is an equivalence table, not a fallback: rendering U+202F as a space
 * loses nothing a reader could notice, whereas reporting it as unrenderable
 * would put a "characters could not be drawn" note on the majority of exports
 * for nothing -- Intl's own time formatting emits U+202F before AM/PM, so
 * every timestamp in the header would have tripped it.
 */
const SPACE_EQUIVALENTS = new Set([
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
  0x2009, 0x200a, 0x202f, 0x205f, 0x3000,
]);

/** The byte WinAnsi uses for a code point, or null if it has none. */
function winAnsiByte(cp: number): number | null {
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0 && cp <= 0xff) return cp;
  if (SPACE_EQUIVALENTS.has(cp)) return 0x20;
  if (cp === 0x2011) return 0x2d; // non-breaking hyphen
  const mapped = CP1252_HIGH[cp];
  return mapped === undefined ? null : mapped;
}

/**
 * Replace every character the built-in fonts cannot draw with a visible
 * `[U+XXXX]`, and report what was replaced.
 *
 * This runs BEFORE wrapping, so the substitution is measured like any other
 * text and cannot push a line past the right margin.
 */
export function substituteUnmappable(
  text: string,
): { text: string; unmappable: Map<string, number> } {
  const unmappable = new Map<string, number>();
  let out = '';
  // Iterate by code point so astral characters (emoji) are one unit, not two.
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\t') {
      out += '    ';
      continue;
    }
    if (winAnsiByte(cp) !== null) {
      out += ch;
      continue;
    }
    unmappable.set(ch, (unmappable.get(ch) ?? 0) + 1);
    out += `[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]`;
  }
  return { text: out, unmappable };
}

/**
 * Escape a WinAnsi-safe string into a PDF literal string body.
 *
 * Every byte above 0x7E is written as an octal escape, which keeps the whole
 * content stream 7-bit ASCII. That costs a few bytes and removes an entire
 * class of "the file opens in one reader and not another" problems.
 */
function pdfLiteral(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\\') {
      out += '\\\\';
      continue;
    }
    if (ch === '(') {
      out += '\\(';
      continue;
    }
    if (ch === ')') {
      out += '\\)';
      continue;
    }
    const b = winAnsiByte(cp);
    if (b === null) {
      // substituteUnmappable() runs first, so this is unreachable for document
      // text. It stays as a hard guard rather than emitting a raw byte that
      // would corrupt the stream.
      out += '?';
      continue;
    }
    if (b < 0x20 || b > 0x7e) {
      out += '\\' + b.toString(8).padStart(3, '0');
      continue;
    }
    out += String.fromCharCode(b);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

/**
 * Wrap one logical line to the page width at word boundaries, hard-splitting
 * any single run longer than a full line (a URL, a base64 blob, a hash).
 */
export function wrapPdfLine(text: string, width = PDF_LINE_CHARS): string[] {
  if (text === '') return [''];
  const out: string[] = [];
  for (const rawSegment of text.split('\n')) {
    let line = '';
    for (const word of rawSegment.split(' ')) {
      if (word.length > width) {
        if (line !== '') {
          out.push(line);
          line = '';
        }
        let rest = word;
        while (rest.length > width) {
          out.push(rest.slice(0, width));
          rest = rest.slice(width);
        }
        line = rest;
        continue;
      }
      const candidate = line === '' ? word : `${line} ${word}`;
      if (candidate.length > width) {
        out.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    out.push(line);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Byte assembly
// ---------------------------------------------------------------------------

/**
 * Accumulates the file as bytes while tracking the byte offset of every
 * indirect object, because the cross-reference table is byte offsets and a
 * wrong one is the single most common way a hand-built PDF fails to open.
 */
class ByteWriter {
  private chunks: number[] = [];

  get length(): number {
    return this.chunks.length;
  }

  /** Append 7-bit ASCII. Everything this writer emits structurally is ASCII. */
  push(s: string): void {
    for (let i = 0; i < s.length; i++) {
      this.chunks.push(s.charCodeAt(i) & 0xff);
    }
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

function pdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

/** x for text centred on the page, in Courier at FONT_SIZE. */
function centredX(text: string): number {
  return Math.max(MARGIN_X, (PAGE_WIDTH - text.length * CHAR_WIDTH) / 2);
}

function num(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

// ---------------------------------------------------------------------------
// buildPdf
// ---------------------------------------------------------------------------

/**
 * Render a document to PDF 1.4 bytes.
 *
 * Object layout is fixed so the cross-reference table is computed rather than
 * guessed: 1 catalog, 2 page tree, 3 Courier, 4 Courier-Bold, 5 Info, then two
 * objects per page (the page, then its content stream).
 */
export function buildPdf(doc: PdfDocument): PdfBuildResult {
  // 1. Substitute, then wrap. Order matters: the placeholder is text and has
  //    to be measured like text.
  const unmappable = new Map<string, number>();
  const record = (m: Map<string, number>) => {
    for (const [ch, n] of m) unmappable.set(ch, (unmappable.get(ch) ?? 0) + n);
  };

  const bannerSub = substituteUnmappable(doc.banner);
  record(bannerSub.unmappable);
  const banner = bannerSub.text;

  const wrapped: PdfLine[] = [];
  for (const line of doc.lines) {
    const sub = substituteUnmappable(line.text);
    record(sub.unmappable);
    for (const piece of wrapPdfLine(sub.text)) {
      wrapped.push({ text: piece, bold: line.bold });
    }
  }
  if (wrapped.length === 0) wrapped.push({ text: '' });

  // 2. Paginate.
  const pages: PdfLine[][] = [];
  for (let i = 0; i < wrapped.length; i += LINES_PER_PAGE) {
    pages.push(wrapped.slice(i, i + LINES_PER_PAGE));
  }
  const pageCount = pages.length;

  // 3. Content stream per page.
  const hasBanner = banner.trim().length > 0;
  const streams = pages.map((pageLines, index) => {
    const parts: string[] = [];
    if (hasBanner) {
      parts.push('BT');
      parts.push(`/F2 ${FONT_SIZE} Tf`);
      parts.push(`1 0 0 1 ${num(centredX(banner))} ${num(BANNER_TOP_Y)} Tm`);
      parts.push(`(${pdfLiteral(banner)}) Tj`);
      parts.push('ET');
    }

    let y = BODY_TOP_Y;
    let currentFont = '';
    parts.push('BT');
    for (const line of pageLines) {
      const font = line.bold ? '/F2' : '/F1';
      if (font !== currentFont) {
        parts.push(`${font} ${FONT_SIZE} Tf`);
        currentFont = font;
      }
      if (line.text !== '') {
        parts.push(`1 0 0 1 ${num(MARGIN_X)} ${num(y)} Tm`);
        parts.push(`(${pdfLiteral(line.text)}) Tj`);
      }
      y -= LEADING;
    }
    parts.push('ET');

    const footer = `Page ${index + 1} of ${pageCount}`;
    if (hasBanner) {
      parts.push('BT');
      parts.push(`/F2 ${FONT_SIZE} Tf`);
      parts.push(`1 0 0 1 ${num(centredX(banner))} ${num(BANNER_BOTTOM_Y)} Tm`);
      parts.push(`(${pdfLiteral(banner)}) Tj`);
      parts.push('ET');
    }
    parts.push('BT');
    parts.push(`/F1 ${FONT_SIZE} Tf`);
    parts.push(
      `1 0 0 1 ${num(PAGE_WIDTH - MARGIN_X - footer.length * CHAR_WIDTH)} ` +
        `${num(BANNER_BOTTOM_Y)} Tm`,
    );
    parts.push(`(${pdfLiteral(footer)}) Tj`);
    parts.push('ET');

    return parts.join('\n') + '\n';
  });

  // 4. Assemble. Object N's byte offset is recorded as it is written.
  const FIRST_PAGE_OBJ = 6;
  const objectCount = 5 + pageCount * 2;
  const offsets = new Array<number>(objectCount + 1).fill(0);
  const w = new ByteWriter();

  const beginObject = (n: number) => {
    offsets[n] = w.length;
    w.push(`${n} 0 obj\n`);
  };
  const endObject = () => w.push('endobj\n');

  w.push('%PDF-1.4\n');
  // A comment of high bytes marks the file as binary for transfer agents.
  w.push('%\xE2\xE3\xCF\xD3\n');

  beginObject(1);
  w.push('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObject();

  beginObject(2);
  const kids = pages.map((_, i) => `${FIRST_PAGE_OBJ + i * 2} 0 R`).join(' ');
  w.push(`<< /Type /Pages /Kids [ ${kids} ] /Count ${pageCount} >>\n`);
  endObject();

  beginObject(3);
  w.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>\n',
  );
  endObject();

  beginObject(4);
  w.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>\n',
  );
  endObject();

  beginObject(5);
  const info = substituteUnmappable(doc.title);
  record(info.unmappable);
  w.push(
    `<< /Title (${pdfLiteral(info.text)}) /Producer (RigRun) ` +
      `/Keywords (${pdfLiteral(banner)}) /CreationDate (${pdfDate(new Date())}) >>\n`,
  );
  endObject();

  pages.forEach((_, i) => {
    const pageObj = FIRST_PAGE_OBJ + i * 2;
    const contentObj = pageObj + 1;

    beginObject(pageObj);
    w.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT} ] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObj} 0 R >>\n`,
    );
    endObject();

    beginObject(contentObj);
    const stream = streams[i];
    w.push(`<< /Length ${stream.length} >>\nstream\n`);
    w.push(stream);
    w.push('endstream\n');
    endObject();
  });

  const xrefOffset = w.length;
  w.push(`xref\n0 ${objectCount + 1}\n`);
  // Each entry is exactly 20 bytes; readers seek into this table by
  // multiplication, so the padding is part of the format, not cosmetics.
  w.push('0000000000 65535 f \n');
  for (let n = 1; n <= objectCount; n++) {
    w.push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  }
  w.push(`trailer\n<< /Size ${objectCount + 1} /Root 1 0 R /Info 5 0 R >>\n`);
  w.push(`startxref\n${xrefOffset}\n%%EOF\n`);

  return { bytes: w.toUint8Array(), pageCount, unmappable };
}
