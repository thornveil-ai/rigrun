// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, {
  useMemo,
  useRef,
  useState,
  useEffect,
  useCallback,
} from 'react';
import type { ReactNode } from 'react';
import { createPipeline, normalizeMathNotation } from './pipeline';
import type { MarkdownRendererProps, CachedBlock } from './types';
import 'katex/dist/katex.min.css';

/**
 * Block boundary pattern: two or more consecutive newlines, used to split
 * streaming markdown into independently parseable blocks.
 */
const BLOCK_BOUNDARY = /\n\n+/;

/**
 * MarkdownRenderer - Main React component for rendering markdown with
 * streaming support.
 *
 * Features:
 * - Incremental parsing during streaming (only re-parses from last stable boundary)
 * - Cached AST nodes for completed blocks
 * - Render budget enforcement with raw text fallback
 * - Full GFM + math + custom RigRun syntax support
 */
export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({
  content,
  isStreaming = false,
  className,
  onCitationClick,
  onToolResultExpand,
  onImageClick,
  citationSources,
  citationDisplayMode,
  renderBudgetMs = 16,
}) => {
  // Normalize LaTeX math notation: \[...\] → $$...$$ and \(...\) → $...$
  const normalizedContent = useMemo(() => normalizeMathNotation(content), [content]);

  const lastParsedLengthRef = useRef(0);
  const cachedBlocksRef = useRef<CachedBlock[]>([]);
  const [renderedContent, setRenderedContent] = useState<ReactNode>(null);
  const [budgetExceeded, setBudgetExceeded] = useState(false);
  // FINISH.md P0-183, second half. `parseMarkdown` returns null on ANY throw
  // out of the unified pipeline, and `renderFull` then did
  // `setRenderedContent(null)` -- an EMPTY DIV for a message that has content.
  // The raw-text fallback below existed but was reachable only through
  // `budgetExceeded`, so the one failure mode it was written for (we could not
  // produce elements) was the one it did not cover. A renderer is allowed to
  // render badly; it is not allowed to render nothing and say nothing.
  const [parseFailed, setParseFailed] = useState(false);

  // Create the unified pipeline, memoized on callback identity.
  const pipeline = useMemo(
    () =>
      createPipeline({
        onCitationClick,
        onToolResultExpand,
        onImageClick,
        citationSources,
        citationDisplayMode,
      }),
    [onCitationClick, onToolResultExpand, onImageClick, citationSources, citationDisplayMode]
  );

  /**
   * Parse a markdown string into a React node using the unified pipeline.
   * Returns null if parsing fails.
   */
  const parseMarkdown = useCallback(
    (markdown: string): ReactNode | null => {
      try {
        const result = pipeline.processSync(markdown);
        return result.result as ReactNode;
      } catch {
        return null;
      }
    },
    [pipeline]
  );

  /**
   * Non-streaming render: parse the full content in one pass with
   * budget enforcement.
   */
  const renderFull = useCallback(() => {
    const start = performance.now();
    const result = parseMarkdown(normalizedContent);
    const elapsed = performance.now() - start;

    if (result === null) {
      // The pipeline threw. Show the text verbatim rather than an empty bubble.
      setParseFailed(true);
      setBudgetExceeded(false);
      setRenderedContent(null);
      return;
    }
    setParseFailed(false);

    if (elapsed > renderBudgetMs) {
      // Budget exceeded: show raw text as fallback and flag it.
      setBudgetExceeded(true);

      // Still show the parsed result if we got one, but schedule a
      // re-evaluation. This prevents flashing on first render of
      // large documents where the budget is just barely exceeded.
      if (result) {
        setRenderedContent(result);
      }
    } else {
      setBudgetExceeded(false);
      setRenderedContent(result);
    }
  }, [normalizedContent, parseMarkdown, renderBudgetMs]);

  /**
   * Streaming render: incremental block-based parsing.
   *
   * Strategy:
   * 1. Split content on double-newline block boundaries.
   * 2. All blocks except the last are "stable" (complete).
   * 3. Cache stable blocks that haven't changed since last parse.
   * 4. Only re-parse from the last changed stable block boundary.
   */
  const renderStreaming = useCallback(() => {
    const blocks = normalizedContent.split(BLOCK_BOUNDARY);
    const stableBlocks = blocks.slice(0, -1);
    const trailingBlock = blocks[blocks.length - 1] ?? '';
    const cached = cachedBlocksRef.current;

    // Determine how many cached blocks are still valid.
    let validCacheCount = 0;
    for (let i = 0; i < Math.min(cached.length, stableBlocks.length); i++) {
      if (cached[i].source === stableBlocks[i]) {
        validCacheCount++;
      } else {
        break;
      }
    }

    // Parse any new stable blocks that weren't cached.
    const start = performance.now();
    const newCached: CachedBlock[] = cached.slice(0, validCacheCount);

    for (let i = validCacheCount; i < stableBlocks.length; i++) {
      const elapsed = performance.now() - start;
      if (elapsed > renderBudgetMs) {
        // Budget exceeded during incremental parse. Show what we have so far.
        break;
      }

      const node = parseMarkdown(stableBlocks[i]);
      newCached.push({
        source: stableBlocks[i],
        node,
      });
    }

    cachedBlocksRef.current = newCached;
    lastParsedLengthRef.current = normalizedContent.length;

    // Parse the trailing (incomplete) block.
    const trailingNode = trailingBlock
      ? parseMarkdown(trailingBlock)
      : null;

    // Same guarantee as renderFull: if the pipeline produced no node at all for
    // non-empty content, show the raw text instead of an empty bubble.
    setParseFailed(
      !newCached.some((block) => block.node !== null) && trailingNode === null,
    );

    // Combine all cached block nodes + trailing node.
    const allNodes: ReactNode[] = newCached.map(
      (block, idx) =>
        React.createElement('div', { key: `block-${idx}` }, block.node)
    );

    if (trailingNode) {
      allNodes.push(
        React.createElement(
          'div',
          { key: 'trailing' },
          trailingNode
        )
      );
    }

    setRenderedContent(
      React.createElement(React.Fragment, null, ...allNodes)
    );
  }, [normalizedContent, parseMarkdown, renderBudgetMs]);

  /**
   * FINISH.md P3-1891 — WHAT USED TO BE HERE, AND WHY IT IS NOT.
   *
   * `scheduleIdleParse` scheduled `pipeline.processSync(normalizedContent)` on
   * every streaming chunk, over the ENTIRE accumulated message, threw the
   * result away, and did it again on the next token. That is O(n^2) across a
   * stream, and it was the only unbudgeted parse in this file:
   * `renderBudgetMs` guarded `renderStreaming`, the incremental path that is
   * already cheap, while the whole-message path ran free.
   *
   * ITS STATED PURPOSE DOES NOT EXIST IN THIS PACKAGE. The comment read "this
   * ensures Shiki grammars and KaTeX macros are loaded before the next
   * streaming chunk arrives". Measured against the tree rather than the
   * sentence:
   *
   *   - `shiki` appears nowhere in this package — not in the source, not in
   *     `package.json`. There is no grammar to warm.
   *   - `pipeline.ts` has ZERO dynamic imports. `unified`, `remark-*`,
   *     `rehype-katex`, `rehype-sanitize` and `rehype-react` are all static,
   *     and `katex/dist/katex.min.css` is imported at module scope by this
   *     file. Everything the pipeline needs is resident before the component
   *     first renders.
   *
   * So there was nothing lazy left to warm, and the work was pure cost. The
   * fix for an unbudgeted path is a budget ONLY when the path buys something;
   * this one bought nothing, so it is deleted rather than capped. Deleting it
   * cannot change what the user sees: the result was discarded, and
   * `processSync` builds elements without mounting them, so no component
   * effect (CodeBlock, MermaidBlock) ever ran from it.
   *
   * THE SECOND HALF OF THE ROW IS REFUTED, and the evidence is in the effect
   * below: `cachedBlocksRef` is described as "an unbounded array retaining
   * source string and parsed node tree per block". It is bounded by the
   * message being streamed, it IS the rendered output rather than a cache of
   * discarded work, and it is emptied the moment `isStreaming` goes false and
   * again whenever the content empties. Dropping entries from it would drop
   * rendered blocks out of the message.
   */

  // Main effect: re-render when content or streaming state changes.
  useEffect(() => {
    if (!normalizedContent) {
      setRenderedContent(null);
      setParseFailed(false);
      cachedBlocksRef.current = [];
      lastParsedLengthRef.current = 0;
      return;
    }

    if (isStreaming) {
      renderStreaming();
    } else {
      // Reset streaming cache when switching to non-streaming mode.
      cachedBlocksRef.current = [];
      lastParsedLengthRef.current = 0;
      renderFull();
    }
  }, [normalizedContent, isStreaming, renderStreaming, renderFull]);

  // Raw-text fallback: the pipeline threw (parseFailed), or the budget was
  // exceeded before anything was produced. Either way the content is shown.
  if (parseFailed || (budgetExceeded && !renderedContent)) {
    return React.createElement(
      'div',
      {
        className: `rigrun-markdown-renderer rigrun-markdown-raw${className ? ` ${className}` : ''}`,
        style: {
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          fontFamily: 'inherit',
        },
      },
      normalizedContent
    );
  }

  return React.createElement(
    'div',
    {
      className: `rigrun-markdown-renderer${className ? ` ${className}` : ''}`,
    },
    renderedContent
  );
};

export default MarkdownRenderer;
