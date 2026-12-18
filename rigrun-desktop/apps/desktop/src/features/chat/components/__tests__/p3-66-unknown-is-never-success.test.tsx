// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-66 — an unknown status is never rendered as a success
//
// Every test here renders the REAL component and reads the REAL text a user
// would see. That matters because each of these defects was invisible from
// the store's side: the store held the right value and the component drew the
// wrong words.
//
// Three sites, one defect:
//
//   1. CodegenMessageBlock — a phase it did not recognise fell through
//      `?? 'complete'` into the else-arm "N files generated". So an absent
//      phase, the store's own 'idle', and any state the backend gains later
//      all rendered as a completed run.
//
//   2. CodegenMessageBlock — the backend sends the executed program's real
//      exit code on codegen.complete and nothing looked at it. A program that
//      exited 1 said "2 files generated". Here the app was TOLD the run
//      failed and said otherwise, which is worse than not knowing.
//
//   3. CodeModePanel — plan.CodeModeState.String() returns the literal
//      "Unknown" from its default arm; the STATE_COLORS lookup missed and
//      fell through `?? STATE_COLORS.Off`, so the server saying "I cannot
//      tell you the state" was drawn as "Off".
//
// Same family as P3-132 ('unknown' drawn as "Down"), P3-166 (never-measured
// drawn as "Healthy"), P3-188 (a fabricated last_check), P0-134 (a guess
// presented as a measurement) and P0-142 (a 200 read as "is answering").
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'codegen.phaseUnknown') return 'Execution state unknown';
      if (key === 'codegen.exitedNonZero') return `Generation failed (exit ${vars?.code})`;
      if (key === 'imagegen.statusUnknown') return 'Generation state unknown';
      return key;
    },
  }),
}));

import { CodegenMessageBlock } from '../codegen-message-block';
import { ImagegenMessageBlock } from '../imagegen-message-block';
import { CodeModePanel } from '../code-mode-panel';
import { useCodegenStore } from '@/stores/codegenStore';
import { useCodeModeStore } from '@/stores/codeModeStore';

const FILES = [
  {
    file_id: 'f1',
    filename: 'report.pdf',
    mime_type: 'application/pdf',
    size_bytes: 1024,
    url: '/v1/files/f1',
  },
  {
    file_id: 'f2',
    filename: 'chart.png',
    mime_type: 'image/png',
    size_bytes: 2048,
    url: '/v1/files/f2',
  },
];

afterEach(() => {
  cleanup();
  useCodegenStore.getState().reset();
});

describe('P3-66 (1): a codegen phase the block does not recognise is unknown', () => {
  it('renders unknown for an absent phase, not "0 files generated"', () => {
    render(<CodegenMessageBlock codegen={{ tool_use_id: 't1' }} />);

    expect(screen.getByText('Execution state unknown')).toBeInTheDocument();
    expect(screen.queryByText('0 files generated')).not.toBeInTheDocument();
  });

  it("renders unknown for the store's own 'idle'", () => {
    render(<CodegenMessageBlock codegen={{ tool_use_id: 't1', phase: 'idle' }} />);

    expect(screen.getByText('Execution state unknown')).toBeInTheDocument();
  });

  it('renders unknown for a phase the backend might gain later', () => {
    render(<CodegenMessageBlock codegen={{ tool_use_id: 't1', phase: 'queued' }} />);

    expect(screen.getByText('Execution state unknown')).toBeInTheDocument();
    expect(screen.queryByText(/files generated/)).not.toBeInTheDocument();
  });

  it('still renders the three real phases verbatim', () => {
    const { rerender } = render(
      <CodegenMessageBlock codegen={{ tool_use_id: 't1', phase: 'running' }} />,
    );
    expect(screen.getByText('Generating document...')).toBeInTheDocument();

    rerender(
      <CodegenMessageBlock
        codegen={{ tool_use_id: 't1', phase: 'error', error: 'boom' }}
      />,
    );
    expect(screen.getByText('Generation failed')).toBeInTheDocument();

    rerender(
      <CodegenMessageBlock
        codegen={{ tool_use_id: 't1', phase: 'complete', exit_code: 0, files: FILES }}
      />,
    );
    expect(screen.getByText('2 files generated')).toBeInTheDocument();
  });
});

