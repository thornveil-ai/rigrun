// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect } from 'react';
import i18n, { SUPPORTED_LANGUAGES, DEFAULT_LANGUAGE, storedLanguage } from '@/lib/i18n';

// ---------------------------------------------------------------------------
// I18nProvider
//
// Client component that initializes i18next (via side-effect import), restores
// the language chosen on this machine, and keeps the <html> element's `dir` and
// `lang` attributes in step with it. Arabic is RTL; English is LTR.
//
// Restoring the language HERE and not in i18n.ts is deliberate. This app is a
// static export that Electron loads from disk, so every page is prerendered as
// English. Choosing the stored language during module evaluation would make the
// first client render disagree with that HTML, which React reports as a
// hydration mismatch and recovers from by throwing the server tree away. An
// effect runs after hydration has succeeded, so the switch is a re-render
// rather than a mismatch.
// ---------------------------------------------------------------------------

const DIR_BY_LANGUAGE = new Map(SUPPORTED_LANGUAGES.map((l) => [l.code, l.dir] as const));

export const I18nProvider = React.memo(function I18nProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  useEffect(() => {
    function syncDirection() {
      const lang = i18n.language ?? DEFAULT_LANGUAGE;
      document.documentElement.dir = DIR_BY_LANGUAGE.get(lang as never) ?? 'ltr';
      document.documentElement.lang = lang;
    }

    // Restore the persisted choice before the first sync, so a returning
    // Arabic user gets one repaint into RTL rather than a flash of English
    // followed by a second flip.
    const stored = storedLanguage();
    if (stored !== i18n.language) {
      void i18n.changeLanguage(stored);
    }
    syncDirection();

    i18n.on('languageChanged', syncDirection);
    return () => {
      i18n.off('languageChanged', syncDirection);
    };
  }, []);

  return <>{children}</>;
});
