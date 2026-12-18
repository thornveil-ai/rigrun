// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-116 — "Its settings filter also misses `rigrun-` and `rigrun_`
 * keys entirely."
 *
 * Two claims are tested, and the second is the one that made this row sharp:
 * the obvious fix (widen the prefix) is itself a disclosure, because
 * `rigrun_backend_bearer_token` and the IL5 secure-storage records live under
 * exactly the prefixes being widened to. An export that "contains what it says"
 * must not also contain the user's credentials.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { collectLocalSettings, isCredentialKey, SECURE_KEY_PREFIX } from '../export-utils';

describe('collectLocalSettings', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('collects settings under all three prefixes the app actually writes', () => {
    localStorage.setItem('rigrun:appearance:chatWidth', '"wide"');
    localStorage.setItem('rigrun-theme', '"dark"');
    localStorage.setItem('rigrun_backend_mode', '"local"');

    const settings = collectLocalSettings();

    // The colon form always worked. These two are what P3-116 found missing:
    // the panel claims to export "settings" and silently omitted them.
    expect(Object.keys(settings)).toContain('rigrun:appearance:chatWidth');
    expect(Object.keys(settings)).toContain('rigrun-theme');
    expect(Object.keys(settings)).toContain('rigrun_backend_mode');
  });

  it('never exports a credential, under any prefix', () => {
    localStorage.setItem('rigrun_backend_bearer_token', '"eyJhbGciOi-REAL-TOKEN"');
    localStorage.setItem(`${SECURE_KEY_PREFIX}kdf-salt`, 'c2FsdA==');
    localStorage.setItem('rigrun-il5-secure-storage-v1', 'ciphertext');
    localStorage.setItem('rigrun:someApiKey', '"sk-REAL-KEY"');
    localStorage.setItem('rigrun-theme', '"dark"');

    const settings = collectLocalSettings();
    const serialised = JSON.stringify(settings);

    for (const forbidden of [
      'rigrun_backend_bearer_token',
      `${SECURE_KEY_PREFIX}kdf-salt`,
      'rigrun-il5-secure-storage-v1',
      'rigrun:someApiKey',
    ]) {
      expect(Object.keys(settings)).not.toContain(forbidden);
    }
    // And not merely absent as a KEY -- the values must not appear anywhere in
    // the archive.
    expect(serialised).not.toContain('REAL-TOKEN');
    expect(serialised).not.toContain('REAL-KEY');
    expect(serialised).not.toContain('ciphertext');

    // The ordinary setting still made it: the credential filter must not have
    // been achieved by exporting nothing.
    expect(Object.keys(settings)).toContain('rigrun-theme');
  });

  it('ignores keys that are not RigRun settings at all', () => {
    localStorage.setItem('some-other-app', '"value"');
    expect(Object.keys(collectLocalSettings())).not.toContain('some-other-app');
  });

  it('classifies credential-shaped key names', () => {
    for (const key of [
      'rigrun_backend_bearer_token',
      'rigrun:secure:kdf-salt',
      'rigrun-Api_Key',
      'rigrun_user_PASSWORD',
      'rigrun:privateKey',
    ]) {
      expect(isCredentialKey(key)).toBe(true);
    }
    for (const key of ['rigrun-theme', 'rigrun:appearance:chatWidth', 'rigrun_backend_mode']) {
      expect(isCredentialKey(key)).toBe(false);
    }
  });
});
