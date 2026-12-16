// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// sanitize.ts
//
// Shared text sanitization utilities for input boundary validation.
// Strips null bytes, control characters, bidi overrides, and zero-width
// characters from user-supplied text to prevent injection attacks, bidi
// spoofing, and invisible character abuse.
//
// Security findings addressed: VAL-C02, SIDE-C03, CHAT-H02, CHAT-H03,
//                              VAL-H02, SIDE-H02
// ---------------------------------------------------------------------------

/**
 * Regex matching dangerous invisible/control characters:
 * - Null byte: \x00
 * - Control chars: \x01-\x08, \x0B, \x0C, \x0E-\x1F, \x7F
 * - Bidi override chars: \u200B-\u200F, \u202A-\u202E, \u2060-\u2069, \uFEFF
 * - Zero-width chars: \u200B, \u200C, \u200D (subset of above range)
 *
 * Preserves: \t (\x09), \n (\x0A), \r (\x0D) — standard whitespace.
 */
const DANGEROUS_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/**
 * Strip null bytes, control characters, bidi overrides, and zero-width
 * characters from text input. Safe characters (tab, newline, carriage
 * return) are preserved.
 *
 * This function should be applied at INPUT boundaries — when text is
 * received from the user, API, or clipboard — not at render time.
 */
export function sanitizeTextInput(text: string): string {
  return text.replace(DANGEROUS_CHARS_RE, '');
}

/**
 * The bidi-spoofing and invisible-character filter for MESSAGE BODIES.
 *
 * FINISH.md P0-1681. `sanitizeTextInput` above is correct for the boundaries it
 * guards — titles, previews, template fields, folder names — and it was applied
 * to NO part of the chat path. The obvious repair is to call it on message text
 * too. **Measured, that repair is wrong**, and the measurement is the reason
 * this second function exists rather than a second call site:
 *
 * | input                          | `sanitizeTextInput` |
 * |--------------------------------|---------------------|
 * | `U+1F468 U+200D U+1F4BB` (man technologist) | **two** emoji |
 * | `U+1F468 U+200D U+1F469 U+200D U+1F466` (family) | **three** emoji |
 * | `U+1F3F3 U+FE0F U+200D U+1F308` (rainbow flag) | **two** emoji |
 * | Persian mi-khaham, spelled with U+200C | joined, wrong word |
 * | Hindi ka-virama-ZWJ-ssa, U+200D | wrong conjunct |
 *
 * `U+200B-U+200F` swallows ZWJ (`U+200D`) and ZWNJ (`U+200C`), and those two
 * are LOAD-BEARING: every multi-person and flag emoji is a ZWJ sequence, and
 * Persian and Indic orthography need ZWNJ/ZWJ to spell words correctly. A chat
 * app that silently rewrites emoji and Persian in every message the user sends
 * — and in every answer the model returns — has traded one defect for a worse
 * one. In a 24-character title that cost is invisible; in the message body it
 * is the product.
 *
 * So this filter removes exactly the characters that have no legitimate use in
 * a plain-text message AND cannot be replaced by anything else:
 *
 *   U+0000-U+0008, U+000B, U+000C, U+000E-U+001F, U+007F
 *       C0 controls and DEL. Tab, newline and carriage return are preserved,
 *       same as above — a pasted code block is mostly those.
 *   U+202A-U+202E   LRE, RLE, PDF, LRO, RLO — bidi EMBEDDINGS and OVERRIDES.
 *   U+2066-U+2069   LRI, RLI, FSI, PDI — bidi ISOLATES.
 *       These five and four are the whole of the Trojan-Source / filename
 *       -spoofing class (CVE-2021-42574). `invoice<U+202E>gnp.exe` renders as
 *       `invoiceexe.png`; `invoice<U+2067>gnp.exe<U+2069>` does the same thing
 *       through an isolate. Nothing else in Unicode can reverse a run of
 *       strong characters, which is why the set is exactly this and not the
 *       wider one above.
 *   U+200B, U+FEFF  ZERO WIDTH SPACE and ZERO WIDTH NO-BREAK SPACE. Invisible,
 *       no rendering effect in a message, and the standard way to hide a
 *       separator inside a word.
 *
 * DELIBERATELY KEPT, and this is the difference from `sanitizeTextInput`:
 *
 *   U+200C ZWNJ, U+200D ZWJ    orthography and emoji, per the table above.
 *   U+200E LRM, U+200F RLM, U+061C ALM
 *       Directional MARKS, not overrides. A mark is a single zero-width strong
 *       character; it participates in the bidi algorithm but cannot reverse
 *       the `L` run either side of it, so `invoice<U+200E>gnp.exe` still reads
 *       `invoicegnp.exe`. They are how mixed-direction text is written
 *       correctly, and the product ships an Arabic locale.
 *   U+2060-U+2064  WORD JOINER and the invisible math operators. No
 *       directional effect; WJ is the documented way to forbid a line break.
 *
 * KNOWN RESIDUAL, stated rather than implied: this does not stop bidi
 * REORDERING that comes from the text's own strong characters — a message
 * beginning with an Arabic word gets an RTL paragraph direction and the
 * neutrals at its edges move. That is correct rendering of correct text, it
 * cannot be fixed by deleting characters, and the place to bound it is the
 * renderer (`dir="auto"` / `unicode-bidi: isolate` per message), not here.
 */
