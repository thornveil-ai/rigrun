// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Line range highlighting utilities.
 *
 * Adds visual emphasis to specific lines or line ranges within
 * syntax-highlighted code output.
 */

/**
 * Normalize highlight line specifications into a flat set of line numbers.
 *
 * Accepts single line numbers and [start, end] inclusive ranges.
 *
 * @param specs - Array of line numbers or [start, end] ranges.
 * @returns Set of 1-indexed line numbers to highlight.
 */
export function expandLineRanges(
  specs: (number | [number, number])[]
): Set<number> {
  const lines = new Set<number>();

  for (const spec of specs) {
    if (Array.isArray(spec)) {
      const [start, end] = spec;
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      for (let i = lo; i <= hi; i++) {
        lines.add(i);
      }
    } else {
      lines.add(spec);
    }
  }

  return lines;
}

/**
 * Apply line highlighting to pre-highlighted HTML output.
 *
 * Wraps each line in a span; highlighted lines receive a background color
 * and a left border accent.
 *
 * @param html - Pre-highlighted HTML from Shiki.
 * @param highlightLines - Set of 1-indexed line numbers to highlight.
 * @returns HTML with line highlighting applied.
 */
export function applyLineHighlighting(
  html: string,
  highlightLines: Set<number>
): string {
  if (highlightLines.size === 0) return html;

  const lines = html.split('\n');

  const processedLines = lines.map((line, index) => {
    const lineNumber = index + 1;

    if (highlightLines.has(lineNumber)) {
      // SECURITY: Class name and style are hardcoded constants, not user input.
      // If these ever become dynamic, this must use DOM API instead of string interpolation.
      return `<span class="rigrun-line-highlight" style="display: inline-block; width: 100%; background-color: rgba(77, 172, 176, 0.1); border-left: 3px solid #4DACB0; padding-left: 12px; margin-left: -15px;">${line}</span>`;
    }

    return line;
  });

  return processedLines.join('\n');
}

/**
 * Add line numbers to highlighted HTML output.
 *
 * Prepends each line with a styled line number gutter.
 *
 * @param html - Pre-highlighted HTML from Shiki.
 * @returns HTML with line numbers prepended.
 */
export function addLineNumbers(html: string): string {
  const lines = html.split('\n');
  const gutterWidth = String(lines.length).length;

  const numberedLines = lines.map((line, index) => {
    const lineNum = String(index + 1).padStart(gutterWidth, ' ');
    // SECURITY: gutterWidth is derived from lines.length (a number), and lineNum is a
    // padded numeric string. Neither is user input. If these ever become dynamic user
    // input, this must use DOM API instead of string interpolation.
    const gutter = `<span class="rigrun-line-number" style="display: inline-block; min-width: ${gutterWidth + 1}ch; padding-right: 1.5ch; text-align: right; color: #5A7A7D; user-select: none; pointer-events: none;">${lineNum}</span>`;
    return `${gutter}${line}`;
  });

  return numberedLines.join('\n');
}

/**
 * Generate CSS for line highlighting (class-based alternative).
 */
export function getLineHighlightCss(): string {
  return `
.rigrun-line-highlight {
  display: inline-block;
  width: 100%;
  background-color: rgba(77, 172, 176, 0.1);
  border-left: 3px solid #4DACB0;
  padding-left: 12px;
  margin-left: -15px;
}
.rigrun-line-number {
  display: inline-block;
  padding-right: 1.5ch;
  text-align: right;
  color: #5A7A7D;
  user-select: none;
  pointer-events: none;
}
`.trim();
}
