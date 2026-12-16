// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diff mode highlighting utilities.
 *
 * Processes highlighted HTML output to add diff-specific styling
 * for additions (+) and deletions (-) based on line prefixes.
 */

/**
 * CSS class names for diff line types.
 */
const DIFF_CLASSES = {
  addition: 'rigrun-diff-add',
  deletion: 'rigrun-diff-del',
  context: 'rigrun-diff-ctx',
  header: 'rigrun-diff-hdr',
} as const;

/**
 * Inline styles for diff line backgrounds.
 */
const DIFF_STYLES = {
  addition: 'background-color: rgba(102, 187, 106, 0.12);',
  deletion: 'background-color: rgba(239, 83, 80, 0.12);',
  header: 'background-color: rgba(92, 156, 230, 0.12); font-weight: 600;',
} as const;

/**
 * Apply diff-mode highlighting to pre-highlighted HTML.
 *
 * Wraps each line in a span with appropriate diff styling based on
 * the line's prefix character (+, -, @).
 *
 * @param html - Pre-highlighted HTML from Shiki.
 * @returns HTML with diff line decorations applied.
 */
export function applyDiffHighlighting(html: string): string {
  // Split the HTML content by line boundaries.
  // We need to operate on the visible text lines, not HTML tags.
  const lines = html.split('\n');

  const processedLines = lines.map((line) => {
    // Extract the visible text content to determine the diff type.
    const textContent = stripHtmlTags(line);
    const trimmed = textContent.trimStart();

    let diffClass: string = DIFF_CLASSES.context;
    let diffStyle = '';

    if (trimmed.startsWith('+')) {
      diffClass = DIFF_CLASSES.addition;
      diffStyle = DIFF_STYLES.addition;
    } else if (trimmed.startsWith('-')) {
      diffClass = DIFF_CLASSES.deletion;
      diffStyle = DIFF_STYLES.deletion;
    } else if (trimmed.startsWith('@@')) {
      diffClass = DIFF_CLASSES.header;
      diffStyle = DIFF_STYLES.header;
    }

    if (diffStyle) {
      // SECURITY: diffClass and diffStyle are hardcoded constants, not user input.
      // If these ever become dynamic, this must use DOM API instead of string interpolation.
      return `<span class="${diffClass}" style="${diffStyle} display: inline-block; width: 100%; padding: 0 4px;">${line}</span>`;
    }

    // SECURITY: diffClass is a hardcoded constant, not user input.
    // If this ever becomes dynamic, this must use DOM API instead of string interpolation.
    return `<span class="${diffClass}">${line}</span>`;
  });

  return processedLines.join('\n');
}

/**
 * Strip HTML tags from a string to get plain text content.
 * Used to inspect the visible text of a highlighted line.
 */
function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]*>/g, '');
}

/**
 * Generate CSS for diff mode that can be injected into the page.
 * Useful if consumers prefer class-based styling over inline styles.
 */
export function getDiffModeCss(): string {
  return `
.${DIFF_CLASSES.addition} {
  background-color: rgba(102, 187, 106, 0.12);
}
.${DIFF_CLASSES.deletion} {
  background-color: rgba(239, 83, 80, 0.12);
}
.${DIFF_CLASSES.header} {
  background-color: rgba(92, 156, 230, 0.12);
  font-weight: 600;
}
.${DIFF_CLASSES.context} {
  /* No special styling for context lines */
}
`.trim();
}
