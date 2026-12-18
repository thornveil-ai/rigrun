// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ToolCallBlock, extractToolOutputPreview } from '../tool-call-block';

const FIB_300 = '222232244629420445529739893461909967206666939096499764990979600';

describe('BB5 — ToolCallBlock displays stdout preview under collapsed tool row by default', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the exact 300th Fibonacci number from CodeInterpreter JSON stdout without expanding', () => {
    render(
      <ToolCallBlock
        toolCall={{
          id: 'tc_fib300',
          toolName: 'CodeInterpreter',
          input: { code: 'a,b=0,1\nfor _ in range(300): a,b=b,a+b\nprint(a)' },
          output: JSON.stringify({
            exit_code: 0,
            stdout: `${FIB_300}\n`,
            stderr: '',
            files: [],
          }),
          status: 'complete',
          durationMs: 1400,
        }}
      />,
    );

    const preview = screen.getByTestId('tool-call-output-preview');
    expect(preview.textContent).toBe(FIB_300);
    // Row remains collapsed (Input JSON is not expanded yet)
    expect(screen.queryByText('Input')).toBeNull();
  });

  it('caps the default preview at 4 lines and lets the user expand to see the full output', () => {
    const lines = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6'];
    render(
      <ToolCallBlock
        toolCall={{
          id: 'tc_multiline',
          toolName: 'Bash',
          input: { command: 'seq 1 6' },
          output: lines.join('\n'),
          status: 'complete',
          durationMs: 80,
        }}
      />,
    );

    const preview = screen.getByTestId('tool-call-output-preview');
    expect(preview.textContent).toContain('line 1');
    expect(preview.textContent).toContain('line 4');
    expect(preview.textContent).not.toContain('line 5');

    const expandBtn = screen.getByRole('button', { name: /Show full output \(\+2\)/i });
    fireEvent.click(expandBtn);

    expect(screen.queryByTestId('tool-call-output-preview')).toBeNull();
    expect(screen.getByText(/line 6/)).toBeTruthy();
  });

  it('omits the stdout preview when CodeInterpreter printed nothing (empty stdout JSON envelope)', () => {
    expect(
      extractToolOutputPreview(
        JSON.stringify({
          exit_code: 0,
          stdout: '',
          stderr: '',
          files: [],
          note: 'The code ran and printed nothing.',
        }),
      ),
    ).toBeNull();

    render(
      <ToolCallBlock
        toolCall={{
          id: 'tc_empty',
          toolName: 'CodeInterpreter',
          input: { code: 'x = 1 + 1' },
          output: JSON.stringify({ exit_code: 0, stdout: '', stderr: '', files: [], note: 'nothing printed' }),
          status: 'complete',
          durationMs: 250,
        }}
      />,
    );

    expect(screen.queryByTestId('tool-call-output-preview')).toBeNull();
  });

  it('omits the stdout preview when the tool did not run (rejected/timed out)', () => {
    render(
      <ToolCallBlock
        toolCall={{
          id: 'tc_rejected',
          toolName: 'CodeInterpreter',
          input: { code: 'print(1)' },
          output: 'Declined by user',
          status: 'error',
          isError: true,
          outcome: 'rejected',
        }}
      />,
    );

    expect(screen.queryByTestId('tool-call-output-preview')).toBeNull();
  });

  it('keeps non-execution inspection tools (like read_file) compact when collapsed', () => {
    render(
      <ToolCallBlock
        toolCall={{
          id: 'tc_read',
          toolName: 'read_file',
          input: { path: '/srv/rigrun/go-server/internal/chat/artifact.go' },
          output: 'package chat\n\ntype Artifact struct { /* ... */ }',
          status: 'complete',
          durationMs: 450,
        }}
      />,
    );

    expect(screen.queryByTestId('tool-call-output-preview')).toBeNull();
  });
});

describe('collapsed preview shows failures next to stdout', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows exit code and the first two stderr lines, as plain text, after stdout', () => {
    render(
      <ToolCallBlock
        toolCall={{
          id: 'tc_crash',
          toolName: 'CodeInterpreter',
          input: { code: 'print(1)\nraise ValueError("<b>bad</b>")' },
          output: JSON.stringify({
            exit_code: 1,
            stdout: 'partial result\n',
            stderr: 'Traceback (most recent call last):\nValueError: <b>bad</b>\nthird line\n',
            files: [],
          }),
          status: 'complete',
          durationMs: 120,
        }}
      />,
    );

    const preview = screen.getByTestId('tool-call-output-preview');
    expect(preview.textContent).toContain('partial result');
    const failure = screen.getByTestId('tool-call-failure-preview');
    expect(failure.textContent).toBe('exit 1\nTraceback (most recent call last):\nValueError: <b>bad</b>');
    expect(failure.querySelector('b')).toBeNull();
    expect(failure.getAttribute('style')).toContain('var(--c-danger-hover)');
  });

  it('shows no failure line for a clean exit', () => {
    const p = extractToolOutputPreview(JSON.stringify({ exit_code: 0, stdout: 'ok', stderr: '' }));
    expect(p?.failureText).toBeUndefined();
  });

  it('still previews a crash that printed nothing', () => {
    const p = extractToolOutputPreview(JSON.stringify({ exit_code: 2, stdout: '', stderr: 'boom' }));
    expect(p).toEqual({ text: '', hiddenLines: 0, truncatedLine: false, failureText: 'exit 2\nboom' });
  });
});
