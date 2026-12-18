// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// file-validation
//
// Client-side file validation for attachments. Checks allowed types,
// blocked extensions, per-category size limits, max attachment count,
// max total size, and magic byte signatures before upload.
//
// CHAT-C01 FIX: Added verifyFileSignature integration to detect
// executables disguised as images/documents.
// ---------------------------------------------------------------------------

import { verifyFileSignature } from '@rigrun/shared/sanitize';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// FINISH.md P3-72 (4). This list and the magic-byte gate in
// packages/shared/src/sanitize.ts disagreed about six types. A file whose
// type appears here is ADVERTISED as allowed -- it is what the file picker
// offers and what the error message measures against -- and then
// verifyFileSignature rejected it anyway. Advertised and then refused is
// worse than never offered, because the user has no way to tell a product
// decision from a bug.
//
// BMP and TIFF are fixed by teaching the gate their signatures; they stay.
//
// SVG is REMOVED. It has no magic number -- it is XML, and the gate's
// fallthrough rejects any image/* it cannot identify -- and an SVG is a
// script-bearing document, so the honest options were "teach the gate to
// accept unverifiable script-bearing images" or "stop advertising it". The
// second is the safe one, and it matches what the product already did in
// practice on every upload. Same reasoning as the HEIC/HEIF note below: a
// format the pipeline will not take does not belong on the list.
export const ALLOWED_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/tiff',
  // HEIC/HEIF omitted: backend image decoder does not support these formats
  // SVG omitted: see the P3-72 note above — no magic number, script-bearing.
] as const;

// FINISH.md P3-72 (4). The three LEGACY Office types are REMOVED:
//   application/msword            (.doc)
//   application/vnd.ms-excel      (.xls)
//   application/vnd.ms-powerpoint (.ppt)
//
// All three are OLE compound files, whose first four bytes are
// D0 CF 11 E0 -- byte-for-byte identical to an MSI installer, which is on
// BLOCKED_SIGNATURES for good reason. Telling them apart needs the CFB root
// directory CLSID, not a 16-byte header read, so the gate cannot do it and
// rejected all three with the message "detected executable format (MSI/OLE).
// Disguised executables are not allowed." -- alarming, wrong, and unfixable
// by the user.
//
// The choice was to advertise a type that is always refused, weaken a rule
// that blocks installers, or stop advertising it. The modern ZIP-based
// formats (.docx/.xlsx/.pptx) remain and are verified properly.
export const ALLOWED_DOCUMENT_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
  'application/xml',
  'text/xml',
] as const;

export const ALLOWED_CODE_EXTENSIONS = [
  '.jsx', '.ts', '.tsx', '.py', '.rb', '.go', '.rs',
  '.java', '.kt', '.swift', '.c', '.cpp', '.h', '.hpp',
  '.cs', '.php', '.vue', '.svelte', '.html', '.css', '.scss',
  '.less', '.sass', '.sql', '.sh', '.bash', '.zsh', '.fish',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env',
  '.dockerfile', '.makefile', '.cmake', '.gradle',
  '.lua', '.r', '.m', '.scala', '.clj', '.ex', '.exs',
  '.zig', '.nim', '.dart', '.tf', '.hcl',
] as const;

export const BLOCKED_EXTENSIONS = [
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.pif',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.ps1', '.psm1', '.psd1',
  '.dll', '.sys', '.drv',
  '.iso', '.img', '.dmg',
  '.app', '.deb', '.rpm', '.snap',
] as const;

/** Size limits per category in bytes. */
export const SIZE_LIMITS = {
  image: 25 * 1024 * 1024,       // 25 MB
  document: 50 * 1024 * 1024,    // 50 MB
  code: 5 * 1024 * 1024,         // 5 MB
  other: 100 * 1024 * 1024,      // 100 MB
} as const;

export const MAX_ATTACHMENTS = 10;
export const MAX_TOTAL_SIZE = 100 * 1024 * 1024; // 100 MB

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getExtension(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx === -1) return '';
  return filename.slice(dotIdx).toLowerCase();
}

function isImageType(mime: string): boolean {
  return (ALLOWED_IMAGE_TYPES as readonly string[]).includes(mime);
}

function isDocumentType(mime: string): boolean {
  return (ALLOWED_DOCUMENT_TYPES as readonly string[]).includes(mime);
}

/**
 * Office extensions accepted even when browsers report empty or generic MIME
 * types.
 *
 * FINISH.md P3-72 (4), and 36C's rule about the SECOND list. Removing the
 * legacy Office MIME types from ALLOWED_DOCUMENT_TYPES above would have been
 * inert on its own: validateFile accepts a file if EITHER the MIME type or
 * the extension is allowed, so '.doc' here kept admitting exactly the files
 * the gate then refused. The disagreement had two doors and closing one
 * changes nothing.
 *
 * '.doc', '.xls' and '.ppt' are therefore removed here too.
 */
const ALLOWED_DOCUMENT_EXTENSIONS = [
  '.pdf', '.docx', '.xlsx', '.pptx',
  '.csv', '.md', '.txt', '.json', '.xml',
] as const;

