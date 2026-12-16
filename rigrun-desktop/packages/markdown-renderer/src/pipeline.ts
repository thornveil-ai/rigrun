// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkRehype from 'remark-rehype';
import rehypeKatex from 'rehype-katex';
import rehypeSanitize from 'rehype-sanitize';
import rehypeReact from 'rehype-react';
import React, { createElement } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';

import remarkRigrunFenceRescue from './plugins/remark-rigrun-fence-rescue';
import remarkRigrunTools from './plugins/remark-rigrun-tools';
import remarkRigrunThinking from './plugins/remark-rigrun-thinking';
import remarkRigrunCitations from './plugins/remark-rigrun-citations';
import { rigrunSchema } from './sanitize';

import { CodeBlock } from './components/CodeBlock';
import { MermaidBlock } from './components/MermaidBlock';
import { ThinkingBlock } from './components/ThinkingBlock';
import { ToolResultBlock } from './components/ToolResultBlock';
import { CitationLink } from './components/CitationLink';
import { TableWrapper } from './components/TableWrapper';
import { ImageBlock } from './components/ImageBlock';

import type { MouseEvent, ReactNode } from 'react';
import type { CitationSourceData } from './types';

const TEX_SIGNAL = /[\\^_{]/;
const INLINE_MATH_MAX_PLAIN_LENGTH = 40;
const DISPLAY_MARK = '\uE000';
const INLINE_MARK = '\uE001';

/**
 * Decides whether the text between two single `$` on one line is maths rather
 * than currency or prose. The opening `$` must not be followed by whitespace,
 * the closing `$` must not be preceded by whitespace or followed by a digit,
 * and the span must either carry a TeX signal (a backslash command, `^`, `_`,
 * `{`) or be short with no run of three letters (variables are one or two
 * letters; words such as "and" or "coin" are not maths).
 */
function isInlineMathSpan(inner: string, charAfterClose: string): boolean {
  if (inner.length === 0 || /^\s/.test(inner) || /\s$/.test(inner)) return false;
  if (charAfterClose >= '0' && charAfterClose <= '9') return false;
  if (TEX_SIGNAL.test(inner)) return true;
  return inner.length <= INLINE_MATH_MAX_PLAIN_LENGTH && !/[A-Za-z]{3,}/.test(inner);
}

/**
 * Normalize `$` delimiters on a single non-code line:
 * - Preserves inline backtick code spans verbatim.
 * - Preserves `$$...$$` display math spans verbatim.
 * - Keeps a `$...$` span as inline math when isInlineMathSpan accepts it.
 * - Escapes every other `$` (currency such as `$5`, `$10`, `$1.10`) to `\$` so
 *   `remark-math` renders it as ordinary text.
 */
function normalizeInlineDollarsInLine(line: string): string {
  let out = '';
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i];

    // Preserve inline code spans (`...`, ``...``, etc.) verbatim.
    if (ch === '`') {
      let tickCount = 1;
      while (i + tickCount < len && line[i + tickCount] === '`') tickCount++;
      const ticks = line.slice(i, i + tickCount);
      const closeIdx = line.indexOf(ticks, i + tickCount);
      if (closeIdx !== -1) {
        out += line.slice(i, closeIdx + tickCount);
        i = closeIdx + tickCount;
        continue;
      }
      out += ticks;
      i += tickCount;
      continue;
    }

    // Preserve already-escaped characters (`\$`, `\\`, etc.) verbatim.
    if (ch === '\\' && i + 1 < len) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '$') {
      // Display math `$$...$$` on a single line: leave untouched.
      if (i + 1 < len && line[i + 1] === '$') {
        const closeDisplay = line.indexOf('$$', i + 2);
        if (closeDisplay !== -1) {
          out += line.slice(i, closeDisplay + 2);
          i = closeDisplay + 2;
          continue;
        }
        out += '$$';
        i += 2;
        continue;
      }

      // Find the next unescaped single `$` on the same line (skipping inline code).
      const findClosingSingleDollar = (from: number): number => {
        let j = from;
        while (j < len) {
          if (line[j] === '`') {
            let t = 1;
            while (j + t < len && line[j + t] === '`') t++;
            const closeTick = line.indexOf(line.slice(j, j + t), j + t);
            if (closeTick !== -1) {
              j = closeTick + t;
              continue;
            }
            j += t;
            continue;
          }
          if (line[j] === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (line[j] === '$') {
            if (j + 1 < len && line[j + 1] === '$') {
              j += 2;
              continue;
            }
            return j;
          }
          j++;
        }
        return -1;
      };

      // A single `$` opens maths only when a matching close on the same line
      // passes isInlineMathSpan; anything else is escaped so remark-math can
      // never pair two currency dollars into a bogus span.
      const closeIdx = findClosingSingleDollar(i + 1);
      if (closeIdx !== -1) {
        const inner = line.slice(i + 1, closeIdx);
        const after = closeIdx + 1 < len ? line[closeIdx + 1] : '';
        if (isInlineMathSpan(inner, after)) {
          out += line.slice(i, closeIdx + 1);
          i = closeIdx + 1;
          continue;
        }
      }
      out += '\\$';
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Normalize LaTeX math notation before parsing.
 *
 * Handles two problems:
 * 1. LLMs output `\[...\]` and `\(...\)` which remarkMath doesn't support natively.
 * 2. With singleDollarTextMath enabled, real currency (`$5 and $10`, `$1.10`)
 *    must stay plain text while inline math starting with a digit
 *    (`$1 < e < \phi(n)$`, `$3d \equiv 1 \pmod{20}$`, `$31 \equiv -2 \pmod{33}$`)
 *    must still render as math.
 *
 * Fenced code blocks (` ``` ` / `~~~`) and inline backtick code spans are
 * preserved verbatim.
 */
export function normalizeMathNotation(content: string): string {
  const lines = content.split('\n');
  const segments: Array<{ isCode: boolean; text: string }> = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let buf: string[] = [];

  const flush = (isCode: boolean) => {
    if (buf.length > 0) {
      segments.push({ isCode, text: buf.join('\n') });
      buf = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const open = trimmed.match(/^(`{3,}|~{3,})/);
      if (open) {
        flush(false);
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        buf.push(line);
        continue;
      }
      buf.push(line);
    } else {
      buf.push(line);
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        flush(true);
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  flush(inFence);

  return segments
    .map((seg) => {
      if (seg.isCode) return seg.text;
      // Explicit \[...\] and \(...\) delimiters become private markers so the
      // currency heuristic never sees them, then turn into real `$` afterwards.
      let prose = seg.text.replace(
        /\\\[([\s\S]*?)\\\]/g,
        (_match, inner) => `${DISPLAY_MARK}${inner}${DISPLAY_MARK}`,
      );
      prose = prose.replace(
        /\\\(([\s\S]*?)\\\)/g,
        (_match, inner) => `${INLINE_MARK}${inner}${INLINE_MARK}`,
      );
      return prose
        .split('\n')
        .map(normalizeInlineDollarsInLine)
        .join('\n')
        .split(DISPLAY_MARK)
        .join('$$')
        .split(INLINE_MARK)
        .join('$');
    })
    .join('\n');
}

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/**
 * Post-KaTeX HAST pass: never render KaTeX's red error fallback (`katex-error`
 * / `#cc0000`). Replace any KaTeX error element with a neutral plain-text span
 * carrying the original source expression in normal inherited text colour.
 */
