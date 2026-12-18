// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Schema } from 'hast-util-sanitize';

/**
 * MathML tags allowed through the sanitizer for KaTeX output.
 */
const MATHML_TAGS: string[] = [
  'math',
  'mi',
  'mo',
  'mn',
  'ms',
  'mtext',
  'mspace',
  'mrow',
  'mfrac',
  'msqrt',
  'mroot',
  'msub',
  'msup',
  'msubsup',
  'munder',
  'mover',
  'munderover',
  'mtable',
  'mtr',
  'mtd',
  'mpadded',
  'mphantom',
  'mfenced',
  'menclose',
  'semantics',
  'annotation',
  'annotation-xml',
];

/**
 * Custom RigRun elements used by our remark plugins.
 */
const RIGRUN_TAGS: string[] = [
  'rigrun-tool-result',
  'rigrun-thinking',
  'rigrun-citation',
];

/**
 * Strict sanitization schema for rehype-sanitize.
 *
 * Based on GitHub's sanitization but extended with:
 * - MathML tags for KaTeX output
 * - RigRun custom elements for tool results, thinking blocks, citations
 * - KaTeX-specific class names and attributes
 */
export const rigrunSchema: Schema = {
  // 'script' intentionally omitted from strip so that if a raw <script> tag
  // somehow reaches the sanitizer, its text content is preserved as visible
  // text (the tag itself is still removed because it's not in tagNames).
  // 'style' is stripped entirely because its content is never user-visible.
  strip: ['style'],
  clobberPrefix: 'rigrun-',
  clobber: ['name', 'id'],
  ancestors: {},
  // MD-IMG001 FIX: Remove 'http' from image src protocols — only allow
  // HTTPS, data URIs (with size limits enforced at component level), and
  // blob URLs. Links (href) still allow http for external references.
  protocols: {
    href: ['http', 'https', 'mailto'],
    src: ['https', 'data', 'blob'],
    cite: ['https'],
  },
  tagNames: [
    // Standard HTML
    'a',
    'abbr',
    'b',
    'blockquote',
    'br',
    'code',
    'dd',
    'del',
    'details',
    'div',
    'dl',
    'dt',
    'em',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'i',
    'img',
    'ins',
    'kbd',
    'li',
    'ol',
    'p',
    'pre',
    'q',
    's',
    'samp',
    'section',
    'small',
    'span',
    'strong',
    'sub',
    'summary',
    'sup',
    'table',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tr',
    'tt',
    'ul',
    'var',
    // MathML (for KaTeX)
    ...MATHML_TAGS,
    // RigRun custom elements
    ...RIGRUN_TAGS,
  ],
  attributes: {
    '*': ['className'],
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    td: ['align', 'valign', 'colSpan', 'rowSpan'],
    th: ['align', 'valign', 'colSpan', 'rowSpan'],
    code: ['className'],
    pre: ['className'],
    div: ['className', 'data-tool-name', 'data-citation-id', 'data-expanded'],
    span: ['className', 'data-tool-name', 'data-citation-id', 'data-expanded', 'data-tooltip', 'aria-hidden'],
    details: ['open'],
    summary: [],
    ol: ['start', 'type'],
    li: ['value'],
    // MathML attributes
    math: ['xmlns', 'display'],
    mi: ['mathvariant'],
    mo: ['fence', 'separator', 'stretchy', 'symmetric', 'lspace', 'rspace', 'minsize', 'maxsize'],
    mn: [],
    mfrac: ['linethickness'],
    mtable: ['columnalign', 'columnlines', 'rowlines', 'frame'],
    mtd: ['columnalign'],
    mspace: ['width', 'height', 'depth'],
    mpadded: ['width', 'height', 'depth', 'lspace', 'voffset'],
    mover: ['accent'],
    munder: ['accentunder'],
    munderover: ['accent', 'accentunder'],
    annotation: ['encoding'],
    'annotation-xml': ['encoding'],
    // RigRun custom element attributes
    'rigrun-tool-result': ['data-tool-name', 'data-expanded'],
    'rigrun-thinking': ['data-expanded'],
    'rigrun-citation': ['data-citation-id', 'data-tooltip'],
  },
};