function isDocumentExtension(ext: string): boolean {
  return (ALLOWED_DOCUMENT_EXTENSIONS as readonly string[]).includes(ext);
}

function isCodeExtension(ext: string): boolean {
  return (ALLOWED_CODE_EXTENSIONS as readonly string[]).includes(ext);
}

function isBlockedExtension(ext: string): boolean {
  return (BLOCKED_EXTENSIONS as readonly string[]).includes(ext);
}

function getSizeLimit(file: File): number {
  if (isImageType(file.type)) return SIZE_LIMITS.image;
  if (isDocumentType(file.type)) return SIZE_LIMITS.document;
  const ext = getExtension(file.name);
  if (isCodeExtension(ext)) return SIZE_LIMITS.code;
  return SIZE_LIMITS.other;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface FileValidationResult {
  valid: boolean;
  error?: string;
}

export interface BatchValidationResult {
  valid: File[];
  rejected: { file: File; reason: string }[];
}

/**
 * CHAT-C01 FIX: Async file validation that includes magic byte verification.
 * Reads the first 16 bytes of the file to detect executables disguised
 * as images or documents. Call this BEFORE accepting/uploading the file.
 */
export async function validateFileWithSignature(
  file: File,
): Promise<FileValidationResult> {
  // Run synchronous checks first
  const syncResult = validateFile(file);
  if (!syncResult.valid) return syncResult;

  // Verify magic bytes match declared type
  try {
    const sigResult = await verifyFileSignature(file);
    if (!sigResult.valid) {
      return {
        valid: false,
        error: `File blocked: detected executable format (${sigResult.detectedType}). Disguised executables are not allowed.`,
      };
    }
  } catch {
    // If we can't read the file header, reject it for safety
    return {
      valid: false,
      error: 'Unable to verify file signature. File rejected for security.',
    };
  }

  return { valid: true };
}

/**
 * Validate a single file for type, extension, and size.
 */
export function validateFile(file: File): FileValidationResult {
  const ext = getExtension(file.name);

  // Blocked extension check
  if (isBlockedExtension(ext)) {
    return {
      valid: false,
      error: `File type "${ext}" is not allowed for security reasons.`,
    };
  }

  // Explicit text MIME types allowed beyond what's already in ALLOWED_DOCUMENT_TYPES.
  const ALLOWED_TEXT_TYPES: readonly string[] = [
    'text/plain',
    'text/csv',
    'text/markdown',
    'text/yaml',
    'text/xml',
  ];

  // Type / extension allowlist check
  const isAllowed =
    isImageType(file.type) ||
    isDocumentType(file.type) ||
    isDocumentExtension(ext) ||
    isCodeExtension(ext) ||
    ALLOWED_TEXT_TYPES.includes(file.type);

  if (!isAllowed) {
    return {
      valid: false,
      error: `File type "${file.type || ext || 'unknown'}" is not supported.`,
    };
  }

  // Size check
  const limit = getSizeLimit(file);
  if (file.size > limit) {
    return {
      valid: false,
      error: `File is too large (${formatBytes(file.size)}). Maximum for this type is ${formatBytes(limit)}.`,
    };
  }

  if (file.size === 0) {
    return { valid: false, error: 'File is empty.' };
  }

  return { valid: true };
}

/**
 * Validate a batch of files against count and total size constraints,
 * plus individual file validation (synchronous checks only).
 */
export function validateAttachments(
  files: File[],
  existingCount: number,
): BatchValidationResult {
  const valid: File[] = [];
  const rejected: { file: File; reason: string }[] = [];

  let runningCount = existingCount;
  let runningSize = 0;

  for (const file of files) {
    // Count check
    if (runningCount >= MAX_ATTACHMENTS) {
      rejected.push({
        file,
        reason: `Maximum of ${MAX_ATTACHMENTS} attachments per message.`,
      });
      continue;
    }

    // Individual validation
    const result = validateFile(file);
    if (!result.valid) {
      rejected.push({ file, reason: result.error! });
      continue;
    }

    // Total size check
    if (runningSize + file.size > MAX_TOTAL_SIZE) {
      rejected.push({
        file,
        reason: `Total attachment size would exceed ${formatBytes(MAX_TOTAL_SIZE)}.`,
      });
      continue;
    }

    valid.push(file);
    runningCount += 1;
    runningSize += file.size;
  }

  return { valid, rejected };
}

/**
 * CHAT-C01 FIX: Async batch validation that includes magic byte signature
 * verification for each file. Use this instead of validateAttachments()
 * when possible to catch disguised executables.
 */
export async function validateAttachmentsWithSignatures(
  files: File[],
  existingCount: number,
): Promise<BatchValidationResult> {
  // First pass: synchronous validation
  const syncResult = validateAttachments(files, existingCount);

  // Second pass: async signature verification on valid files
  const finalValid: File[] = [];
  const finalRejected = [...syncResult.rejected];

  for (const file of syncResult.valid) {
    const sigResult = await validateFileWithSignature(file);
    if (sigResult.valid) {
      finalValid.push(file);
    } else {
      finalRejected.push({ file, reason: sigResult.error! });
    }
  }

  return { valid: finalValid, rejected: finalRejected };
}