describe('P3-66 (2): a non-zero exit code is a failure, not "N files generated"', () => {
  it('reports the failure and the code when the program exited non-zero', () => {
    render(
      <CodegenMessageBlock
        codegen={{
          tool_use_id: 't1',
          phase: 'complete',
          exit_code: 1,
          files: FILES,
          error: 'Traceback: ZeroDivisionError',
        }}
      />,
    );

    expect(screen.getByText('Generation failed (exit 1)')).toBeInTheDocument();
    // The pre-fix header. A crashed run announced as a successful one.
    expect(screen.queryByText('2 files generated')).not.toBeInTheDocument();
  });

  it('surfaces the error text on a non-zero exit, which used to be suppressed', () => {
    render(
      <CodegenMessageBlock
        codegen={{
          tool_use_id: 't1',
          phase: 'complete',
          exit_code: 2,
          files: FILES,
          error: 'Traceback: ZeroDivisionError',
        }}
      />,
    );

    // Pre-fix the error body was gated on `phase === 'error'`, so a run that
    // completed with a non-zero exit showed no diagnostic at all.
    expect(screen.getByText('Traceback: ZeroDivisionError')).toBeInTheDocument();
  });

  it('says unknown, not success, when no exit code was recorded', () => {
    render(
      <CodegenMessageBlock
        codegen={{ tool_use_id: 't1', phase: 'complete', files: FILES }}
      />,
    );

    // Absent is not zero. A message persisted before the exit code was
    // carried cannot be claimed as a successful run.
    expect(screen.getByText('Execution state unknown')).toBeInTheDocument();
    expect(screen.queryByText('2 files generated')).not.toBeInTheDocument();
  });

  it('reads the exit code from the live store while a run is streaming', () => {
    useCodegenStore.getState().startCodegen(
      { tool_use_id: 'live', code_preview: 'print(1/0)' },
      'msg-1',
    );
    useCodegenStore.getState().completeCodegen({
      tool_use_id: 'live',
      exit_code: 3,
      duration_ms: 120,
      files_count: 0,
    });

    render(<CodegenMessageBlock codegen={{ tool_use_id: 'live', error: 'crashed' }} />);

    expect(screen.getByText('Generation failed (exit 3)')).toBeInTheDocument();
  });
});

describe('P3-66 (2b): an imagegen status the block does not recognise is unknown', () => {
  // Same `?? 'complete'` shape as the codegen phase, one component over.
  // Reconstruction from persisted metadata defaulted an absent status to
  // 'complete', and because the image grid is ALSO gated on having images,
  // the result was a block that claimed a finished generation and then showed
  // nothing at all to back the claim.
  it('says unknown for an absent status instead of silently claiming complete', () => {
    render(<ImagegenMessageBlock imagegen={{ generation_id: 'g1', prompt: 'a cat' }} />);

    expect(screen.getByText('Generation state unknown')).toBeInTheDocument();
  });

  it('says unknown for a status the backend might gain later', () => {
    render(
      <ImagegenMessageBlock imagegen={{ generation_id: 'g1', status: 'queued' }} />,
    );

    expect(screen.getByText('Generation state unknown')).toBeInTheDocument();
  });

  it('still renders a real completed generation', () => {
    render(
      <ImagegenMessageBlock
        imagegen={{
          generation_id: 'g1',
          status: 'complete',
          prompt: 'a cat',
          images: [{ file_id: 'i1', width: 512, height: 512 }],
        }}
      />,
    );

    expect(screen.queryByText('Generation state unknown')).not.toBeInTheDocument();
    expect(screen.getByLabelText('View generated image 1')).toBeInTheDocument();
  });

  it('still renders a real error', () => {
    render(
      <ImagegenMessageBlock
        imagegen={{ generation_id: 'g1', status: 'error', error: 'provider down' }}
      />,
    );

    expect(screen.getByText('Image generation failed')).toBeInTheDocument();
    expect(screen.queryByText('Generation state unknown')).not.toBeInTheDocument();
  });
});

describe('P3-66 (3): the code mode panel does not draw an unknown state as Off', () => {
  beforeEach(() => {
    useCodeModeStore.getState().reset();
    // The panel fetches on mount (see below); keep that request inert here so
    // these assertions are about the state the store already holds.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 500 })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useCodeModeStore.getState().reset();
  });

  it('labels the backend\'s literal "Unknown" as unknown', async () => {
    useCodeModeStore.setState({ state: 'Unknown', active: true, summary: '' });

    render(<CodeModePanel />);

    expect(screen.getByText('State unknown')).toBeInTheDocument();
    expect(screen.queryByText('Off')).not.toBeInTheDocument();
  });

  it('still labels a real Off as Off', () => {
    useCodeModeStore.setState({ state: 'Off', active: false, summary: '' });

    render(<CodeModePanel />);

    expect(screen.getByText('Off')).toBeInTheDocument();
    expect(screen.queryByText('State unknown')).not.toBeInTheDocument();
  });
});

describe('P3-66 (4): opening the code mode panel asks the backend what it is doing', () => {
  beforeEach(() => {
    useCodeModeStore.getState().reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useCodeModeStore.getState().stopPolling();
    useCodeModeStore.getState().reset();
  });

  it('reflects a run already in flight instead of showing Off', async () => {
    // The backend is mid-Executing; the user opens the panel for the first
    // time. Pre-fix `fetchStatus` had zero production callers, so the store
    // sat at its initial 'Off' and the panel said code mode was not running
    // over a server that was actively executing a plan.
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            state: 'Executing',
            active: true,
            summary: 'Running step 2 of 4',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<CodeModePanel />);

    await waitFor(() => {
      expect(useCodeModeStore.getState().state).toBe('Executing');
    });
    expect(fetchMock).toHaveBeenCalled();
    // P0-1631/P0-1650 widened this panel's blast radius: it now also reads
    // /health, because the badge no longer answers "can this feature work" and
    // something has to. `calls[0]` was asserting the ORDER of two unrelated
    // requests, which is not what P3-66 is about — the row is that the panel
    // asks the backend what it is doing at all. Assert that, over every call.
    const asked = fetchMock.mock.calls.some((c) => String(c[0]).includes('/code/mode'));
    expect(asked).toBe(true);
    expect(await screen.findByText('Executing')).toBeInTheDocument();
  });
});