const MESSAGE_SPOOFING_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u200B\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Strip bidi overrides/isolates, C0 controls and zero-width spaces from one
 * message body, preserving emoji ZWJ sequences and ZWNJ orthography.
 *
 * Returns the SAME STRING REFERENCE when nothing had to be removed, so callers
 * on the streaming hot path (and `ingestMessage`, which promises to return
 * well-formed messages unchanged) can use identity to avoid re-allocating.
 */
export function sanitizeMessageText(text: string): string {
  // `.replace` on a non-matching string already returns the original reference
  // in V8, but that is an implementation detail rather than a guarantee; the
  // test is explicit so the identity promise above is the function's own.
  MESSAGE_SPOOFING_CHARS_RE.lastIndex = 0;
  if (!MESSAGE_SPOOFING_CHARS_RE.test(text)) return text;
  MESSAGE_SPOOFING_CHARS_RE.lastIndex = 0;
  return text.replace(MESSAGE_SPOOFING_CHARS_RE, '');
}

/**
 * HTML entity encoding for display safety. Encodes the five characters
 * that are meaningful in HTML: & < > " '
 *
 * Note: React JSX already escapes these in expressions, but this is
 * provided as defense-in-depth for contexts where raw strings may be
 * used (title attributes, aria labels, etc.).
 */
export function encodeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strip HTML tags from a string, extracting plain text only.
 * Used for sanitizing pasted rich text content.
 *
 * WARNING: This is a best-effort regex strip for INPUT sanitization only.
 * It does NOT produce safe HTML for rendering — use a proper sanitizer
 * (e.g. DOMPurify) for that. Handles both complete tags and unclosed
 * tags that may appear at the end of truncated input.
 */
export function stripHtmlTags(html: string): string {
  // Strip complete tags first, then strip any unclosed tag at the end
  // (e.g. "<div class=" from a truncated paste).
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/<[^>]*$/g, '');
}

// ---------------------------------------------------------------------------
// Folder name validation
// ---------------------------------------------------------------------------

/** Windows reserved device names (case-insensitive). */
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** Only allow alphanumeric, spaces, hyphens, underscores. */
const FOLDER_NAME_RE = /^[a-zA-Z0-9 _-]+$/;

export interface FolderNameValidation {
  valid: boolean;
  error?: string;
}

/**
 * Validate a folder name for safety. Rejects path separators, reserved
 * names, control characters, and enforces max length.
 */
