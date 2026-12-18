// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-98 -- both halves -- plus the P3-176 salt-lifetime decision.
//
// (1) resetAllStores() purged 'rigrun-' and 'rigrun:'. The app writes THREE
//     prefixes: settings-backend-tab.tsx and src/app/onboarding.tsx both write
//     localStorage['rigrun_<key>'], one of which is
//     'rigrun_backend_bearer_token'. So the plaintext-mirrored bearer token
//     survived explicit logout, 401 force-logout and "Sign out everywhere",
//     under a doc comment reading "After this call, no CUI data should remain
//     in memory or on disk."
//
// (2) electron/main/index.ts ran Sentry.init with
//     `dsn: process.env.SENTRY_DSN || ''` at LAUNCH, so one environment
//     variable turned crash reporting on in an already-shipped, already-signed
//     binary -- no consent prompt, and no UI anywhere to turn it off. The
//     Privacy FAQ and the About panel both state unconditionally that nothing
//     is reported.
//
// The prefix half is driven through the real resetAllStores() against the real
// localStorage. The source scan below is the part that keeps it fixed. The
// Sentry half is a source assertion by necessity: the defect is a module-level
// side effect at import time, which a runtime test cannot observe without
// performing it.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resetAllStores } from '@/lib/store-registry';
import { SECURE_STORAGE_SALT_KEY } from '@/lib/secure-storage';

// apps/desktop/src/lib/__tests__ -> rigrun-desktop
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('P0-98 (1): logout clears every prefix the app writes', () => {
  it('wipes the plaintext-mirrored bearer token', () => {
    localStorage.setItem('rigrun_backend_bearer_token', 'rr_live_secret');

    resetAllStores();

    expect(localStorage.getItem('rigrun_backend_bearer_token')).toBeNull();
  });

  it('wipes the other secret and the usage counters under that prefix', () => {
    localStorage.setItem('rigrun_openrouter_api_key', 'sk-or-secret');
    localStorage.setItem('rigrun_analytics', '{"appOpenCount":9}');
    localStorage.setItem('rigrun_analytics_opt_in', 'true');
    localStorage.setItem('rigrun_model_preference', 'gemma4:e4b');

    resetAllStores();

    expect(localStorage.getItem('rigrun_openrouter_api_key')).toBeNull();
    expect(localStorage.getItem('rigrun_analytics')).toBeNull();
    expect(localStorage.getItem('rigrun_analytics_opt_in')).toBeNull();
    expect(localStorage.getItem('rigrun_model_preference')).toBeNull();
  });

  it('still wipes the two prefixes it always did', () => {
    localStorage.setItem('rigrun:privacy:defaultClassification', '"CUI"');
    localStorage.setItem('rigrun-legacy-thing', 'x');

    resetAllStores();

    expect(localStorage.getItem('rigrun:privacy:defaultClassification')).toBeNull();
    expect(localStorage.getItem('rigrun-legacy-thing')).toBeNull();
  });

  it('keeps the device configuration that a 401 force-logout must not destroy', () => {
    // Wiping these would leave a remote-backend install pointed at nothing and
    // replay first-run setup on every token expiry.
    localStorage.setItem('rigrun_backend_url', 'https://rig.example.mil');
    localStorage.setItem('rigrun_backend_mode', 'remote');
    localStorage.setItem('rigrun_onboarding_completed', 'true');

    resetAllStores();

    expect(localStorage.getItem('rigrun_backend_url')).toBe('https://rig.example.mil');
    expect(localStorage.getItem('rigrun_backend_mode')).toBe('remote');
    expect(localStorage.getItem('rigrun_onboarding_completed')).toBe('true');
  });
});

