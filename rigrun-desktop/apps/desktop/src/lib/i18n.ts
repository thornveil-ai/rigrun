// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

// ---------------------------------------------------------------------------
// English locale resources
// ---------------------------------------------------------------------------

import enCommon from '@/locales/en/common.json';
import enChat from '@/locales/en/chat.json';
import enSidebar from '@/locales/en/sidebar.json';
import enSettings from '@/locales/en/settings.json';
import enOnboarding from '@/locales/en/onboarding.json';
import enDiscovery from '@/locales/en/discovery.json';

// ---------------------------------------------------------------------------
// Arabic locale resources
// ---------------------------------------------------------------------------

import arCommon from '@/locales/ar/common.json';
import arChat from '@/locales/ar/chat.json';
import arSidebar from '@/locales/ar/sidebar.json';
import arSettings from '@/locales/ar/settings.json';
import arOnboarding from '@/locales/ar/onboarding.json';
import arDiscovery from '@/locales/ar/discovery.json';

/**
 * The languages this build actually ships translations for.
 *
 * Two, and both are complete.
 *
 * `nativeName` is deliberately NOT translated. A person looking for their own
 * language in a list they cannot currently read needs to see it spelled the way
 * they spell it, not the way the current language spells it.
 */
const BUNDLED_LANGUAGES = [
  { code: 'en', nativeName: 'English', dir: 'ltr' },
  { code: 'ar', nativeName: 'العربية', dir: 'rtl' },
] as const;

type BundledLanguage = (typeof BUNDLED_LANGUAGES)[number];

export type LanguageCode = BundledLanguage['code'];

/**
 * The languages this build OFFERS. English only for now (owner's decision,
 * 16 Nov 2026).
 *
 * Arabic is switched off, not deleted. Its bundle is complete, it is still
 * registered with i18next below, and the i18n gate still holds it in step with
 * English, so bringing it back is one edit: add 'ar' to this list.
 *
 * Until then nothing in the product can select it. The picker is generated
 * from SUPPORTED_LANGUAGES and draws nothing when there is no choice to make,
 * and storedLanguage() ignores a stored language that is not offered. A
 * machine that chose Arabic on an earlier build opens in English,
 * left-to-right; its stored choice is left alone and applies again when Arabic
 * is offered again.
 */
const OFFERED_LANGUAGE_CODES: readonly LanguageCode[] = ['en'];

function isOffered(language: BundledLanguage): boolean {
  return OFFERED_LANGUAGE_CODES.includes(language.code);
}

/**
 * What the picker lists and what `storedLanguage()` honours.
 *
 * Filtered from the bundled list on purpose. A list longer than the resources
 * under `locales/` would put a language in the picker that falls back to
 * English the moment it is chosen, which is the same class of defect as an i18n
 * scaffold with no callers: a control that looks like it works.
 */
export const SUPPORTED_LANGUAGES: readonly BundledLanguage[] = BUNDLED_LANGUAGES.filter(isOffered);

export const DEFAULT_LANGUAGE: LanguageCode = 'en';

/** Namespaces, in one place, so the gate and the runtime cannot disagree. */
export const I18N_NAMESPACES = [
  'common',
  'chat',
  'sidebar',
  'settings',
  'onboarding',
  // Wave 35.5D. The discovery ledger is one component rendered in two places
  // (Settings > Discovery and the onboarding Ready step), so its strings live
  // in their own namespace rather than being split across `settings` and
  // `onboarding` -- a shared component whose copy lives in two files is how
  // the two copies drift.
  'discovery',
] as const;

/**
 * Where the chosen language is persisted.
 *
 * Same `rigrun:` prefix and same plain-localStorage mechanism as every other
 * appearance preference (`rigrun:font`, `rigrun:chat-width`) — a language that
 * survives a restart via a different mechanism than the theme does is a second
 * preference system, and this repo already has two of several things.
 */
export const LANGUAGE_STORAGE_KEY = 'rigrun:i18n:language';

export function isSupportedLanguage(value: unknown): value is LanguageCode {
  return SUPPORTED_LANGUAGES.some((l) => l.code === value);
}

/** The language stored on this machine, or the default. Safe outside a browser. */
export function storedLanguage(): LanguageCode {
  if (typeof localStorage === 'undefined') return DEFAULT_LANGUAGE;
  try {
    const raw = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return isSupportedLanguage(raw) ? raw : DEFAULT_LANGUAGE;
  } catch {
    return DEFAULT_LANGUAGE;
  }
}

// ---------------------------------------------------------------------------
// i18next initialization
//
// Bundled resources (not lazy-loaded) for reliable offline/airgapped usage.
// Namespaces: common, chat, sidebar, settings.
// Default and fallback language: English (en).
//
// `lng` is DEFAULT_LANGUAGE here and not storedLanguage(): this module is
// evaluated during the static prerender as well as in the browser, and a first
// client render that disagrees with the server's HTML is a hydration mismatch.
// I18nProvider switches to the stored language in an effect, after hydration.
// ---------------------------------------------------------------------------

i18n.use(initReactI18next).init({
  resources: {
    en: {
      common: enCommon,
      chat: enChat,
      sidebar: enSidebar,
      settings: enSettings,
      onboarding: enOnboarding,
      discovery: enDiscovery,
    },
    ar: {
      common: arCommon,
      chat: arChat,
      sidebar: arSidebar,
      settings: arSettings,
      onboarding: arOnboarding,
      discovery: arDiscovery,
    },
  },
  lng: DEFAULT_LANGUAGE,
  fallbackLng: DEFAULT_LANGUAGE,
  defaultNS: 'common',
  ns: [...I18N_NAMESPACES],
  interpolation: {
    escapeValue: false, // React already escapes by default
  },
  react: {
    useSuspense: false, // Resources are bundled, no need for suspense
  },
});

export default i18n;