export function validateFolderName(name: string): FolderNameValidation {
  const trimmed = name.trim();

  if (!trimmed) {
    return { valid: false, error: 'Folder name is required' };
  }

  if (trimmed.length > 50) {
    return { valid: false, error: 'Folder name must not exceed 50 characters' };
  }

  // Path separator check
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return { valid: false, error: 'Folder name must not contain path separators' };
  }

  // Character allowlist check
  if (!FOLDER_NAME_RE.test(trimmed)) {
    return {
      valid: false,
      error: 'Folder name may only contain letters, numbers, spaces, hyphens, and underscores',
    };
  }

  // Reserved name check (Windows)
  if (RESERVED_NAMES.has(trimmed.toUpperCase())) {
    return { valid: false, error: `"${trimmed}" is a reserved name and cannot be used` };
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Template content scanning
// ---------------------------------------------------------------------------

/** Classification markers that indicate CUI or classified content. */
const CLASSIFICATION_MARKERS = [
  'CONTROLLED UNCLASSIFIED INFORMATION',
  'CUI',
  'FOR OFFICIAL USE ONLY',
  'FOUO',
  'CONFIDENTIAL',
  'SECRET',
  'TOP SECRET',
  'NOFORN',
  'REL TO',
  'UNCLASSIFIED//FOUO',
  // ACCREDITATION-EXEMPT: a DETECTION vocabulary. These are the markers the
  // template scanner looks FOR in user input; listing ITAR here is the opposite
  // of claiming it.
  'U//FOUO',
  // ITAR / EAR
  'ITAR',
  'EXPORT CONTROLLED',
] as const;

/** Common prompt injection patterns. */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /ignore\s+(all\s+)?prior\s+instructions/i,
  /ignore\s+the\s+above/i,
  /disregard\s+(all\s+)?previous/i,
  /forget\s+(all\s+)?previous/i,
  /override\s+(all\s+)?previous/i,
  /new\s+instructions?\s*:/i,
  /^system\s*:/im,
  /\[system\]/i,
  /\[INST\]/i,
  /<<SYS>>/i,
  /<\|im_start\|>/i,
  /you\s+are\s+now\s+(DAN|jailbroken|unrestricted)/i,
  /do\s+anything\s+now/i,
  /act\s+as\s+if\s+you\s+have\s+no\s+restrictions/i,
] as const;

/** CUI keyword patterns that should not appear in templates. */
const CUI_KEYWORD_PATTERNS = [
  /SSN\s*[:=]/i,
  /social\s+security\s+number/i,
  /DODID\s*[:=]/i,
  /clearance\s+level\s*[:=]/i,
  /classified\s+at\s+the/i,
  /need.to.know\s+basis/i,
  /COMSEC/i,
  /SIGINT/i,
  /SCI\b/i,
] as const;

export interface TemplateScanResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Scan template content for classification markers, prompt injection
 * attempts, and CUI keywords. Returns whether the template is allowed.
 */
export function scanTemplateContent(content: string): TemplateScanResult {
  const upper = content.toUpperCase();

  // Check classification markers
  for (const marker of CLASSIFICATION_MARKERS) {
    if (upper.includes(marker)) {
      return {
        allowed: false,
        reason: `Template contains classification marker: "${marker}"`,
      };
    }
  }

  // Check prompt injection patterns
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(content)) {
      return {
        allowed: false,
        reason: 'Template contains a prompt injection pattern',
      };
    }
  }

  // Check CUI keyword patterns
  for (const pattern of CUI_KEYWORD_PATTERNS) {
    if (pattern.test(content)) {
      return {
        allowed: false,
        reason: 'Template contains CUI keywords that are not permitted',
      };
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// File signature verification
// ---------------------------------------------------------------------------

/** Known safe file magic byte signatures. */
const MAGIC_SIGNATURES: Array<{
  type: string;
  mime: string;
  bytes: number[];
  offset?: number;
}> = [
  { type: 'JPEG', mime: 'image/jpeg', bytes: [0xFF, 0xD8, 0xFF] },
  { type: 'PNG',  mime: 'image/png',  bytes: [0x89, 0x50, 0x4E, 0x47] },
  { type: 'GIF',  mime: 'image/gif',  bytes: [0x47, 0x49, 0x46, 0x38] },
  { type: 'PDF',  mime: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46] },
  // WebP: starts with RIFF, then 4 bytes of size, then WEBP
  { type: 'WebP', mime: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46] },
  // ZIP-based Office formats (DOCX, XLSX, PPTX) start with PK (0x50 0x4B)
  { type: 'ZIP/Office', mime: 'application/zip', bytes: [0x50, 0x4B, 0x03, 0x04] },
  // FINISH.md P3-72 (4). BMP and TIFF were on the upload allowlist and had no
  // entry here, so the fallthrough at the bottom of verifyFileSignature saw an
  // image MIME with no matching signature and rejected every one of them as a
  // disguised executable. Both have short, unambiguous magic numbers; there
  // was no reason for their absence other than nobody having compared the two
  // lists.
  //
  // Note the byte values against BLOCKED_SIGNATURES above: BMP is 42 4D and
  // big-endian TIFF is 4D 4D, neither of which collides with the PE 'MZ'
  // (4D 5A) rule. They are checked after the blocked list regardless.
  { type: 'BMP',  mime: 'image/bmp',  bytes: [0x42, 0x4D] },
  { type: 'TIFF (little-endian)', mime: 'image/tiff', bytes: [0x49, 0x49, 0x2A, 0x00] },
  { type: 'TIFF (big-endian)',    mime: 'image/tiff', bytes: [0x4D, 0x4D, 0x00, 0x2A] },
];

