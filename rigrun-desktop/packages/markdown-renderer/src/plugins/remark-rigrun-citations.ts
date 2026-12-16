// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Root, Text, PhrasingContent, RootContent } from 'mdast';
import type { Plugin } from 'unified';

/**
 * Custom MDAST node for inline citations.
 */
export interface CitationNode {
  type: 'rigrunCitation';
  data: {
    hName: string;
    hProperties: {
      'data-citation-id': string;
    };
  };
  children: Array<{ type: 'text'; value: string }>;
}

/**
 * Citation pattern: [^cite:N] where N is a positive integer.
 * Captures the full match and the numeric ID.
 */
const CITATION_REGEX = /\[\^cite:(\d+)\]/g;

/**
 * Remark plugin that transforms [^cite:N] patterns into clickable
 * rigrun-citation custom elements rendered as superscript links.
 *
 * Input markdown:
 * According to the report[^cite:1], production increased[^cite:2].
 *
 * Output: inline <rigrun-citation data-citation-id="1">[1]</rigrun-citation>
 */
const remarkRigrunCitations: Plugin<[], Root> = function () {
  return (tree: Root) => {
    visitTextNodes(tree);
  };
};

/**
 * Recursively visit all nodes that can contain text children and split
 * citation references into dedicated citation nodes.
 */
function visitTextNodes(node: Root | { children?: Array<PhrasingContent | RootContent> }): void {
  if (!node.children) return;

  const newChildren: Array<PhrasingContent | RootContent> = [];
  let modified = false;

  for (const child of node.children) {
    if (child.type === 'text') {
      const textNode = child as Text;
      const parts = splitCitations(textNode.value);

      if (parts.length === 1 && parts[0].type === 'text') {
        // No citations found, keep original node.
        newChildren.push(child);
      } else {
        modified = true;
        for (const part of parts) {
          newChildren.push(part as PhrasingContent);
        }
      }
    } else {
      // Recurse into child nodes that may contain text.
      if ('children' in child) {
        visitTextNodes(child as { children?: Array<PhrasingContent | RootContent> });
      }
      newChildren.push(child);
    }
  }

  if (modified) {
    (node as { children: Array<PhrasingContent | RootContent> }).children = newChildren;
  }
}

/**
 * Split a text value on [^cite:N] patterns, producing an array of text nodes
 * and citation nodes.
 */
function splitCitations(
  text: string
): Array<{ type: 'text'; value: string } | CitationNode> {
  const result: Array<{ type: 'text'; value: string } | CitationNode> = [];
  let lastIndex = 0;

  // Reset regex state.
  CITATION_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = CITATION_REGEX.exec(text)) !== null) {
    // Add any text before this match.
    if (match.index > lastIndex) {
      result.push({
        type: 'text',
        value: text.slice(lastIndex, match.index),
      });
    }

    const citationId = match[1];

    const citationNode: CitationNode = {
      type: 'rigrunCitation',
      data: {
        hName: 'rigrun-citation',
        hProperties: {
          'data-citation-id': citationId,
        },
      },
      children: [{ type: 'text', value: `[${citationId}]` }],
    };

    result.push(citationNode);
    lastIndex = match.index + match[0].length;
  }

  // Add any remaining text after the last match.
  if (lastIndex < text.length) {
    result.push({
      type: 'text',
      value: text.slice(lastIndex),
    });
  }

  // If no matches were found, return the original text as-is.
  if (result.length === 0) {
    result.push({ type: 'text', value: text });
  }

  return result;
}

export default remarkRigrunCitations;
