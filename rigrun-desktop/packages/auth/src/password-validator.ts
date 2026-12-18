// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

export interface PasswordValidationResult {
  valid: boolean;
  errors: string[];
}

const MIN_LENGTH = 12;
const MAX_LENGTH = 128;
const REQUIRED_COMPLEXITY = 3; // Need 3 out of 4 categories
const MAX_REPEATING = 3; // No 4+ consecutive identical characters

/**
 * Client-side password validation matching server-side rules.
 *
 * Requirements:
 * - 12-128 characters
 * - At least 3 of 4 complexity categories (uppercase, lowercase, digit, special)
 * - No 4 or more consecutive repeating characters
 * - Must not equal the username
 */
export function validatePassword(
  password: string,
  username?: string,
): PasswordValidationResult {
  const errors: string[] = [];

  // Length check
  if (password.length < MIN_LENGTH) {
    errors.push(`Password must be at least ${MIN_LENGTH} characters long`);
  }
  if (password.length > MAX_LENGTH) {
    errors.push(`Password must not exceed ${MAX_LENGTH} characters`);
  }

  // Complexity check
  const categories = [
    { test: /[A-Z]/, label: 'uppercase letter' },
    { test: /[a-z]/, label: 'lowercase letter' },
    { test: /[0-9]/, label: 'digit' },
    { test: /[^A-Za-z0-9]/, label: 'special character' },
  ];

  const met = categories.filter((c) => c.test.test(password));
  if (met.length < REQUIRED_COMPLEXITY) {
    const missing = categories
      .filter((c) => !c.test.test(password))
      .map((c) => c.label);
    errors.push(
      `Password must contain at least ${REQUIRED_COMPLEXITY} of 4 character types. ` +
        `Missing: ${missing.join(', ')}`,
    );
  }

  // Repeating characters check
  const repeatingPattern = /(.)\1{3,}/;
  if (repeatingPattern.test(password)) {
    errors.push(
      `Password must not contain ${MAX_REPEATING + 1} or more consecutive repeating characters`,
    );
  }

  // Username equality check
  if (username && password.toLowerCase() === username.toLowerCase()) {
    errors.push('Password must not be the same as your username');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
