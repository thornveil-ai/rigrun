// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-72 (4) — the allowlist and the magic-byte gate disagreed
//
// Two lists decided whether a file could be attached, and they had never been
// compared. ALLOWED_IMAGE_TYPES / ALLOWED_DOCUMENT_TYPES advertised six types
// that verifyFileSignature then refused:
//
//   image/svg+xml, image/bmp, image/tiff  -> no MAGIC_SIGNATURES entry, and
//       the gate's fallthrough rejects any unrecognised image/*
//   application/msword, application/vnd.ms-excel,
//   application/vnd.ms-powerpoint        -> OLE compound files, whose header
//       is byte-identical to an MSI installer, so they matched a BLOCKED
//       signature and were refused as "detected executable format (MSI/OLE).
//       Disguised executables are not allowed."
//
// Neither file had any test at all.
//
// This suite is a CROSS-CHECK, not a list of hardcoded expectations: it walks
// the advertised allowlist and puts each type through the real gate. Add a
// type to the allowlist without teaching the gate and this goes red on its
// own, which is the property that was missing.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  ALLOWED_IMAGE_TYPES,
  ALLOWED_DOCUMENT_TYPES,
  validateFileWithSignature,
  validateFile,
} from '../file-validation';

// Real headers for each advertised type. A File built from the right magic
// bytes is what a genuine file of that type looks like to the gate.
const HEADERS: Record<string, { bytes: number[]; name: string }> = {
  'image/jpeg': { bytes: [0xff, 0xd8, 0xff, 0xe0], name: 'photo.jpg' },
  'image/png': { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], name: 'shot.png' },
  'image/gif': { bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], name: 'anim.gif' },
  'image/webp': {
    bytes: [0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
    name: 'pic.webp',
  },
  'image/bmp': { bytes: [0x42, 0x4d, 0x36, 0x00], name: 'bitmap.bmp' },
  'image/tiff': { bytes: [0x49, 0x49, 0x2a, 0x00], name: 'scan.tiff' },
  'application/pdf': { bytes: [0x25, 0x50, 0x44, 0x46, 0x2d], name: 'doc.pdf' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    bytes: [0x50, 0x4b, 0x03, 0x04],
    name: 'report.docx',
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    bytes: [0x50, 0x4b, 0x03, 0x04],
    name: 'sheet.xlsx',
  },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    bytes: [0x50, 0x4b, 0x03, 0x04],
    name: 'deck.pptx',
  },
  'text/plain': { bytes: [0x68, 0x65, 0x6c, 0x6c, 0x6f], name: 'notes.txt' },
  'text/csv': { bytes: [0x61, 0x2c, 0x62], name: 'data.csv' },
  'text/markdown': { bytes: [0x23, 0x20, 0x68], name: 'readme.md' },
  'application/json': { bytes: [0x7b, 0x7d], name: 'data.json' },
  'application/xml': { bytes: [0x3c, 0x3f, 0x78, 0x6d, 0x6c], name: 'doc.xml' },
  'text/xml': { bytes: [0x3c, 0x3f, 0x78, 0x6d, 0x6c], name: 'doc2.xml' },
};

function fileOf(mime: string): File {
  const spec = HEADERS[mime];
  if (!spec) {
    throw new Error(
      `No header fixture for advertised type "${mime}". A type was added to ` +
        `the allowlist without anyone checking the gate can identify it — ` +
        `which is exactly the P3-72 defect. Add a real header here, or take ` +
        `the type off the allowlist.`,
    );
  }
  // Pad to 16 bytes: the gate reads a 16-byte header.
  const padded = new Uint8Array(16);
  padded.set(spec.bytes.slice(0, 16));
  return new File([padded], spec.name, { type: mime });
}

const ADVERTISED = [...ALLOWED_IMAGE_TYPES, ...ALLOWED_DOCUMENT_TYPES] as string[];

describe('P3-72: every advertised file type survives the gate that follows it', () => {
  it.each(ADVERTISED)('accepts %s', async (mime) => {
    const result = await validateFileWithSignature(fileOf(mime));

    expect(
      result.valid,
      `${mime} is on the upload allowlist but the magic-byte gate refused it: ` +
        `${result.error ?? '(no reason given)'}`,
    ).toBe(true);
  });
});

describe('P3-72: the types that cannot be verified are no longer advertised', () => {
  it('does not advertise SVG, which has no magic number', () => {
    expect(ADVERTISED).not.toContain('image/svg+xml');
  });

  it.each([
    ['application/msword', 'legacy .doc'],
    ['application/vnd.ms-excel', 'legacy .xls'],
    ['application/vnd.ms-powerpoint', 'legacy .ppt'],
  ])('does not advertise %s (%s), whose header is an MSI header', (mime) => {
    expect(ADVERTISED).not.toContain(mime);
  });

  // 36C's rule: a second list at the point of DERIVATION makes the first fix
  // inert. validateFile accepts on EITHER the MIME type or the extension, and
  // ALLOWED_DOCUMENT_EXTENSIONS still listed .doc/.xls/.ppt after the MIME
  // types were removed — so the disagreement had two doors.
  it.each(['legacy.doc', 'legacy.xls', 'legacy.ppt'])(
    'does not admit %s by extension either',
    (name) => {
      // Empty MIME is what a browser often reports for these, which is why the
      // extension list exists at all.
      const file = new File([new Uint8Array(16)], name, { type: '' });
      expect(validateFile(file).valid).toBe(false);
    },
  );
});

describe('P3-72: the gate still blocks what it is for', () => {
  it('refuses a Windows executable renamed to .png', async () => {
    const mz = new Uint8Array(16);
    mz.set([0x4d, 0x5a, 0x90, 0x00]);
    const result = await validateFileWithSignature(
      new File([mz], 'totally-an-image.png', { type: 'image/png' }),
    );

    expect(result.valid).toBe(false);
    expect(result.error).toContain('EXE/DLL');
  });

  it('refuses an MSI renamed to .docx', async () => {
    const ole = new Uint8Array(16);
    ole.set([0xd0, 0xcf, 0x11, 0xe0]);
    const result = await validateFileWithSignature(
      new File([ole], 'installer.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    );

    expect(result.valid).toBe(false);
    expect(result.error).toContain('MSI/OLE');
  });

  it('refuses an image whose bytes match nothing known', async () => {
    const junk = new Uint8Array(16);
    junk.set([0x00, 0x01, 0x02, 0x03]);
    const result = await validateFileWithSignature(
      new File([junk], 'mystery.png', { type: 'image/png' }),
    );

    expect(result.valid).toBe(false);
  });

  it('still blocks .exe by extension before any bytes are read', () => {
    expect(validateFile(new File([new Uint8Array(4)], 'setup.exe', { type: '' })).valid)
      .toBe(false);
  });
});
