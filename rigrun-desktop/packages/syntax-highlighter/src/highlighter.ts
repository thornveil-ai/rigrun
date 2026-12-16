// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHighlighter, type Highlighter, type BundledLanguage } from 'shiki';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import { rigrunDark } from './themes/rigrun-dark';
import { rigrunLight } from './themes/rigrun-light';
import { CORE_LANGUAGES, resolveLanguage, isCoreLanguage } from './languages';

/**
 * Singleton Shiki highlighter instance. Lazily initialized on first use
 * with core languages and RigRun themes pre-loaded.
 */
let highlighterInstance: Highlighter | null = null;
let initPromise: Promise<Highlighter> | null = null;

/**
 * Set of languages that have been loaded into the highlighter.
 */
const loadedLanguages = new Set<string>();

/**
 * Get or create the singleton Shiki highlighter.
 *
 * On first call, initializes Shiki with:
 * - All CORE_LANGUAGES grammars
 * - rigrun-dark and rigrun-light themes
 *
 * Subsequent calls return the cached instance immediately.
 */
export async function getHighlighter(): Promise<Highlighter> {
  if (highlighterInstance) {
    return highlighterInstance;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = createHighlighter({
    themes: [rigrunDark, rigrunLight],
    langs: CORE_LANGUAGES as BundledLanguage[],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  }).then(
    (instance) => {
      highlighterInstance = instance;

      // Track core languages as loaded.
      for (const lang of CORE_LANGUAGES) {
        loadedLanguages.add(lang);
      }

      return instance;
    },
    (err) => {
      initPromise = null;
      throw err;
    },
  );

  return initPromise;
}

/**
 * Load an additional language grammar into the highlighter.
 *
 * If the language is already loaded or is a core language, this is a no-op.
 * For extended languages, loads the grammar on demand.
 *
 * @param lang - Language identifier to load.
 * @returns true if the language was successfully loaded, false otherwise.
 */
export async function ensureLanguageLoaded(lang: string): Promise<boolean> {
  const resolved = resolveLanguage(lang);

  if (resolved === 'text') return true;
  if (loadedLanguages.has(resolved)) return true;

  const hl = await getHighlighter();

  try {
    await hl.loadLanguage(resolved as BundledLanguage);
    loadedLanguages.add(resolved);
    return true;
  } catch {
    // Language grammar not available in Shiki's bundle.
    return false;
  }
}

/**
 * Check if a language grammar is currently loaded.
 */
export function isLanguageLoaded(lang: string): boolean {
  const resolved = resolveLanguage(lang);
  return resolved === 'text' || loadedLanguages.has(resolved);
}

/**
 * Dispose the singleton highlighter and reset state.
 * Primarily for testing cleanup.
 */
export function disposeHighlighter(): void {
  if (highlighterInstance) {
    highlighterInstance.dispose();
    highlighterInstance = null;
  }
  initPromise = null;
  loadedLanguages.clear();
}
