// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @rigrun/markdown-renderer
 *
 * Full-featured markdown rendering pipeline for the RigRun desktop app.
 * Supports GFM, math (KaTeX), syntax highlighting, and custom RigRun
 * extensions (tool results, thinking blocks, citations).
 */

// Main component
export { MarkdownRenderer } from './MarkdownRenderer';
export { MarkdownRenderer as default } from './MarkdownRenderer';

// Pipeline factory
export { createPipeline } from './pipeline';
export type { PipelineOptions } from './pipeline';

// Individual components for custom composition
export { CodeBlock, HighlightedCode } from './components/CodeBlock';
export type { HighlightedCodeProps } from './components/CodeBlock';
export { ThinkingBlock } from './components/ThinkingBlock';
export { ToolResultBlock } from './components/ToolResultBlock';
export { CitationLink } from './components/CitationLink';
export { CitationChip } from './components/CitationChip';
export { TableWrapper } from './components/TableWrapper';
export { ImageBlock } from './components/ImageBlock';
// P0-248: exported so the cross-layer test can assert this component's scheme
// policy against the real `img-src` from `buildCspPolicy`. NOT a general API —
// deleting them because "nothing in the app calls them" would delete the only
// thing keeping the component and the CSP from drifting apart again.
export {
  validateImageSrc,
  describeImageRefusal,
  PERMITTED_IMAGE_SCHEMES,
  REFUSED_IMAGE_SCHEMES,
} from './components/ImageBlock';
export type { ImageRefusalReason, ImageSrcDecision } from './components/ImageBlock';

// Remark plugins for external pipeline use
export { default as remarkRigrunTools } from './plugins/remark-rigrun-tools';
export { default as remarkRigrunThinking } from './plugins/remark-rigrun-thinking';
export { default as remarkRigrunCitations } from './plugins/remark-rigrun-citations';

// Sanitization schema
export { rigrunSchema } from './sanitize';

// Types
export type {
  MarkdownRendererProps,
  CodeBlockProps,
  ThinkingBlockProps,
  ToolResultBlockProps,
  CitationLinkProps,
  CitationSourceData,
  TableWrapperProps,
  ImageBlockProps,
  CachedBlock,
} from './types';
