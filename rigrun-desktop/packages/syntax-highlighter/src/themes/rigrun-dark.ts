// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ThemeRegistrationRaw } from 'shiki';

/**
 * RigRun Dark theme for Shiki syntax highlighting.
 *
 * Colors derived from the RigRun design tokens (Stage 1):
 * - Background: #0D1B1C (dark teal-tinted surface)
 * - Foreground: #E0EAEB (cool light text)
 * - Accent teal, steel blue, muted greens — no coral, orange, or brown
 */
export const rigrunDark: ThemeRegistrationRaw = {
  name: 'rigrun-dark',
  type: 'dark',
  colors: {
    'editor.background': '#0D1B1C',
    'editor.foreground': '#E0EAEB',
    'editorLineNumber.foreground': '#5A7A7D',
    'editorLineNumber.activeForeground': '#8BADB0',
    'editor.selectionBackground': '#4DACB033',
    'editor.lineHighlightBackground': '#FFFFFF08',
    'editorCursor.foreground': '#4DACB0',
    'editorWhitespace.foreground': '#5A7A7D40',
    'editorIndentGuide.background': '#5A7A7D30',
    'editorIndentGuide.activeBackground': '#5A7A7D60',
  },
  settings: [
    {
      settings: {
        foreground: '#E0EAEB',
        background: '#0D1B1C',
      },
    },
    // Comments
    {
      scope: [
        'comment',
        'punctuation.definition.comment',
        'string.comment',
      ],
      settings: {
        foreground: '#5A7A7D',
        fontStyle: 'italic',
      },
    },
    // Strings
    {
      scope: [
        'string',
        'string.template',
        'punctuation.definition.string',
      ],
      settings: {
        foreground: '#8BBFC2',
      },
    },
    // Numbers and constants
    {
      scope: [
        'constant.numeric',
        'constant.language',
        'constant.character',
        'constant.other',
      ],
      settings: {
        foreground: '#5EC4C8',
      },
    },
    // Keywords
    {
      scope: [
        'keyword',
        'keyword.control',
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.operator.logical',
        'storage',
        'storage.type',
      ],
      settings: {
        foreground: '#4DACB0',
      },
    },
    // Functions
    {
      scope: [
        'entity.name.function',
        'support.function',
        'meta.function-call',
      ],
      settings: {
        foreground: '#5C9CE6',
      },
    },
    // Types, classes, interfaces
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'support.type',
        'support.class',
        'entity.other.inherited-class',
      ],
      settings: {
        foreground: '#66BB6A',
      },
    },
    // Variables
    {
      scope: [
        'variable',
        'variable.other',
        'variable.parameter',
        'support.variable',
      ],
      settings: {
        foreground: '#E0EAEB',
      },
    },
    // Properties
    {
      scope: [
        'variable.other.property',
        'support.type.property-name',
        'meta.object-literal.key',
      ],
      settings: {
        foreground: '#E0EAEB',
      },
    },
    // Tags (HTML, JSX)
    {
      scope: [
        'entity.name.tag',
        'punctuation.definition.tag',
      ],
      settings: {
        foreground: '#4DACB0',
      },
    },
    // Attributes
    {
      scope: [
        'entity.other.attribute-name',
      ],
      settings: {
        foreground: '#95B8D1',
      },
    },
    // Operators and punctuation
    {
      scope: [
        'keyword.operator',
        'punctuation',
        'punctuation.separator',
        'punctuation.terminator',
      ],
      settings: {
        foreground: '#8BADB0',
      },
    },
    // Regex
    {
      scope: [
        'string.regexp',
      ],
      settings: {
        foreground: '#5EC4C8',
      },
    },
    // Decorators / annotations
    {
      scope: [
        'meta.decorator',
        'punctuation.decorator',
      ],
      settings: {
        foreground: '#5C9CE6',
        fontStyle: 'italic',
      },
    },
    // Markdown headings
    {
      scope: [
        'markup.heading',
        'entity.name.section',
      ],
      settings: {
        foreground: '#5EC4C8',
        fontStyle: 'bold',
      },
    },
    // Markdown bold
    {
      scope: ['markup.bold'],
      settings: {
        fontStyle: 'bold',
      },
    },
    // Markdown italic
    {
      scope: ['markup.italic'],
      settings: {
        fontStyle: 'italic',
      },
    },
    // Markdown links
    {
      scope: ['markup.underline.link'],
      settings: {
        foreground: '#5C9CE6',
      },
    },
    // Diff: insertions
    {
      scope: [
        'markup.inserted',
        'meta.diff.header.to-file',
        'punctuation.definition.inserted',
      ],
      settings: {
        foreground: '#66BB6A',
      },
    },
    // Diff: deletions
    {
      scope: [
        'markup.deleted',
        'meta.diff.header.from-file',
        'punctuation.definition.deleted',
      ],
      settings: {
        foreground: '#EF5350',
      },
    },
    // Diff: changed
    {
      scope: ['markup.changed'],
      settings: {
        foreground: '#8BBFC2',
      },
    },
    // Invalid / deprecated
    {
      scope: ['invalid', 'invalid.deprecated'],
      settings: {
        foreground: '#EF5350',
        fontStyle: 'strikethrough',
      },
    },
  ],
};

export default rigrunDark;
