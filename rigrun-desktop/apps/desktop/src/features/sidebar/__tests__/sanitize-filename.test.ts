// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { sanitizeFilename } from '../export-utils';

describe('sanitizeFilename', () => {
  it('keeps ordinary titles readable', () => {
    expect(sanitizeFilename('Quicksort notes')).toBe('quicksort_notes');
  });

  it('strips characters that are illegal in filenames', () => {
    expect(sanitizeFilename('a/b\c:d*e?f')).not.toMatch(/[/\:*?]/);
  });

  // SIDE-M08. A title made entirely of stripped characters produced an empty
  // string, so the export saved as ".md" — or as "___.md" for a title of
  // punctuation and spaces. Any non-Latin title hit this too.
  it('falls back rather than producing an empty filename', () => {
    for (const title of ['???', '***', '!!!', '   ', '/////']) {
      const got = sanitizeFilename(title);
      expect(got, `title ${JSON.stringify(title)}`).toBe('conversation_export');
    }
  });

  it('falls back for a title with no Latin characters at all', () => {
    // Would otherwise save as ".md" and look like a corrupt export.
    expect(sanitizeFilename('会議のメモ')).toBe('conversation_export');
  });

  it('keeps a title that is only partly strippable', () => {
    expect(sanitizeFilename('notes!!!')).toBe('notes');
  });

  it('bounds the length', () => {
    expect(sanitizeFilename('a'.repeat(500)).length).toBeLessThanOrEqual(80);
  });
});
