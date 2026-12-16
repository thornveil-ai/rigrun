// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const highlightMock = vi.hoisted(() =>
  vi.fn(async (opts: { code: string }) => ({
    html: `<pre><code>HL:${opts.code.length}</code></pre>`,
    grammarLoaded: true,
  })),
);

vi.mock('@rigrun/syntax-highlighter', () => ({ highlight: highlightMock }));

import { HighlightedCode } from '../components/CodeBlock';
import { HIGHLIGHT_MAX_CHARS, HIGHLIGHT_MAX_LINES } from '../components/useHighlightedHtml';

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  highlightMock.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('code highlighting is bounded', () => {
  it('highlights ordinary code once', async () => {
    const { container } = render(<HighlightedCode code="print(1)" language="python" />);
    await flush();
    expect(highlightMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('HL:8');
  });

  it('does not call the highlighter above the character cap', async () => {
    const { container } = render(
      <HighlightedCode code={'x'.repeat(HIGHLIGHT_MAX_CHARS + 1)} language="python" />,
    );
    await flush();
    expect(highlightMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-highlighted="false"]')).not.toBeNull();
  });

  it('does not call the highlighter above the line cap', async () => {
    render(<HighlightedCode code={'a\n'.repeat(HIGHLIGHT_MAX_LINES + 1)} language="python" />);
    await flush();
    expect(highlightMock).not.toHaveBeenCalled();
  });

  it('does not highlight while streaming, then highlights once when streaming ends', async () => {
    const { rerender } = render(<HighlightedCode code="a" language="python" isStreaming />);
    for (let i = 2; i <= 50; i++) {
      rerender(<HighlightedCode code={'a'.repeat(i)} language="python" isStreaming />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
    }
    expect(highlightMock).not.toHaveBeenCalled();
    rerender(<HighlightedCode code={'a'.repeat(50)} language="python" />);
    await flush();
    expect(highlightMock).toHaveBeenCalledTimes(1);
  });

  it('debounces rapid code changes outside streaming', async () => {
    const { rerender } = render(<HighlightedCode code="a" language="python" />);
    await flush();
    highlightMock.mockClear();
    for (let i = 2; i <= 50; i++) {
      rerender(<HighlightedCode code={'a'.repeat(i)} language="python" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
    }
    await flush();
    expect(highlightMock.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('does not re-highlight an unchanged string on re-render', async () => {
    const { rerender } = render(<HighlightedCode code="same" language="python" />);
    await flush();
    rerender(<HighlightedCode code="same" language="python" className="other" />);
    rerender(<HighlightedCode code="same" language="python" className="third" />);
    await flush();
    expect(highlightMock).toHaveBeenCalledTimes(1);
  });
});
