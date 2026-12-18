// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ThemeRegistrationRaw } from 'shiki';

/**
 * RigRun Light theme for Shiki syntax highlighting.
 *
 * Light-mode variant of the RigRun design tokens.
 * - Background: #F4F9F9 (cool light codeBackground)
 * - Foreground: #1A2326 (dark text)
 * - Dark teal/steel variants for readability on light backgrounds
 */
export const rigrunLight: ThemeRegistrationRaw = {
  name: 'rigrun-light',
  type: 'light',
  colors: {
    'editor.background': '#F4F9F9',
    'editor.foreground': '#1A2326',
    'editorLineNumber.foreground': '#8BADB0',
    'editorLineNumber.activeForeground': '#5A7A7D',
    'editor.selectionBackground': '#4DACB033',
    'editor.lineHighlightBackground': '#00000008',
    'editorCursor.foreground': '#2A8A8E',
    'editorWhitespace.foreground': '#8BADB040',
    'editorIndentGuide.background': '#8BADB030',
    'editorIndentGuide.activeBackground': '#8BADB060',
  },
  settings: [
    {
      settings: {
        foreground: '#1A2326',
        background: '#F4F9F9',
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
        foreground: '#8BADB0',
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
        foreground: '#1A6B6F',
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
        foreground: '#1E7A7E',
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
        foreground: '#2A8A8E',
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
        foreground: '#2563EB',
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
        foreground: '#16A34A',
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
        foreground: '#1A2326',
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
        foreground: '#1A2326',
      },
    },
    // Tags (HTML, JSX)
    {
      scope: [
        'entity.name.tag',
        'punctuation.definition.tag',
      ],
      settings: {
        foreground: '#2A8A8E',
      },
    },
    // Attributes
    {
      scope: [
        'entity.other.attribute-name',
      ],
      settings: {
        foreground: '#3D7FA0',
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
        foreground: '#5A7A7D',
      },
    },
    // Regex
    {
      scope: [
        'string.regexp',
      ],
      settings: {
        foreground: '#2A8A8E',
      },
    },
    // Decorators / annotations
    {
      scope: [
        'meta.decorator',
        'punctuation.decorator',
      ],
      settings: {
        foreground: '#2563EB',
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
        foreground: '#1E7A7E',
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
        foreground: '#2563EB',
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
        foreground: '#16A34A',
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
        foreground: '#DC2626',
      },
    },
    // Diff: changed
    {
      scope: ['markup.changed'],
      settings: {
        foreground: '#1A6B6F',
      },
    },
    // Invalid / deprecated
    {
      scope: ['invalid', 'invalid.deprecated'],
      settings: {
        foreground: '#DC2626',
        fontStyle: 'strikethrough',
      },
    },
  ],
};

export default rigrunLight;
