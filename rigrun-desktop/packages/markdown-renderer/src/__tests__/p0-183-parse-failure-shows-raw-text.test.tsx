// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-183, second half -- the renderer's OTHER way to show nothing.
//
// `parseMarkdown` swallows every throw out of the unified pipeline and returns
// null. `renderFull` then did:
//
//     setBudgetExceeded(false);
//     setRenderedContent(result);     // result === null
//
// ...and the component's own raw-text fallback was gated on `budgetExceeded`,
// so it could never fire for the one failure it was written to survive. A
// message with content rendered an EMPTY DIV, and nothing anywhere said so.
//
// That is the same defect class as the artifact stripper this row is about: a
// catch that turns a parse failure into deleted evidence. It is fixed the same
// way -- the text is shown verbatim instead of vanishing -- and it is asserted
// here through the real component, with the pipeline forced to throw.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

let pipelineThrows = false;

vi.mock('../pipeline', async () => {
  const actual = await vi.importActual<typeof import('../pipeline')>('../pipeline');
  return {
    ...actual,
    createPipeline: (options: Parameters<typeof actual.createPipeline>[0]) => {
      const real = actual.createPipeline(options);
      return {
        ...real,
        processSync: (markdown: string) => {
          if (pipelineThrows) {
            throw new TypeError('forced pipeline failure');
          }
          return real.processSync(markdown);
        },
      };
    },
  };
});

import { MarkdownRenderer } from '../MarkdownRenderer';

const ANSWER = [
  'Here is the function:',
  '',
  '```python',
  'def greet(name):',
  '    return name',
  '```',
  '',
].join('\n');

beforeEach(() => {
  pipelineThrows = false;
});

afterEach(() => {
  cleanup();
});

describe('P0-183: a pipeline throw shows the text, never an empty bubble', () => {
  it('renders normally when the pipeline works (control)', async () => {
    const { container } = render(
      <MarkdownRenderer content={ANSWER} isStreaming={false} renderBudgetMs={32} />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll('pre').length).toBeGreaterThan(0),
    );
    expect(container.querySelector('.rigrun-markdown-raw')).toBeNull();
  });

  it('falls back to raw text when the pipeline throws (non-streaming)', async () => {
    pipelineThrows = true;
    const { container } = render(
      <MarkdownRenderer content={ANSWER} isStreaming={false} renderBudgetMs={32} />,
    );

    await waitFor(() =>
      expect(container.querySelector('.rigrun-markdown-raw')).not.toBeNull(),
    );
    // The whole answer survives, code included. Before the fix this was ''.
    expect(container.textContent).toContain('def greet(name):');
    expect(container.textContent).toContain('Here is the function:');
  });

  it('falls back to raw text when the pipeline throws (streaming)', async () => {
    pipelineThrows = true;
    const { container } = render(
      <MarkdownRenderer content={ANSWER} isStreaming renderBudgetMs={16} />,
    );

    await waitFor(() =>
      expect(container.querySelector('.rigrun-markdown-raw')).not.toBeNull(),
    );
    expect(container.textContent).toContain('def greet(name):');
  });

  it('never renders an empty element for non-empty content', async () => {
    pipelineThrows = true;
    const { container } = render(
      <MarkdownRenderer content={ANSWER} isStreaming={false} renderBudgetMs={32} />,
    );
    await waitFor(() => expect(container.textContent?.length ?? 0).toBeGreaterThan(0));
  });
});
