// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @rigrun/syntax-highlighter
 *
 * Shiki-based syntax highlighting with custom RigRun themes.
 * Provides lazy-init singleton highlighter with core languages bundled
 * and extended languages loaded on demand.
 */

import { getHighlighter, ensureLanguageLoaded, isLanguageLoaded, disposeHighlighter } from './highlighter';
import { resolveLanguage } from './languages';
import { applyDiffHighlighting } from './diff-mode';
import { expandLineRanges, applyLineHighlighting, addLineNumbers } from './line-highlight';
import type { HighlightOptions, HighlightResult } from './types';

/**
 * Highlight code with syntax coloring using the RigRun Shiki themes.
 *
 * This is the primary API. It handles:
 * 1. Lazy initialization of the Shiki highlighter singleton
 * 2. On-demand language grammar loading
 * 3. Theme application (rigrun-dark or rigrun-light)
 * 4. Optional diff mode highlighting
 * 5. Optional line range highlighting
 * 6. Optional line numbers
 *
 * If the requested language grammar cannot be loaded, the code is returned
 * as plain text with grammarLoaded=false.
 *
 * @param options - Highlight configuration.
 * @returns Promise resolving to the highlighted HTML and metadata.
 */
export async function highlight(options: HighlightOptions): Promise<HighlightResult> {
  const {
    code,
    language,
    theme = 'rigrun-dark',
    highlightLines,
    diffMode = false,
    showLineNumbers = false,
  } = options;

  const resolved = resolveLanguage(language);

  // Handle plain text: no highlighting needed.
  if (resolved === 'text') {
    let html = escapeHtml(code);

    if (showLineNumbers) {
      html = addLineNumbers(html);
    }

    return {
      html,
      language: 'text',
      grammarLoaded: true,
    };
  }

  // Ensure the highlighter is initialized and the language is loaded.
  const hl = await getHighlighter();
  const grammarLoaded = await ensureLanguageLoaded(resolved);

  if (!grammarLoaded) {
    // Language not available: return escaped plain text.
    let html = escapeHtml(code);

    if (showLineNumbers) {
      html = addLineNumbers(html);
    }

    return {
      html,
      language: resolved,
      grammarLoaded: false,
    };
  }

  // Perform Shiki highlighting.
  let html: string;
  try {
    html = hl.codeToHtml(code, {
      lang: resolved,
      theme,
    });

    // Shiki wraps output in <pre><code>...</code></pre>.
    // Extract just the inner content for our own wrapping.
    html = extractInnerHtml(html);
  } catch {
    // Fallback to escaped plain text if highlighting fails.
    html = escapeHtml(code);
    return {
      html: showLineNumbers ? addLineNumbers(html) : html,
      language: resolved,
      grammarLoaded: false,
    };
  }

  // Apply diff mode decorations.
  if (diffMode) {
    html = applyDiffHighlighting(html);
  }

  // Apply line range highlighting.
  if (highlightLines && highlightLines.length > 0) {
    const lineSet = expandLineRanges(highlightLines);
    html = applyLineHighlighting(html, lineSet);
  }

  // Add line numbers.
  if (showLineNumbers) {
    html = addLineNumbers(html);
  }

  return {
    html,
    language: resolved,
    grammarLoaded: true,
  };
}

/**
 * Load a language grammar on demand.
 *
 * Call this to pre-load a language before highlighting, avoiding the
 * latency of on-demand loading during highlight().
 *
 * @param lang - Language identifier to load.
 */
export async function loadLanguage(lang: string): Promise<void> {
  await ensureLanguageLoaded(lang);
}

/**
 * Extract inner HTML from Shiki's <pre><code>...</code></pre> wrapper.
 */
function extractInnerHtml(html: string): string {
  // Match the content inside <code ...>...</code>
  const codeMatch = html.match(/<code[^>]*>([\s\S]*)<\/code>/);
  if (codeMatch) {
    return codeMatch[1];
  }

  // Fallback: try to strip just <pre> wrapper
  const preMatch = html.match(/<pre[^>]*>([\s\S]*)<\/pre>/);
  if (preMatch) {
    return preMatch[1];
  }

  return html;
}

/**
 * Escape HTML special characters for safe display.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Re-exports
export { CORE_LANGUAGES, EXTENDED_LANGUAGES, ALL_LANGUAGES, resolveLanguage, isSupportedLanguage } from './languages';
export { applyDiffHighlighting, getDiffModeCss } from './diff-mode';
export { expandLineRanges, applyLineHighlighting, addLineNumbers, getLineHighlightCss } from './line-highlight';
export { rigrunDark } from './themes/rigrun-dark';
export { rigrunLight } from './themes/rigrun-light';
export { isLanguageLoaded, disposeHighlighter } from './highlighter';
export type { HighlightOptions, HighlightResult } from './types';
