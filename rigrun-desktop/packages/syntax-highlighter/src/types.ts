// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Options for the highlight() function.
 */
export interface HighlightOptions {
  /** Code string to highlight. */
  code: string;
  /** Language identifier (e.g. 'typescript', 'python'). */
  language: string;
  /** Theme to use. Defaults to 'rigrun-dark'. */
  theme?: 'rigrun-dark' | 'rigrun-light' | string;
  /**
   * Lines or line ranges to highlight.
   * Single numbers highlight a single line; tuples highlight a range (inclusive).
   */
  highlightLines?: (number | [number, number])[];
  /** Enable diff mode (additions shown in green, deletions in red). */
  diffMode?: boolean;
  /** Whether to show line numbers in the output. */
  showLineNumbers?: boolean;
}

/**
 * Result from the highlight() function.
 */
export interface HighlightResult {
  /** HTML string with syntax-highlighted code. */
  html: string;
  /** The language that was used for highlighting. */
  language: string;
  /** Whether the grammar for the requested language was successfully loaded. */
  grammarLoaded: boolean;
}
