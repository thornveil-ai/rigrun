// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Root, Code } from 'mdast';
import type { Plugin } from 'unified';

/**
 * Custom MDAST node for tool result blocks.
 */
export interface ToolResultNode {
  type: 'rigrunToolResult';
  data: {
    hName: string;
    hProperties: {
      'data-tool-name': string;
      'data-expanded': string;
    };
  };
  children: Array<{ type: 'text'; value: string }>;
}

/**
 * Remark plugin that transforms fenced code blocks with `tool:<name>` language
 * into custom rigrun-tool-result elements.
 *
 * Input markdown:
 * ```tool:web_search
 * {"query": "example", "results": [...]}
 * ```
 *
 * Output: a custom HAST node <rigrun-tool-result data-tool-name="web_search">
 */
const remarkRigrunTools: Plugin<[], Root> = function () {
  return (tree: Root) => {
    const { children } = tree;
    const replacements: Array<{ index: number; node: ToolResultNode }> = [];

    for (let i = 0; i < children.length; i++) {
      const node = children[i];

      if (node.type !== 'code') continue;

      const codeNode = node as Code;
      const lang = codeNode.lang ?? '';

      if (!lang.startsWith('tool:')) continue;

      const rawToolName = lang.slice(5).trim();
      if (!rawToolName) continue;

      // SECURITY: Validate tool name to prevent injection via data attributes.
      // Only allow alphanumeric characters, hyphens, and underscores.
      const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
      const toolName = TOOL_NAME_PATTERN.test(rawToolName) ? rawToolName : 'unknown-tool';

      const resultNode: ToolResultNode = {
        type: 'rigrunToolResult',
        data: {
          hName: 'rigrun-tool-result',
          hProperties: {
            'data-tool-name': toolName,
            'data-expanded': 'false',
          },
        },
        children: [
          {
            type: 'text',
            value: codeNode.value,
          },
        ],
      };

      replacements.push({ index: i, node: resultNode });
    }

    // Apply replacements in reverse order to preserve indices.
    for (let r = replacements.length - 1; r >= 0; r--) {
      const { index, node } = replacements[r];
      (tree.children as Array<Root['children'][number] | ToolResultNode>)[index] = node;
    }
  };
};

export default remarkRigrunTools;
