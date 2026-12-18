// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useSyncExternalStore } from 'react';
import i18n, {
  DEFAULT_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  isSupportedLanguage,
  type LanguageCode,
} from '@/lib/i18n';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// LanguageSelector
//
// Settings -> General -> Appearance. The control that makes the translations
// reachable: before this existed, locales/ar/* was 325 keys of Arabic that no
// person using the application could cause to render.
//
// It carries its own heading rather than being labelled by its caller, so that
// adding it to settings-dialog.tsx adds no untranslated string to a file that
// has not been converted yet. Every string it renders comes from the `settings`
// namespace; the language NAMES deliberately do not - see SUPPORTED_LANGUAGES.
//
// 16 Nov 2026: the build offers English only for now (OFFERED_LANGUAGE_CODES in
// lib/i18n.ts). With one language there is nothing to pick, so this draws
// nothing. It comes back by itself when a second language is offered.
// ---------------------------------------------------------------------------

/**
 * The selected language is read from i18next, not from a `useState` copy.
 *
 * Two reasons, and the second is the interesting one:
 *
 *   - i18next is already the source of truth, and any other holder of "the
 *     current language" is a second one that can disagree with it. The provider
 *     changes the language on mount; a local mirror initialised from
 *     localStorage would be right by coincidence rather than by construction.
 *
 *   - `getServerSnapshot` is the hydration-safe way to say "the prerender said
 *     English". This app is a static export, so every page is built as `en`; a
 *     first client render reporting the stored language instead would be a
 *     hydration mismatch. The alternative shape - `useState(DEFAULT)` plus an
 *     effect that corrects it - is a `react-hooks/set-state-in-effect` error
 *     under this repo's eslint config, and it is that rule for a reason.
 */
function subscribe(onChange: () => void): () => void {
  i18n.on('languageChanged', onChange);
  return () => i18n.off('languageChanged', onChange);
}

function currentLanguage(): LanguageCode {
  return isSupportedLanguage(i18n.language) ? i18n.language : DEFAULT_LANGUAGE;
}

function serverLanguage(): LanguageCode {
  return DEFAULT_LANGUAGE;
}

export const LanguageSelector = React.memo(function LanguageSelector({
  className,
}: {
  /** The caller's spacing, added to the outer block. Unused when nothing is drawn. */
  className?: string;
}) {
  const { t } = useTranslation('settings');
  const language = useSyncExternalStore(subscribe, currentLanguage, serverLanguage);

  const handleSelect = useCallback((code: LanguageCode) => {
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, code);
    } catch {
      // A locked-down profile can refuse localStorage. Losing the preference
      // across restarts is survivable; refusing to change language is not, so
      // the failure is swallowed and the change below still happens.
    }
    void i18n.changeLanguage(code);
  }, []);

  // One language is no choice, and a picker with a single button is a control
  // that does nothing. Callers pass their spacing in as `className` instead of
  // wrapping this, so that nothing drawn means nothing left behind.
  if (SUPPORTED_LANGUAGES.length < 2) return null;

  return (
    <div
      className={className ? `flex flex-col gap-2 ${className}` : 'flex flex-col gap-2'}
      style={{ borderTop: '1px solid var(--c-border)', paddingTop: 12 }}
    >
      <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
        {t('appearance.language')}
      </span>
      <span className="text-[11px] leading-snug" style={{ color: 'var(--c-text-secondary)' }}>
        {t('appearance.languageDescription')}
      </span>
      <div className="flex flex-wrap gap-2" role="group" aria-label={t('appearance.language')}>
        {SUPPORTED_LANGUAGES.map((l) => (
          <button
            key={l.code}
            type="button"
            data-testid={`language-option-${l.code}`}
            className="rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: 'var(--c-bg-surface)',
              border:
                language === l.code ? '2px solid var(--c-accent)' : '2px solid var(--c-bg-hover)',
              color: language === l.code ? 'var(--c-accent)' : 'var(--c-text-primary)',
            }}
            aria-pressed={language === l.code}
            onClick={() => handleSelect(l.code)}
          >
            <span dir={l.dir}>{l.nativeName}</span>
          </button>
        ))}
      </div>
    </div>
  );
});