describe('P0-98 (1): no rigrun_ key escapes the wipe unnoticed', () => {
  // Read out of the module under test so the two cannot drift. Only the
  // LOGOUT_RETAINED_KEYS array itself -- the surrounding prose names
  // 'rigrun_backend_bearer_token' as the key that used to survive, and a
  // whole-file scan would read that as a retention.
  const registry = fs.readFileSync(
    path.join(ROOT, 'apps/desktop/src/lib/store-registry.ts'),
    'utf8',
  );
  const arrayBlock = /const LOGOUT_RETAINED_KEYS = \[([\s\S]*?)\];/.exec(registry);
  if (!arrayBlock) throw new Error('LOGOUT_RETAINED_KEYS not found in store-registry.ts');
  const retained = new Set(
    [...arrayBlock[1].matchAll(/'(rigrun_[a-z0-9_]+)'/g)].map((m) => m[1]),
  );

  /** Every `rigrun_<key>` literal a source file writes or reads. */
  function keysInSource(): { key: string; file: string }[] {
    const out: { key: string; file: string }[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '__tests__') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) {
          const src = fs.readFileSync(p, 'utf8');
          for (const m of src.matchAll(/(rigrun_[a-z0-9_]+)/g)) {
            out.push({ key: m[1], file: path.relative(ROOT, p).split(path.sep).join('/') });
          }
        }
      }
    };
    walk(path.join(ROOT, 'apps/desktop/src'));
    walk(path.join(ROOT, 'src'));
    return out;
  }

  it('every rigrun_ key in the source is either purged or listed with a reason', () => {
    // The purge is by prefix, so anything NOT retained is wiped. This
    // enumeration is what makes an addition visible: a new retained key fails
    // here, and the person adding it has to state the reason twice.
    const found = keysInSource();
    expect(found.length).toBeGreaterThan(0);

    const escaping = found.filter((f) => retained.has(f.key));
    const names = [...new Set(escaping.map((f) => f.key))].sort();

    expect(
      names,
      'These keys survive logout. Each one has to be device configuration whose ' +
        'loss strands a user -- never a credential, never user content. If a new ' +
        'entry appears here, justify it in LOGOUT_RETAINED_KEYS or delete it.',
    ).toEqual([
      'rigrun_backend_mode',
      'rigrun_backend_url',
      'rigrun_cert_pins',
      'rigrun_component_ollama_enabled',
      'rigrun_component_pyros_enabled',
      'rigrun_component_server_enabled',
      'rigrun_onboarding_completed',
      'rigrun_rolling_memory_mode',
      'rigrun_rolling_memory_url',
    ]);
  });

  it('the bearer token is not on the retained list', () => {
    expect(retained.has('rigrun_backend_bearer_token')).toBe(false);
  });
});

describe('P3-176: the KDF salt does not outlive the data it protected', () => {
  it('goes with the ciphertext on logout, so nothing is orphaned and nothing lingers', () => {
    localStorage.setItem(SECURE_STORAGE_SALT_KEY, 'c2FsdA==');
    localStorage.setItem('rigrun:secure:sidebar:searchHistory', 'ciphertext');

    resetAllStores();

    // Both, or neither. A salt kept past its ciphertext is a stable
    // per-install value surviving a wipe while protecting nothing; a salt moved
    // outside the purged prefixes would manufacture exactly the defect P0-98 is
    // about. See the note on resetAllStores.
    expect(localStorage.getItem(SECURE_STORAGE_SALT_KEY)).toBeNull();
    expect(localStorage.getItem('rigrun:secure:sidebar:searchHistory')).toBeNull();
  });
});

describe('P0-98 (2): crash reporting is not one environment variable from live', () => {
  const main = fs.readFileSync(path.join(ROOT, 'electron/main/index.ts'), 'utf8');
  const code = main
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
    .join('\n');

  it('the main process does not read a crash-reporting DSN from the environment', () => {
    expect(code).not.toContain('process.env.SENTRY_DSN');
  });

  it('the main process does not initialise a crash reporter at all', () => {
    expect(code).not.toMatch(/Sentry\s*\.\s*init\s*\(/);
    expect(code).not.toMatch(/@sentry\//);
  });
});