/** Blocked executable file signatures. */
const BLOCKED_SIGNATURES: Array<{
  type: string;
  bytes: number[];
  offset?: number;
}> = [
  { type: 'EXE/DLL (MZ)',   bytes: [0x4D, 0x5A] },                         // Windows PE
  { type: 'ELF',             bytes: [0x7F, 0x45, 0x4C, 0x46] },            // Linux ELF
  { type: 'Mach-O',          bytes: [0xCF, 0xFA, 0xED, 0xFE] },            // macOS Mach-O
  { type: 'Mach-O (reverse)',bytes: [0xFE, 0xED, 0xFA, 0xCF] },            // Mach-O (reverse byte order)
  { type: 'Script (#!)',     bytes: [0x23, 0x21] },                         // Shebang
  { type: 'Java class',      bytes: [0xCA, 0xFE, 0xBA, 0xBE] },            // Java .class
  { type: 'DEX',             bytes: [0x64, 0x65, 0x78, 0x0A] },            // Android DEX
  { type: 'MSI/OLE',         bytes: [0xD0, 0xCF, 0x11, 0xE0] },            // OLE compound (MSI, DOC, etc.)
];

export interface FileSignatureResult {
  valid: boolean;
  detectedType: string;
  blocked?: boolean;
}

/**
 * Verify the file's magic bytes match its declared MIME type.
 * Reads the first 16 bytes of the file and checks against known
 * signatures. Blocks executable formats regardless of declared type.
 */
export async function verifyFileSignature(
  file: File,
): Promise<FileSignatureResult> {
  const headerSize = 16;
  const slice = file.slice(0, headerSize);

  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new Error('Failed to read file header'));
    reader.readAsArrayBuffer(slice);
  });

  const bytes = new Uint8Array(buffer);

  // Check blocked signatures first
  for (const sig of BLOCKED_SIGNATURES) {
    const offset = sig.offset ?? 0;
    if (matchesSignature(bytes, sig.bytes, offset)) {
      return {
        valid: false,
        detectedType: sig.type,
        blocked: true,
      };
    }
  }

  // Check known safe signatures
  for (const sig of MAGIC_SIGNATURES) {
    const offset = sig.offset ?? 0;
    if (matchesSignature(bytes, sig.bytes, offset)) {
      // Special case: WebP needs additional check at offset 8
      if (sig.type === 'WebP') {
        const webpMagic = [0x57, 0x45, 0x42, 0x50]; // "WEBP"
        if (!matchesSignature(bytes, webpMagic, 8)) {
          // RIFF container but not WebP — could be AVI or WAV
          return { valid: true, detectedType: 'RIFF (non-WebP)' };
        }
      }

      return { valid: true, detectedType: sig.type };
    }
  }

  // Unknown signature — if the declared MIME type is an image or document,
  // reject the file because the magic bytes don't match any known safe format.
  // This prevents disguised executables from bypassing type checks.
  const declaredType = file.type.toLowerCase();
  const isImageMime = declaredType.startsWith('image/');
  const isDocMime = declaredType === 'application/pdf' ||
    declaredType.startsWith('application/msword') ||
    declaredType.startsWith('application/vnd.openxmlformats') ||
    declaredType.startsWith('application/vnd.ms-');

  if (isImageMime || isDocMime) {
    return {
      valid: false,
      detectedType: `unknown (declared ${declaredType})`,
      blocked: true,
    };
  }

  // For non-image/non-doc types (code files, text, etc.), unknown signatures are acceptable
  return { valid: true, detectedType: 'unknown' };
}

/**
 * Check if the byte array matches the signature at the given offset.
 */
function matchesSignature(
  data: Uint8Array,
  signature: number[],
  offset: number,
): boolean {
  if (data.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (data[offset + i] !== signature[i]) return false;
  }
  return true;
}
