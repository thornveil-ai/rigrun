// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core languages bundled with the highlighter at init time.
 * These are the most commonly used languages in AI chat contexts.
 */
export const CORE_LANGUAGES: string[] = [
  'javascript',
  'typescript',
  'python',
  'go',
  'rust',
  'bash',
  'json',
  'yaml',
  'toml',
  'sql',
  'html',
  'css',
  'markdown',
  'diff',
];

/**
 * Extended languages loaded on demand when first requested.
 * These cover the long tail of programming languages users might encounter.
 */
export const EXTENDED_LANGUAGES: string[] = [
  'java',
  'kotlin',
  'swift',
  'dart',
  'c',
  'cpp',
  'csharp',
  'ruby',
  'php',
  'scala',
  'haskell',
  'lua',
  'r',
  'matlab',
  'powershell',
  'dockerfile',
];

/**
 * All supported language identifiers.
 */
export const ALL_LANGUAGES: string[] = [
  ...CORE_LANGUAGES,
  ...EXTENDED_LANGUAGES,
];

/**
 * Common language aliases mapping to their canonical Shiki grammar names.
 */
export const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  tsx: 'tsx',
  jsx: 'jsx',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  kt: 'kotlin',
  hs: 'haskell',
  ps1: 'powershell',
  psm1: 'powershell',
  docker: 'dockerfile',
  make: 'makefile',
  makefile: 'makefile',
  text: 'text',
  plain: 'text',
  plaintext: 'text',
  txt: 'text',
};

/**
 * Resolve a language identifier, handling aliases and case normalization.
 * Returns the canonical Shiki grammar name.
 */
export function resolveLanguage(lang: string): string {
  const normalized = lang.toLowerCase().trim();
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

/**
 * Check if a language is in the core set (bundled at init).
 */
export function isCoreLanguage(lang: string): boolean {
  const resolved = resolveLanguage(lang);
  return CORE_LANGUAGES.includes(resolved);
}

/**
 * Check if a language is in the extended set (loaded on demand).
 */
export function isExtendedLanguage(lang: string): boolean {
  const resolved = resolveLanguage(lang);
  return EXTENDED_LANGUAGES.includes(resolved);
}

/**
 * Check if a language is supported at all (core or extended).
 */
export function isSupportedLanguage(lang: string): boolean {
  const resolved = resolveLanguage(lang);
  return ALL_LANGUAGES.includes(resolved) || resolved === 'text';
}
