// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-104 and P3-103 -- the two ways this badge could lie.
//
// P3-104. A completed research turn's VISIBLE text is a navigation stub:
// "I completed my research on ... and found 28 sources across 56 search
// queries in 11m 02s. Click the report panel on the right to read the full
// analysis." The 1,982-word report lives in `metadata.research.reportMarkdown`
// and was never passed -- the component read `messageText(message.content)`.
// Had the request succeeded it would almost certainly have returned "No issues
// found" on a sentence containing no factual claims, and a user would
// reasonably read that badge as "the research checked out". It did not
// succeed, because research assistant messages carry no `model`: the backend
// answered 400 and the user got "Bad request. Please check your input" with a
// Retry that could never work, on exactly the answers most worth checking.
//
// P3-103. A live run rendered "No issues found - 100%" from ONE signal out of
// eight, at weight 0.10. The warrant this component's own header cites --
// AUROC 0.954, verdict right 90% of the time -- was measured on the ENSEMBLE,
// and `signals_used` had no denominator on the wire, so 1-of-1 and 1-of-8 were
// the same number and both were spent inside a collapsed detail panel.
//
// The last cases in each block are the mutation guards: a fix that always
// degrades the wording, or that never offers the check, would pass the rest.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://localhost:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const REPORT = '## Findings\n\nThe 1876 patent was granted to Alexander Graham Bell.';
const STUB =
  'I completed my research on the telephone and found 28 sources across 56 ' +
  'search queries in 11m 02s. Click the report panel on the right to read the full analysis.';

let messages: unknown[] = [];
let served: string | null = null;

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: (selector: (s: unknown) => unknown) => selector({ messages }),
}));
vi.mock('@/stores/modelStore', () => ({
  useModelStore: (selector: (s: unknown) => unknown) => selector({ servedModel: served }),
}));

import { ConfidenceCheck } from '../confidence-check';

function researchTurn() {
  return [
    { id: 'm1', role: 'user', content: { type: 'text', text: 'Who invented the telephone?' } },
    {
      id: 'm2',
      role: 'assistant',
      content: { type: 'text', text: STUB },
      metadata: { research: { reportMarkdown: REPORT, title: 'Telephone' } },
    },
  ];
}

function scored(over: Record<string, unknown> = {}) {
  return {
    overall: 1,
    action: 'pass',
    explanation: 'Confidence: 100% (pass)',
    signals: [{ name: 'logprob_entropy', value: 1, weight: 0.1 }],
    signals_used: 1,
    signals_attempted: 8,
    duration_ms: 1200,
    ...over,
  };
}

async function clickCheck() {
  await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));
}

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  messages = researchTurn();
  served = 'gemma4:e4b';
});

describe('P3-104 the checker reads the report, not the navigation stub', () => {
  it('sends the report body, not just "click the panel on the right"', async () => {
    apiFetchMock.mockResolvedValue(scored({ signals_attempted: 1 }));
    render(<ConfidenceCheck messageId="m2" model={null} conversationId="c1" />);
    await clickCheck();
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    const body = JSON.parse((apiFetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body.response).toContain('Alexander Graham Bell');
    expect(body.response).toContain('1876 patent');
  });

  it('sends a real judge model when the research message carries none', async () => {
    apiFetchMock.mockResolvedValue(scored({ signals_attempted: 1 }));
    render(<ConfidenceCheck messageId="m2" model={null} conversationId="c1" />);
    await clickCheck();
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    const body = JSON.parse((apiFetchMock.mock.calls[0][1] as { body: string }).body);
    expect(body.model).toBe('gemma4:e4b');
    expect(body.model).not.toBe('');
  });

  it('is not offered at all when nothing can judge it', () => {
    served = null;
    render(<ConfidenceCheck messageId="m2" model={null} conversationId="c1" />);
    // A permanently-failing button behind a Retry that can never succeed is
    // worse than no button: the user supplied no input and nothing about the
    // message will ever change.
    expect(screen.queryByRole('button', { name: /Check answer/i })).toBeNull();
  });

  it('still offers the check on an ordinary answer with a model', () => {
    messages = [
      { id: 'm1', role: 'user', content: { type: 'text', text: 'Who invented the telephone?' } },
      { id: 'm2', role: 'assistant', content: { type: 'text', text: 'Bell, in 1876.' } },
    ];
    render(<ConfidenceCheck messageId="m2" model="gemma4:26b" conversationId="c1" />);
    expect(screen.getByRole('button', { name: /Check answer/i })).toBeTruthy();
  });
});

describe('P3-103 the verdict degrades when the ensemble did not run', () => {
  it('a partial pass is distinguishable from a full one', async () => {
    // The CHIP is the same three words either way now (owner, 2026-09-23).
    // What P3-103 forbids is the two states rendering IDENTICALLY, so the
    // property under test is the difference, not the sentence that used to
    // carry it.
    apiFetchMock.mockResolvedValue(scored());
    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    await clickCheck();
    await screen.findByText('No issues');
    // 1 of 8 ran, and the shortfall is on the visible line.
    await screen.findByText('1/8');
  });

  it('states the coverage on the visible line, not only inside "Why?"', async () => {
    apiFetchMock.mockResolvedValue(scored());
    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    await clickCheck();
    // Present BEFORE the detail panel is expanded. Compact now, but present:
    // the coverage may be terse, it may not be absent.
    await screen.findByText('1/8');
    expect(screen.queryByRole('button', { name: /Hide detail/i })).toBeNull();
  });

  it('leaves the wording alone when every signal ran', async () => {
    apiFetchMock.mockResolvedValue(scored({ signals_used: 8, signals_attempted: 8 }));
    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    await clickCheck();
    await screen.findByText('No issues');
    // No shortfall, so no marker at all -- this is the half that makes the
    // partial case above legible.
    expect(screen.queryByText('8/8')).toBeNull();
    expect(screen.queryByText(/checks ran/i)).toBeNull();
  });

  it('leaves the wording alone when the backend sends no denominator', async () => {
    // An older backend omits signals_attempted. Absent is not complete, but it
    // is not evidence of a shortfall either -- weakening on a guess would be
    // the same mistake one level up.
    const s = scored();
    delete (s as Record<string, unknown>).signals_attempted;
    apiFetchMock.mockResolvedValue(s);
    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    await clickCheck();
    await screen.findByText('No issues');
    expect(screen.queryByText(/\/8$/)).toBeNull();
  });
});