function rehypePlainKatexErrors() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'element' && node.properties) {
        const cls = node.properties.className;
        const classList = Array.isArray(cls)
          ? cls.map(String)
          : typeof cls === 'string'
            ? cls.split(/\s+/)
            : [];
        if (classList.includes('katex-error')) {
          node.tagName = 'span';
          node.properties = { className: ['rigrun-math-fallback'] };
          return;
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };
    walk(tree);
  };
}

/**
 * Options for creating the markdown processing pipeline.
 */
export interface PipelineOptions {
  /** Callback for citation clicks. */
  onCitationClick?: (citationId: number, event: MouseEvent<HTMLElement>) => void;
  /** Callback when a tool result block is expanded/collapsed. */
  onToolResultExpand?: (toolName: string, expanded: boolean) => void;
  /** Callback when an image is clicked (for lightbox). */
  onImageClick?: (src: string, alt: string) => void;
  /** Source metadata for enriched citation tooltips. Each entry includes an id for matching. */
  citationSources?: Array<CitationSourceData & { id: number }>;
  /** Display mode for citation links: 'superscript' (default) or 'chip' (teal pills). */
  citationDisplayMode?: 'superscript' | 'chip';
  /**
   * Optional custom renderer for ```codegen fenced code blocks.
   * Receives the raw code text as a prop. If not provided, falls back to
   * a standard CodeBlock with language="json".
   */
  codegenRenderer?: React.ComponentType<{ code: string }>;
}

/**
 * Creates a unified pipeline that processes markdown into React elements.
 *
 * Pipeline stages:
 * 1. remarkParse - parse markdown to MDAST
 * 2. remarkGfm - GitHub Flavored Markdown (tables, strikethrough, etc.)
 * 3. remarkMath - LaTeX math blocks ($..$ and $$..$$)
 * 4. remarkRigrunTools - tool result blocks (```tool:name)
 * 5. remarkRigrunThinking - <thinking> collapsible blocks
 * 6. remarkRigrunCitations - [^cite:N] citation links
 * 7. remarkRehype - convert MDAST to HAST
 * 8. rehypeKatex - render math to MathML/HTML
 * 9. rehypeSanitize - strict allowlist sanitization
 * 10. rehypeReact - render HAST to React elements
 */
