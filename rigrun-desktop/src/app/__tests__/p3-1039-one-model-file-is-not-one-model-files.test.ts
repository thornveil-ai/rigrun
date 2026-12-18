// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1039 -- the download confirmation's headline read
// "1 model files will be downloaded", 2026-09-15 dumb-user audit.
//
// WHY IT SURVIVED SO LONG, AND IT IS WRITTEN IN THE SOURCE ABOVE THE FIX. The
// interpolation variable is `n` and not `count` ON PURPOSE: i18next treats
// `count` as the plural selector and looks for `confirm.subtitle_one` /
// `_other`, neither of which existed, so the lookup fell back to the base key
// with a literal `{{n}}` still in it and the dialog read "{{n}} model files".
// Renaming to `n` fixed the interpolation and, in doing so, permanently
// removed the mechanism that would have pluralised the noun.
//
// WHY A SEPARATE KEY RATHER THAN A PLURAL SUFFIX. Arabic is a shipped locale
// here and has six plural categories, so `count` would owe eight keys across
// two files for a dialog that can only say "one" or "several". A translator
// writes each sentence whole instead, and both keys are ordinary keys the
// i18n gate can see.
//
// WHAT THIS FILE CHECKS: the strings themselves, in both shipped locales,
// through relative imports so the crossing between the two source roots is
// visible in the source rather than hidden behind '@/'.
//
// WHAT IT CANNOT SEE: which key the dialog picks. That lives inside
// onboarding.tsx's `DownloadConfirm`, which is not exported and whose only
// harness walks the whole six-step wizard at 30 s a case. The SELECTION is
// covered structurally at the end of this file, and that last case is a
// source read -- it proves a NAME, not a render, and it is here because the
// alternative was no coverage of the branch at all.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import enOnboarding from '../../../apps/desktop/src/locales/en/onboarding.json';
import arOnboarding from '../../../apps/desktop/src/locales/ar/onboarding.json';

const LOCALES: Array<[string, Record<string, string>]> = [
  ['en', enOnboarding as Record<string, string>],
  ['ar', arOnboarding as Record<string, string>],
];

const PLURAL_KEYS = ['confirm.subtitle', 'confirm.subtitleAtLeast'];
const SINGULAR_KEYS = ['confirm.subtitleOne', 'confirm.subtitleAtLeastOne'];

describe('the download confirmation can say "one" (P3-1039)', () => {
  it('both shipped locales define the singular of both sentences', () => {
    for (const [lng, bundle] of LOCALES) {
      for (const k of [...PLURAL_KEYS, ...SINGULAR_KEYS]) {
        expect(typeof bundle[k], `${lng}:${k}`).toBe('string');
        expect(bundle[k].length, `${lng}:${k}`).toBeGreaterThan(0);
      }
    }
  });

  it('a singular sentence interpolates no count, because it states one', () => {
    for (const [lng, bundle] of LOCALES) {
      for (const k of SINGULAR_KEYS) {
        // This is what makes the singular a sentence rather than the plural
        // with a different number in it: there is no number to get wrong.
        expect(bundle[k], `${lng}:${k}`).not.toContain('{{n}}');
        // The size still varies and still interpolates.
        expect(bundle[k], `${lng}:${k}`).toContain('{{size}}');
      }
    }
  });

  it('the plural sentence still takes its count, so nothing regressed for N>1', () => {
    for (const [lng, bundle] of LOCALES) {
      for (const k of PLURAL_KEYS) {
        expect(bundle[k], `${lng}:${k}`).toContain('{{n}}');
        expect(bundle[k], `${lng}:${k}`).toContain('{{size}}');
      }
    }
  });

  it('English no longer has a sentence that can render "1 model files"', () => {
    const en = enOnboarding as Record<string, string>;
    // The exact string the audit photographed, reconstructed from the key.
    expect(en['confirm.subtitle'].replace('{{n}}', '1')).toContain('1 model files');
    // ...and the key that is actually reached when there is one file does not
    // contain that noun phrase at all.
    for (const k of SINGULAR_KEYS) {
      expect(en[k]).not.toContain('model files');
      expect(en[k]).toContain('model file');
    }
  });

  it('the dialog selects the singular key when exactly one file is missing', () => {
    // A SOURCE READ, and it proves a name rather than a behaviour -- see the
    // header. What it can establish is that all four keys are reached from
    // four separate `t(` call sites (which is also what keeps them visible to
    // i18n-gate's extractor) and that the branch is on a count of one.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(here, '..', 'onboarding.tsx'), 'utf8');

    for (const k of [...PLURAL_KEYS, ...SINGULAR_KEYS]) {
      expect(src, k).toContain(`t('${k}'`);
    }
    expect(src).toContain("missing.length === 1\n            ? t('confirm.subtitleAtLeastOne'");
    expect(src).toContain("missing.length === 1\n            ? t('confirm.subtitleOne'");
  });
});
