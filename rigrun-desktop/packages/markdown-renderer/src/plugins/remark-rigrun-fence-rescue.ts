// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Root, Code } from 'mdast';
import type { Plugin } from 'unified';

const ATTR_LANG_RE = /\blanguage\s*=\s*(?:"([^"]+)"|'([^']+)')/i;
const ATTR_TYPE_RE = /\btype\s*=\s*(?:"(html|svg|mermaid)"|'(html|svg|mermaid)')/i;
const TRAILING_ARTIFACT_CLOSE_RE = /\r?\n?[ \t]*<\/artifact\b[^>]*>[ \t]*$/i;
const PURE_FENCE_META_RE = /^(?:\{[\d,\s-]+\}|(?:title|file|filename|caption)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s]+))$/i;

function extractLanguageAttr(meta: string): string | null {
  const langMatch = ATTR_LANG_RE.exec(meta);
  if (langMatch) {
    return (langMatch[1] || langMatch[2] || '').trim() || null;
  }
  const typeMatch = ATTR_TYPE_RE.exec(meta);
  if (typeMatch) {
    return (typeMatch[1] || typeMatch[2] || '').trim() || null;
  }
  return null;
}

function stripLeadingArtifactOpen(meta: string, isArtifactFence: boolean): string {
  let rest = meta.trim();
  if (rest.startsWith('<artifact')) {
    const gt = rest.indexOf('>');
    if (gt >= 0) {
      rest = rest.slice(gt + 1).trim();
    }
    return rest;
  }
  if (isArtifactFence && /^(?:[A-Za-z_][\w-]*\s*=\s*(?:"[^"]*"|'[^']*')\s*)+>/.test(rest)) {
    const gt = rest.indexOf('>');
    if (gt >= 0) {
      rest = rest.slice(gt + 1).trim();
    }
  }
  return rest;
}

function walkCodeNodes(node: unknown, visit: (code: Code) => void): void {
  if (!node || typeof node !== 'object') return;
  const typed = node as { type?: string; children?: unknown[] };
  if (typed.type === 'code') {
    visit(node as Code);
    return;
  }
  if (Array.isArray(typed.children)) {
    for (const child of typed.children) {
      walkCodeNodes(child, visit);
    }
  }
}

/**
 * Remark plugin that rescues code and language metadata when a small local
 * model places code or `<artifact ...>...</artifact>` attributes on the opening
 * triple-backtick fence line (CommonMark info string `meta`), which remarkRehype
 * would otherwise discard and render as an empty `TEXT` code block.
 */
const remarkRigrunFenceRescue: Plugin<[], Root> = function () {
  return (tree: Root) => {
    walkCodeNodes(tree, (codeNode) => {
      const rawLang = (codeNode.lang ?? '').trim().toLowerCase();
      const meta = (codeNode.meta ?? '').trim();
      const isArtifactFence =
        rawLang === 'artifact' ||
        rawLang === '<artifact' ||
        meta.includes('<artifact') ||
        meta.includes('</artifact') ||
        (rawLang === '' && /\bv\s*=\s*["']1["']/.test(meta));

      if (meta && (isArtifactFence || rawLang === '' || rawLang === 'code' || rawLang === 'text')) {
        const attrLang = extractLanguageAttr(meta);
        if (attrLang) {
          codeNode.lang = attrLang;
        } else if (rawLang === '<artifact') {
          codeNode.lang = 'artifact';
        }
      }

      if (!codeNode.value.trim() && meta && !PURE_FENCE_META_RE.test(meta)) {
        let rescued = stripLeadingArtifactOpen(meta, isArtifactFence);
        rescued = rescued.replace(TRAILING_ARTIFACT_CLOSE_RE, '').trim();
        if (rescued.length > 0) {
          codeNode.value = rescued;
          codeNode.meta = null;
        }
      } else if (isArtifactFence && codeNode.value) {
        codeNode.value = codeNode.value.replace(TRAILING_ARTIFACT_CLOSE_RE, '');
      }
    });
  };
};

export default remarkRigrunFenceRescue;
