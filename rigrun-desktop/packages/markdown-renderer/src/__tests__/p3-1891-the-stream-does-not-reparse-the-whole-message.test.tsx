// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1891 -- THE RENDER BUDGET GUARDED THE CHEAP HALF.
//
// `renderBudgetMs` guarded `renderStreaming`, the incremental path that parses
// one block at a time and is already cheap. The expensive half was an idle
// callback that ran `pipeline.processSync(normalizedContent)` -- the ENTIRE
// accumulated message -- on every chunk, discarded the result, and did it
// again on the next token. O(n^2) across a stream, unbudgeted.
//
// HOW THIS IS OBSERVED, and why it is not a timing test: the incremental path
// never hands the pipeline more than ONE block, by construction -- it splits
// on `\n\n+` and parses the pieces. The whole-message pre-warm handed it every
// block at once. So "did any parse receive a string containing a block
// boundary" separates the two exactly, with no clock in it.
//
// THE PROBE HAS TO SUPPLY `requestIdleCallback` ITSELF, and that is the half
// that would otherwise make this vacuous: jsdom does not define it, so the
// deleted code was already a no-op under vitest and a test that did not
// install one would pass against the defect. It is installed here as a
// SYNCHRONOUS runner, which is the least forgiving version -- if anything
// still schedules a whole-message parse, it happens before the assertion.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const parsed: string[] = [];

vi.mock('../pipeline', async () => {
  const actual = await vi.importActual<typeof import('../pipeline')>('../pipeline');
  return {
    ...actual,
    createPipeline: (options: Parameters<typeof actual.createPipeline>[0]) => {
      const real = actual.createPipeline(options);
      return {
        ...real,
        processSync: (markdown: string) => {
          parsed.push(markdown);
          return real.processSync(markdown);
        },
      };
    },
  };
});

import { MarkdownRenderer } from '../MarkdownRenderer';

// Four blocks, so a whole-message parse is unmistakably larger than any single
// block parse the incremental path can produce.
const BLOCKS = [
  'The first paragraph of the answer.',
  'A second paragraph, complete.',
  'A third paragraph, also complete.',
  'And the trailing one, still arriving',
];

type IdleHandle = number;
let idleRan = 0;

beforeEach(() => {
  parsed.length = 0;
  idleRan = 0;
  (globalThis as unknown as Record<string, unknown>).requestIdleCallback = (
    cb: (deadline: { didTimeout: boolean; timeRemaining: () => number }) => void,
  ): IdleHandle => {
    idleRan += 1;
    cb({ didTimeout: false, timeRemaining: () => 50 });
    return idleRan;
  };
  (globalThis as unknown as Record<string, unknown>).cancelIdleCallback = () => {};
});

afterEach(() => {
  cleanup();
  delete (globalThis as unknown as Record<string, unknown>).requestIdleCallback;
  delete (globalThis as unknown as Record<string, unknown>).cancelIdleCallback;
});

function streamTo(n: number) {
  // The message as it stands after n blocks have arrived.
  return BLOCKS.slice(0, n).join('\n\n');
}

describe('P3-1891 -- nothing parses the whole accumulated message during a stream', () => {
  it('never hands the pipeline more than one block while streaming', () => {
    const { rerender } = render(
      <MarkdownRenderer content={streamTo(1)} isStreaming />,
    );
    for (let n = 2; n <= BLOCKS.length; n++) {
      rerender(<MarkdownRenderer content={streamTo(n)} isStreaming />);
    }

    expect(parsed.length).toBeGreaterThan(0);
    const wholeMessageParses = parsed.filter((md) => /\n\n/.test(md));
    expect(wholeMessageParses).toEqual([]);
  });

  it('the probe is real: an idle runner IS installed and the renderer schedules nothing on it', () => {
    // Guards the vacuous reading of the case above. If this file ever stops
    // supplying requestIdleCallback, the first test passes for the wrong
    // reason and this one fails loudly instead.
    expect(typeof (globalThis as unknown as Record<string, unknown>).requestIdleCallback)
      .toBe('function');
    render(<MarkdownRenderer content={streamTo(3)} isStreaming />);
    expect(idleRan).toBe(0);
  });

  it('a settled message is still parsed in one pass, which is the budgeted path', () => {
    // The non-streaming render is SUPPOSED to parse the whole document once:
    // `renderFull` times it against renderBudgetMs and falls back to raw text.
    // Deleting the idle pre-warm must not have touched that.
    render(<MarkdownRenderer content={streamTo(4)} isStreaming={false} />);
    expect(parsed).toContain(streamTo(4));
  });
});
