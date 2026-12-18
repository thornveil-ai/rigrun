// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-223 — a displayed split is measured or absent.
//
// The Usage tab read `total_tokens` off /streaming/metrics, which it correctly
// got, and then manufactured everything else on top of it:
//
//     inputTokens:  Math.round(sessionTokens * 0.64)
//     outputTokens: Math.round(sessionTokens * 0.36)
//     sessionTokens: metrics?.total_tokens || totalMessages * 200
//     sessionSaved:  sessionTokens * 0.000015
//
// under a heading reading "Token Breakdown (estimated)". A fixed 64/36 ratio is
// not a measurement of anything, and the word "estimated" is what let it pass —
// the same shape as the fabricated VRAM's "detected by backend detector": a
// disclaimer that makes an invention read as a rounded truth.
//
// WHY THE FIXTURE IS 200 / 800 AND NOT SOMETHING ROUND
// ----------------------------------------------------
// A 1,000-token turn split 200/800 is the one shape where the truth and the
// heuristic cannot be confused: the retired ratio produces 640/360, which is
// not merely wrong but INVERTED. A 50/50 or 640/360 fixture would pass against
// the bug.
//
// The three assertions are the three ways the fabrication could come back:
//   1. the split shown is the server's, not a ratio of the total;
//   2. a server that reports a total but no split gets a stated ABSENCE, not a
//      ratio applied to the total it did report;
//   3. a server that does not answer at all gets a stated absence, not a zero
//      and not a message-count guess.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, screen, waitFor } from '@testing-library/react';

let metricsResponse: unknown = null;
let metricsRejects = false;

// P0-218 (45C's gate): the module is SPREAD, not hand-listed.
//
// A hand-listed factory silently deletes every export it forgot, so a component
// that later reaches for one gets `undefined` and the test goes green on a
// module that is mostly missing. Spreading `importOriginal()` keeps the other
// ~30 exports real.
//
// `apiFetchRaw` is then overridden EXPLICITLY, and that is not tidiness. Under
// `...actual` an export nobody names stays LIVE, and `apiFetch`/`apiFetchRaw`
// are the only two functions in `lib/api.ts` that touch `fetch` — so leaving
// `apiFetchRaw` spread-through leaves a real network call reachable from a unit
// test. It is stubbed to THROW rather than to resolve: this file has no
// business calling it, and a silent resolve would hide that it did.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (!path.includes('/streaming/metrics')) throw new Error(`unexpected path ${path}`);
      if (metricsRejects) throw new Error('backend unreachable');
      return metricsResponse;
    }),
    apiFetchRaw: vi.fn(async (path: string) => {
      throw new Error(
        `p0-223 test: apiFetchRaw(${path}) reached the network. Nothing in the Usage tab `
        + 'should call it; if that changed, stub it deliberately rather than letting the real '
        + 'one through.',
      );
    }),
  };
});

const DEFAULT_MESSAGES = [
  { role: 'user', content: 'a' },
  { role: 'assistant', content: 'b', model: 'gemma3:4b' },
  { role: 'assistant', content: 'c', model: 'gemma3:4b' },
  { role: 'assistant', content: 'd', model: 'gemma3:4b' },
];
let storeMessages = DEFAULT_MESSAGES;

// Three assistant messages, so the retired `totalMessages * 200` fallback would
// have produced a very specific wrong number (600) if it came back.
vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      activeConversation: { model: 'gemma3:4b' },
      messages: storeMessages,
    }),
}));

// eslint-disable-next-line import/first
import { SettingsUsageTab } from '../settings-usage-tab';

beforeEach(() => {
  metricsResponse = null;
  metricsRejects = false;
  storeMessages = DEFAULT_MESSAGES;
});
afterEach(() => cleanup());

describe('P0-223 — the Usage tab shows the measured split or says it has none', () => {
  it('renders the server-reported halves, not a ratio of the total', async () => {
    metricsResponse = {
      total_tokens: 1000,
      total_prompt_tokens: 200,
      total_completion_tokens: 800,
    };

    render(<SettingsUsageTab />);

    await waitFor(() => {
      expect(screen.getByText('200')).toBeTruthy();
    });
    expect(screen.getByText('800')).toBeTruthy();

    // The retired heuristic's output for this turn. Its ABSENCE is the finding.
    expect(screen.queryByText('640')).toBeNull();
    expect(screen.queryByText('360')).toBeNull();

    // And no invented price anywhere.
    expect(document.body.textContent).not.toMatch(/saved/i);
  });

  it('states the split is absent when the server reports a total but no halves', async () => {
    metricsResponse = { total_tokens: 1000 };

    render(<SettingsUsageTab />);

    // The total IS measured and IS shown.
    await waitFor(() => {
      expect(screen.getByText('1,000')).toBeTruthy();
    });
    // The split is not, and nothing is derived from the total.
    expect(screen.getByText('Not reported by this server')).toBeTruthy();
    expect(screen.queryByText('640')).toBeNull();
    expect(screen.queryByText('360')).toBeNull();
  });

  it('says the server did not answer rather than showing a guess', async () => {
    metricsRejects = true;

    render(<SettingsUsageTab />);

    await waitFor(() => {
      expect(screen.getAllByText('Server did not answer').length).toBeGreaterThan(0);
    });
    // `totalMessages * 200` with three assistant messages produced this exact
    // number out of nothing.
    expect(screen.queryByText('600')).toBeNull();
    expect(document.body.textContent).not.toMatch(/estimated/i);
  });

  it('the spend row claims only what it knows', async () => {
    metricsResponse = { total_tokens: 100 };
    render(<SettingsUsageTab />);
    await waitFor(() => {
      expect(screen.getByText('100')).toBeTruthy();
    });
    expect(screen.queryByText(/nothing left this machine/i)).toBeNull();
    expect(screen.getByText('Paid API spend')).toBeTruthy();
    expect(screen.getByText('No paid API calls')).toBeTruthy();
  });

  it('one reply is counted as one reply', async () => {
    metricsResponse = { total_tokens: 100 };
    storeMessages = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b', model: 'gemma3:4b' },
    ];
    render(<SettingsUsageTab />);
    await waitFor(() => {
      expect(screen.getByText('100')).toBeTruthy();
    });
    expect(screen.getByText('Replies in this chat')).toBeTruthy();
    expect(screen.getByText('1 reply')).toBeTruthy();
  });
});
