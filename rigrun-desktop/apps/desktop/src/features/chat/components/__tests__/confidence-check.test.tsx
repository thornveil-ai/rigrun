// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ConfidenceCheck } from '../confidence-check';

// P1-5.
//
// go-server's internal/confidence had no production caller at all: the only
// import in the entire Go module was an offline benchmark binary. Wiring it to
// an HTTP endpoint would have moved that dead end one layer up unless
// something rendered it. This file is the guard that something does.

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    // P0-218: spread the real module so an export added to lib/api.ts cannot
    // silently vanish from this double. P3-372 is the cost of that: an export
    // nobody names is now the LIVE one, so both fetch-calling functions are
    // overridden below -- apiFetchRaw explicitly, even though nothing here
    // calls it today.
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://localhost:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const messages = [
  { id: 'm1', role: 'user', content: { type: 'text', text: 'Who invented the telephone?' } },
  { id: 'm2', role: 'assistant', content: { type: 'text', text: 'Thomas Edison invented it in 1876.' } },
];

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: (selector: (s: unknown) => unknown) => selector({ messages }),
}));

function renderCheck() {
  return render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
}

describe('ConfidenceCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers the check on an assistant answer', () => {
    renderCheck();
    expect(screen.getByRole('button', { name: /Check answer/i })).toBeTruthy();
  });

  it('sends the question and the answer to the confidence endpoint', async () => {
    apiFetchMock.mockResolvedValue({
      overall: 0.22, action: 'refuse', explanation: 'Contradicts known facts.',
      signals: [{ name: 'logprob_entropy', value: 0.2, weight: 0.1 }],
      signals_used: 1, duration_ms: 4200,
    });

    renderCheck();
    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    const [path, opts] = apiFetchMock.mock.calls[0] as [string, { body: string }];
    expect(path).toBe('/v1/chat/confidence');
    const body = JSON.parse(opts.body);
    // The question comes from the preceding user turn, not from this message.
    expect(body.query).toBe('Who invented the telephone?');
    expect(body.response).toBe('Thomas Edison invented it in 1876.');
  });

  it('shows the verdict, not a bare percentage', async () => {
    apiFetchMock.mockResolvedValue({
      overall: 0.22, action: 'refuse', explanation: 'Contradicts known facts.',
      signals: [{ name: 'logprob_entropy', value: 0.2, weight: 0.1 }],
      signals_used: 1, duration_ms: 4200,
    });
    renderCheck();

    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));

    // The headline is the verdict. The uncalibrated number stays in the
    // detail panel behind "Why?".
    await waitFor(() => expect(screen.getByText(/Likely unreliable/i)).toBeTruthy());
    expect(screen.queryByText(/22%/)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /Why\?/i }));
    await waitFor(() => expect(screen.getByText(/Contradicts known facts/i)).toBeTruthy());
    expect(screen.getByText(/22%/)).toBeTruthy();
  });

  it('a passing check does not claim the answer is verified', async () => {
    apiFetchMock.mockResolvedValue({
      overall: 0.91, action: 'pass', explanation: 'No issues detected.',
      signals: [{ name: 'logprob_entropy', value: 0.9, weight: 0.1 }],
      signals_used: 1, duration_ms: 4200,
    });
    renderCheck();

    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));

    await waitFor(() => expect(screen.getByText('No issues')).toBeTruthy());
    // The checker missed 2 of 20 hallucinations in benchmarking, so the
    // passing state must not read as a correctness guarantee.
    expect(screen.queryByText(/\bverified\b/i)).toBeNull();
    expect(screen.queryByText(/\bhigh confidence\b/i)).toBeNull();
  });

  it('a 200 with no signals array does not throw out of a render pass', async () => {
    // FINISH.md P0-294. `apiFetch<ConfidenceResponse>` is a cast over
    // `res.json()`; nothing validates it, and the panel maps `result.signals`
    // DURING RENDER. A body missing that array was a TypeError thrown from a
    // render, not a failed check -- so the one surface whose entire subject is
    // "say honestly whether the analysis ran" crashed instead of saying so.
    apiFetchMock.mockResolvedValue({ overall: 0.9, action: 'pass' });

    const thrown: unknown[] = [];
    const onError = (e: ErrorEvent) => { thrown.push(e.error ?? e.message); e.preventDefault(); };
    window.addEventListener('error', onError);
    try {
      renderCheck();
      await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());

      // EXPAND THE DETAIL PANEL. `result.signals.map(...)` lives behind the
      // "Why?" disclosure, so a test that stops at the badge never reaches the
      // dereference -- the first version of this case passed identically with
      // the guard deleted, which is a vacuous pass wearing a fix's name.
      await waitFor(() => expect(screen.getByRole('button', { name: /Why\?/i })).toBeTruthy());
      await userEvent.click(screen.getByRole('button', { name: /Why\?/i }));

      expect(thrown, 'a response without `signals` threw out of a render pass').toEqual([]);
      // And it still rendered something rather than a blank region.
      expect(document.body.textContent).not.toBe('');
    } finally {
      window.removeEventListener('error', onError);
    }
  });

  it('reports a failed check as a failure, never as a score', async () => {
    apiFetchMock.mockRejectedValue(new Error('judge backend unreachable'));
    renderCheck();

    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));

    await waitFor(() => expect(screen.getByText(/Could not check this answer/i)).toBeTruthy());
    // No fallback number is invented when the analysis did not run.
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.queryByText(/No issues found/i)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Mount guard.
//
// The tests above prove the component works. They do NOT prove it is on
// screen, and "works but nothing renders it" is precisely the defect P1-5 is
// about -- solving it inside the component would just move the dead end one
// layer further out.
//
// MessageBubble pulls in five stores and a streaming context, so rendering it
// here would be mostly mock scaffolding. This reads the source instead. It is
// a blunt instrument, but it fails the moment the mount is deleted, which is
// the property that matters.
// ---------------------------------------------------------------------------

describe('ConfidenceCheck is mounted in the message bubble', () => {
  // vitest runs from the rigrun-desktop package root.
  const source = readFileSync(
    join(process.cwd(), 'apps/desktop/src/features/chat/components/message-bubble.tsx'),
    'utf8',
  );

  it('is imported by message-bubble', () => {
    expect(source).toContain("from './confidence-check'");
  });

  it('is rendered for assistant messages', () => {
    expect(source).toContain('<ConfidenceCheck');
    const at = source.indexOf('<ConfidenceCheck');
    // Guarded by isAssistant so it never appears under a user turn.
    expect(source.slice(Math.max(0, at - 400), at)).toContain('isAssistant');
  });
});
