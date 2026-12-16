// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 9.2 -- a control labelled "Why?" that could not answer.
 *
 * Expanding it listed every signal as `name: 84% (weight 0.22)` and left the
 * reader to work out which one produced the verdict. They cannot, and not for
 * want of attention: THE FUSION IS NOT A WEIGHTED AVERAGE. Three mechanisms
 * move the number and none of them is visible in a column of percentages --
 * the lowest signal heavy enough to count is blended in at a fixed share, one
 * below the veto threshold caps the result outright, and a wide spread
 * penalises the whole thing. A reader averaging the weights by hand gets a
 * different number from the one on screen, with nothing to explain the gap.
 *
 * The server now reports which rule fired, computed in the function that
 * applies it. This is the client half: that the panel SAYS it, names the
 * signal responsible, and states the rule using the thresholds that arrived
 * with the verdict rather than a second copy of them.
 *
 * WHAT IS DELIBERATELY NOT ASSERTED: the wording. What matters is that the
 * deciding signal is named and the mechanism is stated; the sentence around
 * them is free to change.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useConversationStore } from '@/stores/conversationStore';
import { useModelStore } from '@/stores/modelStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';
import type { Message } from '@rigrun/chat-engine';
import { ConfidenceCheck } from '@/features/chat/components/confidence-check';

/** The thresholds the fusion actually uses, as the server sends them. */
const RULES = {
  min_significant_weight: 0.15,
  veto_threshold: 0.25,
  veto_ceiling: 0.4,
  min_pull_share: 0.3,
};

function answer(shaping: Record<string, unknown> | null) {
  return {
    overall: 0.4,
    action: 'verify',
    explanation: 'The answer contains claims the retrieved documents do not support.',
    signals: [
      { name: 'rag_grounding', value: 0.12, weight: 0.32 },
      { name: 'self_consistency', value: 0.97, weight: 0.24 },
      { name: 'logprob_entropy', value: 0.91, weight: 0.1 },
    ],
    signals_used: 3,
    signals_attempted: 3,
    domain: 'factual',
    model: 'gemma4:12b',
    duration_ms: 812,
    ...(shaping ? { shaping } : {}),
  };
}

async function expandWhy(shaping: Record<string, unknown> | null) {
  apiFetch.mockResolvedValue(answer(shaping));
  render(<ConfidenceCheck messageId="m1" model="gemma4:12b" conversationId="c1" />);
  fireEvent.click(await screen.findByRole('button', { name: /Check answer/i }));
  const why = await screen.findByRole('button', { name: /^Why\?$/ });
  fireEvent.click(why);
  await waitFor(() => expect(screen.getByText(/Score \d+%/)).toBeTruthy());
}

beforeEach(() => {
  apiFetch.mockReset();
  seedStore(useConversationStore, {
    messages: [
      {
        id: 'q1',
        conversation_id: 'c1',
        parent_id: null,
        active_child_id: 'm1',
        role: 'user',
        content: { type: 'text', text: 'Who was granted the 1876 patent?' },
        created_at: '2026-09-01T10:00:00Z',
        status: 'delivered',
        metadata: null,
      } as Message,
      {
        id: 'm1',
        conversation_id: 'c1',
        parent_id: 'q1',
        active_child_id: null,
        role: 'assistant',
        content: { type: 'text', text: 'Answer under test.' },
        created_at: '2026-09-01T10:00:01Z',
        status: 'delivered',
        metadata: null,
      } as Message,
    ],
  });
  seedStore(useModelStore, { servedModel: 'gemma4:12b' });
});
afterEach(cleanup);

describe('"Why?" names the thing that decided the verdict', () => {
  it('names the signal that vetoed, and the rule it triggered', async () => {
    await expandWhy({
      ...RULES,
      weighted_average: 0.64,
      limiting_signal: 'rag_grounding',
      limiting_value: 0.12,
      veto_signal: 'rag_grounding',
      disagreement: true,
    });

    const said = screen.getByTestId('confidence-what-decided').textContent ?? '';
    // The signal responsible, in the form the panel prints signal names.
    expect(said, 'the deciding signal is not named').toMatch(/rag grounding/i);
    // The rule, in the server's own numbers.
    expect(said).toMatch(/25%/);
    expect(said).toMatch(/40%/);
    // And the second-order effect, which also moved the number.
    expect(said).toMatch(/disagree/i);
  });

  it('names the limiting signal when nothing vetoed', async () => {
    await expandWhy({
      ...RULES,
      weighted_average: 0.82,
      limiting_signal: 'self_consistency',
      limiting_value: 0.51,
      disagreement: false,
    });

    const said = screen.getByTestId('confidence-what-decided').textContent ?? '';
    expect(said).toMatch(/self consistency/i);
    expect(said).toMatch(/51%/);
    // The share it contributes is the whole reason it outranks the average.
    expect(said).toMatch(/30%/);
    expect(said).toMatch(/82%/);
    expect(said, 'no veto occurred and the panel claims one').not.toMatch(/caps the verdict/i);
  });

  // Naming a decisive signal when none qualified would be a confident answer
  // to a question whose honest answer is "nothing in particular".
  it('says so when no single check decided it', async () => {
    await expandWhy({
      ...RULES,
      weighted_average: 0.73,
      disagreement: false,
    });

    const said = screen.getByTestId('confidence-what-decided').textContent ?? '';
    expect(said).toMatch(/no single check/i);
    expect(said).toMatch(/73%/);
  });

  // An older backend sends no `shaping`. The panel must not invent one, and
  // must not break: it goes back to exactly what it showed before.
  it('claims nothing when the backend did not say', async () => {
    await expandWhy(null);
    expect(screen.queryByTestId('confidence-what-decided')).toBeNull();
    // The rest of the panel still renders.
    expect(screen.getByText(/Score \d+%/)).toBeTruthy();
  });
});
