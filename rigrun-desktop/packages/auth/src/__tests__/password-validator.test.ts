// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { validatePassword } from '../password-validator';

describe('validatePassword', () => {
  it('accepts a strong password', () => {
    const result = validatePassword('Tr0ub4dor&3!Xz');
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('rejects passwords shorter than 12 chars', () => {
    const result = validatePassword('Short1!');
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('12'))).toBe(true);
  });

  it('rejects passwords longer than 128 chars', () => {
    const result = validatePassword('A1!' + 'a'.repeat(130));
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('128'))).toBe(true);
  });

  it('rejects passwords that match the username', () => {
    const result = validatePassword('testuser123!A', 'testuser123!A');
    expect(result.valid).toBe(false);
  });

  it('rejects passwords with 4+ consecutive identical chars', () => {
    const result = validatePassword('AAAAbcde1234!X');
    expect(result.valid).toBe(false);
  });

  it('rejects passwords missing enough complexity categories', () => {
    // only lowercase + digits — missing uppercase and special
    const result = validatePassword('abcdefgh1234');
    expect(result.valid).toBe(false);
  });

  it('accepts password with exactly 3 complexity categories', () => {
    // uppercase + lowercase + digit (no special)
    const result = validatePassword('AbcdefghiJ1234');
    expect(result.valid).toBe(true);
  });
});
