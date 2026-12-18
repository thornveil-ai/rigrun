// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ThinkingBlock } from '../thinking-block';

/**
 * A reasoning trace must not end by restating the reply it sits above.
 *
 * Owner, 2026-09-23, comparing against claude.ai. Expanding "Analyzed the
 * request" on a one-line lookup showed the model narrating its own
 * instructions, announcing it was ready to answer, and then GIVING the answer
 * -- which the app renders again, in full, two lines below. The reader is
 * shown the same sentence twice and told the first one is reasoning.
 *
 * The rule is deliberately narrow: an exact trailing match, nothing else. A
 * trace that reasons ABOUT the answer mid-stream keeps every word.
 */
describe('a thinking trace does not restate the answer below it', () => {
  const expand = () => fireEvent.click(screen.getByRole('button'));

  it('drops a tail that repeats the reply verbatim', () => {
    render(
      <ThinkingBlock
        thinking={'Weighing the options here.\n\nTokyo.'}
        summary="Analyzed the request"
        answer="Tokyo."
      />,
    );
    expand();
    expect(screen.getByText(/Weighing the options here/)).toBeTruthy();
    // The reply itself is rendered by the message, not by the trace.
    expect(screen.queryByText('Tokyo.')).toBeNull();
  });

  it('keeps the answer when it appears mid-trace rather than at the end', () => {
    render(
      <ThinkingBlock
        thinking={'Tokyo. But let me double-check the prefecture question first.'}
        summary="Analyzed the request"
        answer="Tokyo."
      />,
    );
    expand();
    expect(screen.getByText(/double-check the prefecture/)).toBeTruthy();
  });

  it('leaves the trace alone when no answer is supplied', () => {
    render(
      <ThinkingBlock thinking={'Weighing the options.\n\nTokyo.'} summary="Analyzed the request" />,
    );
    expand();
    expect(screen.getByText(/Weighing the options/)).toBeTruthy();
    // THE CONTROL. Same trace, same render path, no `answer`: the tail is
    // still there. So the first case's absence is this rule doing the work
    // and not the component failing to render at all.
    expect(screen.getByText(/Tokyo\./)).toBeTruthy();
  });

  it('becomes a static label when the trace was nothing but the answer', () => {
    // Nothing is left behind the disclosure, and the component's existing rule
    // says a disclosure that discloses nothing must not look interactive.
    render(<ThinkingBlock thinking={'Tokyo.'} summary="Analyzed the request" answer="Tokyo." />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Analyzed the request')).toBeTruthy();
  });
});
