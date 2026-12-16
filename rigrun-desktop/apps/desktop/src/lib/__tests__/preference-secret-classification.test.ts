// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-129 — the classification, and the two ends that have to agree
// about it.
//
// `writePreference` refuses to put a CREDENTIAL in cleartext, and the list of
// which keys are credentials lives in the renderer. The main process has its
// own list -- `ALLOWED_PREF_KEYS` -- of which keys may be sealed at all. Those
// two lists are maintained by hand in different processes, and P3-162 is what
// happens when a hand-maintained pair drifts: `default_model` was written by a
// renderer that believed in it and rejected by an allowlist that did not, into
// an empty catch, for the life of the feature.
//
// A secret that is classified here but MISSING from ALLOWED_PREF_KEYS is the
// worst version of that drift, because the refusal it now produces is
// permanent: every write of that credential would fail for a reason no user can
// act on. So the pair is asserted rather than assumed.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SECRET_PREFERENCE_KEYS,
  isSecretPreference,
} from '../preference-store';

// apps/desktop/src/lib/__tests__ -> rigrun-desktop
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const PREFS_IPC = path.join(ROOT, 'electron/main/ipc/preferences.ts');

/**
 * The allowlist as the main process actually spells it, read from source.
 *
 * Read rather than imported: `electron/main/ipc/preferences.ts` imports
 * `electron`, which does not exist in jsdom, and a mock of it would let this
 * assert against a fiction. The literal text of the file is the thing both
 * processes are stuck with.
 */
function allowedPrefKeys(): Set<string> {
  const source = fs.readFileSync(PREFS_IPC, 'utf8');
  const start = source.indexOf('const ALLOWED_PREF_KEYS = new Set([');
  expect(start, 'ALLOWED_PREF_KEYS was renamed or moved').toBeGreaterThan(-1);
  const end = source.indexOf('])', start);
  const block = source.slice(start, end);
  return new Set([...block.matchAll(/'([^']+)'/g)].map((m) => m[1]));
}

describe('preference secret classification (P0-129)', () => {
  it('classifies exactly the two credentials the wizard collects', () => {
    // Spelled out rather than derived, so ADDING a key to the set is a
    // deliberate edit here as well as there. Widening what counts as a secret
    // is safe; narrowing it silently is the regression.
    expect([...SECRET_PREFERENCE_KEYS].sort()).toEqual([
      'backend_bearer_token',
      'openrouter_api_key',
    ]);
  });

  it('every classified secret is a key the main process will actually seal', () => {
    const allowed = allowedPrefKeys();
    const orphans = [...SECRET_PREFERENCE_KEYS].filter((k) => !allowed.has(k));
    expect(
      orphans,
      orphans.length === 0
        ? ''
        : `These keys are treated as credentials by the renderer but are not on ` +
            `ALLOWED_PREF_KEYS in electron/main/ipc/preferences.ts, so every write ` +
            `of them would be refused and the user would be told to unlock a ` +
            `keychain that is working fine:\n\n` +
            orphans.map((o) => `  ${o}`).join('\n'),
    ).toEqual([]);
  });

  it('does not classify a non-secret preference as a credential', () => {
    // A credential refuses rather than degrades, so misclassifying a plain
    // preference would turn a survivable keychain outage into a blocked wizard.
    for (const key of ['backend_url', 'backend_mode', 'default_model', 'model_preference']) {
      expect(isSecretPreference(key), `${key} must be allowed to degrade`).toBe(false);
    }
  });
});
