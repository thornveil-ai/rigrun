// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { disposeHighlighter } from '@rigrun/syntax-highlighter';
import { MarkdownRenderer } from '../MarkdownRenderer';

afterEach(() => {
  cleanup();
  disposeHighlighter();
});

describe('B8: ```artifact and unlabeled code fences resolve their language and colour syntax', () => {
  it('highlights a JavaScript function wrapped in ```artifact as javascript instead of artifact (plain)', async () => {
    const content = [
      '```artifact',
      'function addNumbers(a, b) {',
      '  return a + b;',
      '}',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownRenderer content={content} />);

    await waitFor(() => {
      expect(screen.getByText('javascript')).toBeInTheDocument();
      expect(
        container.querySelectorAll('pre span:not(.rigrun-line-number)[style*="color"]').length,
      ).toBeGreaterThan(0);
    });

    expect(screen.queryByText(/artifact\s*\(plain\)/i)).toBeNull();
  });

  it('highlights an unlabeled JavaScript fence as javascript', async () => {
    const content = [
      '```',
      'const sum = (a, b) => a + b;',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownRenderer content={content} />);

    await waitFor(() => {
      expect(screen.getByText('javascript')).toBeInTheDocument();
      expect(
        container.querySelectorAll('pre span:not(.rigrun-line-number)[style*="color"]').length,
      ).toBeGreaterThan(0);
    });
  });

  it('falls back to text rather than artifact (plain) when ```artifact holds plain prose', async () => {
    const content = [
      '```artifact',
      'Just two plain words with no code markers.',
      '```',
    ].join('\n');

    render(<MarkdownRenderer content={content} />);

    await waitFor(() => {
      expect(screen.getByText('text')).toBeInTheDocument();
    });
    expect(screen.queryByText(/artifact/i)).toBeNull();
  });

  it('rescues code placed on the opening fence info line instead of rendering an empty TEXT block', async () => {
    const singleLineArtifactFence = [
      '```artifact v="1" id="art_add_numbers" nonce="0123456789abcdef0123456789abcdef" type="code" language="javascript" title="Add Numbers"> function addNumbers(a, b) { return a + b; } </artifact id="art_add_numbers">',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownRenderer content={singleLineArtifactFence} />);

    await waitFor(() => {
      expect(screen.getByText('javascript')).toBeInTheDocument();
      expect(container.textContent).toContain('function addNumbers(a, b)');
      expect(
        container.querySelectorAll('pre span:not(.rigrun-line-number)[style*="color"]').length,
      ).toBeGreaterThan(0);
    });
    expect(screen.queryByText(/^text$/i)).toBeNull();
  });

  it('promotes language="..." from ```artifact fence attributes and strips trailing </artifact> inside a fence', async () => {
    const attrFence = [
      '```artifact v="1" id="art_add_numbers" type="code" language="javascript" title="Add Numbers">',
      'return a + b;',
      '</artifact id="art_add_numbers">',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownRenderer content={attrFence} />);

    await waitFor(() => {
      expect(screen.getByText('javascript')).toBeInTheDocument();
      expect(container.textContent).toContain('return a + b;');
    });
    expect(container.textContent).not.toContain('</artifact');
  });
});