export function createPipeline(options: PipelineOptions = {}) {
  const { onCitationClick, onToolResultExpand, onImageClick, citationSources, citationDisplayMode, codegenRenderer } = options;

  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath, { singleDollarTextMath: true })
    .use(remarkRigrunFenceRescue)
    .use(remarkRigrunTools)
    .use(remarkRigrunThinking)
    .use(remarkRigrunCitations)
    // allowDangerousHtml: true lets raw HTML pass through to rehypeSanitize
    // which handles security via strict allowlist. This preserves text content
    // inside disallowed tags (e.g. <script>text</script> → "text") instead of
    // silently dropping the entire block.
    .use(remarkRehype, { allowDangerousHtml: true })
    // Sanitize BEFORE KaTeX so user-supplied HTML is cleaned,
    // but KaTeX output (trusted) retains its style attributes.
    .use(rehypeSanitize, rigrunSchema)
    .use(rehypeKatex, { throwOnError: false, errorColor: 'inherit', strict: 'ignore' })
    .use(rehypePlainKatexErrors)
    .use(rehypeReact, {
      Fragment,
      jsx,
      jsxs,
      components: {
        // Code blocks: route to CodeBlock with syntax highlighting.
        pre: ({
          children,
          ...props
        }: {
          children?: ReactNode;
          [key: string]: unknown;
        }) => {
          // rehype-react wraps <code> inside <pre>. Extract the code element.
          const childArray = React.Children.toArray(children);
          const codeChild = childArray.find(
            (child) =>
              React.isValidElement(child) &&
              (child as React.ReactElement<{ className?: string }>).type ===
                'code'
          ) as React.ReactElement<{
            className?: string;
            children?: ReactNode;
          }> | undefined;

          if (codeChild) {
            const className = codeChild.props.className ?? '';
            const langMatch = className.match(/language-(\S+)/);
            const language = langMatch ? langMatch[1] : 'text';
            const codeText = extractText(codeChild.props.children);

            // Mermaid diagrams: render as interactive SVG instead of code block
            if (language === 'mermaid') {
              return createElement(MermaidBlock, { code: codeText });
            }

            // Codegen blocks: route to custom renderer or fall back to CodeBlock
            if (language === 'codegen') {
              if (codegenRenderer) {
                return createElement(codegenRenderer, { code: codeText });
              }
              return createElement(CodeBlock, {
                code: codeText,
                language: 'json',
                showLineNumbers: true,
              });
            }

            return createElement(CodeBlock, {
              code: codeText,
              language,
              showLineNumbers: true,
            });
          }

          return createElement('pre', props, children);
        },

        // Tables: wrap in responsive container.
        table: ({
          children,
          ...props
        }: {
          children?: ReactNode;
          [key: string]: unknown;
        }) => {
          return createElement(TableWrapper, { children: createElement('table', props, children) });
        },

        // Links: ensure external links have rel="noopener noreferrer".
        a: (props: {
          href?: string;
          target?: string;
          children?: ReactNode;
          [key: string]: unknown;
        }) => {
          const { href, children, ...rest } = props;
          const isExternal = href && (href.startsWith('http://') || href.startsWith('https://'));
          return createElement('a', {
            ...rest,
            href,
            ...(isExternal ? { target: '_blank', rel: 'noopener noreferrer' } : {}),
          }, children);
        },

        // Images: lazy loading + lightbox.
        img: (props: {
          src?: string;
          alt?: string;
          title?: string;
          [key: string]: unknown;
        }) => {
          return createElement(ImageBlock, {
            src: props.src ?? '',
            alt: props.alt ?? '',
            title: props.title,
            onClick: onImageClick,
          });
        },

        // RigRun custom elements.
        'rigrun-tool-result': (props: {
          'data-tool-name'?: string;
          children?: ReactNode;
          [key: string]: unknown;
        }) => {
          const toolName = props['data-tool-name'] ?? 'unknown';
          const resultText = extractText(props.children);

          return createElement(ToolResultBlock, {
            toolName,
            result: resultText,
            onToggle: onToolResultExpand
              ? (expanded: boolean) => onToolResultExpand(toolName, expanded)
              : undefined,
          });
        },

        'rigrun-thinking': (props: {
          children?: ReactNode;
          [key: string]: unknown;
        }) => {
          return createElement(
            ThinkingBlock,
            { defaultExpanded: false, children: props.children },
          );
        },

        'rigrun-citation': (props: {
          'data-citation-id'?: string;
          children?: ReactNode;
          [key: string]: unknown;
        }) => {
          const citationId = parseInt(props['data-citation-id'] ?? '0', 10);
          const source = citationSources?.find((s) => s.id === citationId);

          return createElement(CitationLink, {
            citationId,
            sourceData: source,
            onClick: onCitationClick,
            displayMode: citationDisplayMode,
          });
        },
      },
    });

  return processor;
}

/**
 * Recursively extract text content from React children.
 */
function extractText(children: ReactNode): string {
  if (children == null) return '';
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(extractText).join('');

  if (React.isValidElement(children)) {
    const element = children as React.ReactElement<{ children?: ReactNode }>;
    return extractText(element.props.children);
  }

  return '';
}
