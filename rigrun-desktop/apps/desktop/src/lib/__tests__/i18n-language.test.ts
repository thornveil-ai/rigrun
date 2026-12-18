// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-5 — the language preference, and the promise the picker makes.
//
// The picker is generated from SUPPORTED_LANGUAGES, so an entry in that array
// with no resource bundle behind it is a control that appears to work, changes
// the text direction, and leaves every string in English. That is the same
// shape of defect as the unwired scaffold this item is about, one level down,
// so it is asserted rather than assumed.
//
// The rendering half of the pipeline is in
// features/sidebar/__tests__/i18n-wiring.test.tsx, and it deliberately does NOT
// import this module — see the header there.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import i18n, {
  DEFAULT_LANGUAGE,
  I18N_NAMESPACES,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  isSupportedLanguage,
  storedLanguage,
} from '../i18n';

beforeEach(() => {
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
});
afterEach(() => {
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
});

describe('storedLanguage', () => {
  it('defaults to English when nothing is stored', () => {
    expect(storedLanguage()).toBe(DEFAULT_LANGUAGE);
  });

  it('reads back a stored, offered language', () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en');
    expect(storedLanguage()).toBe('en');
  });

  it('ignores a stored language this build has stopped offering', () => {
    // 16 Nov 2026: English only for now. A machine that chose Arabic on an
    // earlier build still has 'ar' stored. Honouring it would open the product
    // in a language with no control left on screen to change it back.
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'ar');
    expect(storedLanguage()).toBe(DEFAULT_LANGUAGE);
    expect(isSupportedLanguage('ar')).toBe(false);
    // The choice is ignored, not erased: it applies again when Arabic returns.
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ar');
  });

  it('ignores a stored value this build does not ship', () => {
    // A preference left by a build with more languages, or a hand-edited value.
    // Honouring it would set i18next to a language with no resources: English
    // text under the wrong `dir`, which is worse than either alternative.
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'fr');
    expect(storedLanguage()).toBe(DEFAULT_LANGUAGE);
    expect(isSupportedLanguage('fr')).toBe(false);
  });
});

describe('SUPPORTED_LANGUAGES', () => {
  it('offers English only for now', () => {
    // The owner's decision, 16 Nov 2026. This is the assertion to change, with
    // OFFERED_LANGUAGE_CODES in lib/i18n.ts, on the day Arabic is offered again.
    expect(SUPPORTED_LANGUAGES.map((l) => l.code)).toEqual(['en']);
  });

  it('keeps the Arabic bundle registered while it is not offered', () => {
    // Switched off is not deleted. Tests that render Arabic directly (p3-1010
    // for one) need the bundle, and a complete, registered bundle is what makes
    // offering it again a one-line change.
    for (const ns of I18N_NAMESPACES) {
      expect(i18n.hasResourceBundle('ar', ns), `ar/${ns}`).toBe(true);
    }
  });

  it('ships every namespace for every language the picker offers', () => {
    for (const l of SUPPORTED_LANGUAGES) {
      for (const ns of I18N_NAMESPACES) {
        expect(i18n.hasResourceBundle(l.code, ns), `${l.code}/${ns}`).toBe(true);
      }
    }
  });

  it('includes the default language, and declares a direction for each', () => {
    expect(SUPPORTED_LANGUAGES.some((l) => l.code === DEFAULT_LANGUAGE)).toBe(true);
    for (const l of SUPPORTED_LANGUAGES) {
      expect(['ltr', 'rtl']).toContain(l.dir);
      expect(l.nativeName.length).toBeGreaterThan(0);
    }
  });
});
