// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Language name -> file extension — FINISH.md P3-316(4)
// ---------------------------------------------------------------------------
//
// Two code-download buttons name the file they save, and they disagreed.
//
//   packages/markdown-renderer CodeBlock.tsx  had this table and produced
//                                             `code.py` for python.
//   content-panel-code.tsx                    had no table and interpolated the
//                                             LANGUAGE where an extension goes:
//                                               `code.${data.language}`
//                                             which saves `code.python`. Windows
//                                             has no handler for `.python`, so
//                                             the file the user just exported
//                                             does not open.
//
// The table was in the package the app could not import from (see P0-203), so
// the app could not have used it even had anyone noticed. It lives here now and
// both call sites go through `codeFilename`.
//
// `text`/unknown deliberately yields `.txt` rather than the language name: a
// download whose extension is a guess is still openable, and one whose
// extension is `.plaintext` is not.

/** Language identifier (as markdown fences spell it) -> file extension. */
export const LANG_EXTENSIONS: Readonly<Record<string, string>> = {
  javascript: 'js', typescript: 'ts', python: 'py', ruby: 'rb', go: 'go',
  rust: 'rs', java: 'java', c: 'c', cpp: 'cpp', csharp: 'cs', php: 'php',
  swift: 'swift', kotlin: 'kt', html: 'html', css: 'css', scss: 'scss',
  json: 'json', yaml: 'yml', toml: 'toml', xml: 'xml', sql: 'sql',
  shell: 'sh', bash: 'sh', zsh: 'sh', powershell: 'ps1', dockerfile: 'Dockerfile',
  markdown: 'md', jsx: 'jsx', tsx: 'tsx', vue: 'vue', svelte: 'svelte',
  lua: 'lua', perl: 'pl', r: 'r', dart: 'dart', elixir: 'ex', haskell: 'hs',
};

/**
 * The file extension for a language, or `txt` when it is unknown.
 *
 * Never returns the language name. That is the whole defect: `code.python` is
 * a filename no operating system can open with the editor the user expects.
 */
export function extensionForLanguage(language: string | undefined | null): string {
  if (typeof language !== 'string') return 'txt';
  const key = language.trim().toLowerCase();
  if (!key) return 'txt';
  return LANG_EXTENSIONS[key] ?? 'txt';
}

/**
 * The filename a code download should offer.
 *
 * An explicit filename from the content panel wins — it is the real path of the
 * generated file and already carries its own extension. Otherwise `code.<ext>`,
 * with the extension mapped, never the raw language.
 */
export function codeFilename(
  language: string | undefined | null,
  explicitFilename?: string | null,
): string {
  const explicit = typeof explicitFilename === 'string' ? explicitFilename.trim() : '';
  if (explicit) return explicit;
  return `code.${extensionForLanguage(language)}`;
}
