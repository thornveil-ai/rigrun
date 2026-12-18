// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ReactNode, MouseEvent } from 'react';

/**
 * Props for the top-level MarkdownRenderer component.
 */
export interface MarkdownRendererProps {
  /** Raw markdown string to render. */
  content: string;
  /** When true, enables streaming optimizations (incremental parsing). */
  isStreaming?: boolean;
  /** Additional CSS class applied to the root container. */
  className?: string;
  /** Callback fired when a citation link is clicked. Receives the citation ID. */
  onCitationClick?: (citationId: number, event: MouseEvent<HTMLElement>) => void;
  /** Callback fired when a tool result block is expanded/collapsed. */
  onToolResultExpand?: (toolName: string, expanded: boolean) => void;
  /** Callback fired when an image is clicked (for lightbox). */
  onImageClick?: (src: string, alt: string) => void;
  /** Source metadata for enriched citation tooltips. */
  citationSources?: Array<CitationSourceData & { id: number }>;
  /** Display mode for citation links: 'superscript' (default) or 'chip' (teal pills). */
  citationDisplayMode?: 'superscript' | 'chip';
  /**
   * Maximum milliseconds allowed for a single parse cycle.
   * If exceeded, falls back to raw text display.
   * @default 16
   */
  renderBudgetMs?: number;
}

/**
 * Props for the CodeBlock component.
 */
export interface CodeBlockProps {
  /** Code string to highlight. */
  code: string;
  /** Language identifier (e.g. 'typescript', 'python'). */
  language?: string;
  /** Whether to show line numbers. */
  showLineNumbers?: boolean;
  /** Optional CSS class. */
  className?: string;
}

/**
 * Props for the ThinkingBlock component.
 */
export interface ThinkingBlockProps {
  /** Inner content of the thinking block. */
  children: ReactNode;
  /** Whether the block starts expanded. */
  defaultExpanded?: boolean;
}

/**
 * Props for the ToolResultBlock component.
 */
export interface ToolResultBlockProps {
  /** Name of the tool that was invoked. */
  toolName: string;
  /** Raw result content (typically JSON). */
  result: string;
  /** Callback when expanded/collapsed. */
  onToggle?: (expanded: boolean) => void;
}

/**
 * Source metadata for enriched citation tooltips.
 */
export interface CitationSourceData {
  title: string;
  url: string;
  domain: string;
}

/**
 * Props for the CitationLink component.
 */
export interface CitationLinkProps {
  /** Numeric citation ID. */
  citationId: number;
  /** Tooltip text shown on hover. */
  tooltipText?: string;
  /** Source metadata for enriched tooltips. When provided, overrides tooltipText. */
  sourceData?: CitationSourceData;
  /** Click handler. */
  onClick?: (citationId: number, event: MouseEvent<HTMLElement>) => void;
  /** Display mode: 'superscript' (default) or 'chip' (inline source name pill). */
  displayMode?: 'superscript' | 'chip';
}

/**
 * Props for the TableWrapper component.
 */
export interface TableWrapperProps {
  /** Table element(s) to wrap. */
  children: ReactNode;
  /** Optional CSS class. */
  className?: string;
}

/**
 * Props for the ImageBlock component.
 */
export interface ImageBlockProps {
  /** Image source URL. */
  src: string;
  /** Alt text for accessibility. */
  alt?: string;
  /** Optional title. */
  title?: string;
  /** Click handler for lightbox. */
  onClick?: (src: string, alt: string) => void;
}

/**
 * Internal: represents a cached parsed block in the streaming pipeline.
 */
export interface CachedBlock {
  /** Raw markdown source for this block. */
  source: string;
  /** Pre-rendered React node. */
  node: ReactNode;
}
