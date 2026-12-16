// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Root, Html, Paragraph, Text } from 'mdast';
import type { Plugin } from 'unified';

/**
 * Custom MDAST node for thinking/reasoning blocks.
 */
export interface ThinkingNode {
  type: 'rigrunThinking';
  data: {
    hName: string;
    hProperties: {
      'data-expanded': string;
    };
  };
  children: Array<{ type: 'text'; value: string }>;
}

/**
 * Remark plugin that transforms <thinking>...</thinking> blocks into custom
 * rigrun-thinking elements rendered as collapsible sections.
 *
 * Handles both:
 * 1. HTML nodes containing <thinking>...</thinking>
 * 2. Multi-paragraph thinking blocks split across nodes
 *
 * Input markdown:
 * <thinking>
 * Let me reason through this step by step...
 * </thinking>
 *
 * Output: a custom HAST node <rigrun-thinking data-expanded="false">
 */
const remarkRigrunThinking: Plugin<[], Root> = function () {
  return (tree: Root) => {
    const OPEN_TAG = '<thinking>';
    const CLOSE_TAG = '</thinking>';

    // Strategy 1: Single HTML nodes containing complete thinking blocks
    for (let i = 0; i < tree.children.length; i++) {
      const node = tree.children[i];

      if (node.type === 'html') {
        const htmlNode = node as Html;
        const value = htmlNode.value.trim();

        if (value.startsWith(OPEN_TAG) && value.endsWith(CLOSE_TAG)) {
          const innerContent = value
            .slice(OPEN_TAG.length, value.length - CLOSE_TAG.length)
            .trim();

          const thinkingNode: ThinkingNode = {
            type: 'rigrunThinking',
            data: {
              hName: 'rigrun-thinking',
              hProperties: {
                'data-expanded': 'false',
              },
            },
            children: [{ type: 'text', value: innerContent }],
          };

          (tree.children as Array<Root['children'][number] | ThinkingNode>)[i] = thinkingNode;
          continue;
        }
      }
    }

    // Strategy 2: Multi-node thinking blocks (open tag, content, close tag as
    // separate siblings). This happens when the parser splits HTML tags and
    // paragraph content into different nodes.
    let openIndex = -1;

    for (let i = 0; i < tree.children.length; i++) {
      const node = tree.children[i];
      let nodeText = '';

      if (node.type === 'html') {
        nodeText = (node as Html).value.trim();
      } else if (node.type === 'paragraph') {
        const para = node as Paragraph;
        if (para.children.length === 1 && para.children[0].type === 'text') {
          nodeText = (para.children[0] as Text).value.trim();
        }
      }

      if (nodeText === OPEN_TAG) {
        openIndex = i;
        continue;
      }

      if (nodeText === CLOSE_TAG && openIndex !== -1) {
        // Collect all content between open and close tags.
        const contentParts: string[] = [];

        for (let j = openIndex + 1; j < i; j++) {
          const contentNode = tree.children[j];
          if (contentNode.type === 'html') {
            contentParts.push((contentNode as Html).value);
          } else if (contentNode.type === 'paragraph') {
            const para = contentNode as Paragraph;
            const texts = para.children
              .filter((c): c is Text => c.type === 'text')
              .map((t) => t.value);
            contentParts.push(texts.join(''));
          }
        }

        const thinkingNode: ThinkingNode = {
          type: 'rigrunThinking',
          data: {
            hName: 'rigrun-thinking',
            hProperties: {
              'data-expanded': 'false',
            },
          },
          children: [{ type: 'text', value: contentParts.join('\n\n') }],
        };

        // Replace the range [openIndex, i] with the single thinking node.
        const removeCount = i - openIndex + 1;
        (tree.children as Array<Root['children'][number] | ThinkingNode>).splice(openIndex, removeCount, thinkingNode);

        // Reset scan position since we collapsed nodes.
        i = openIndex;
        openIndex = -1;
      }
    }
  };
};

export default remarkRigrunThinking;
