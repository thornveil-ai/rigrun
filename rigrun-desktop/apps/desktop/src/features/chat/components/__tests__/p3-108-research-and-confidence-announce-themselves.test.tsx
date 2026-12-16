// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-108 — a state change a sighted user watches is a state change
 * a screen-reader user is told about.
 *
 * THE ROW. "All six components contain ZERO `aria-live` regions and ZERO
 * `role="status"`. During an 11-minute research run a screen-reader user
 * hears 'Assistant is responding' once and then NOTHING AT ALL until
 * 'Assistant finished responding' — no phase, no source count, no wave
 * transition, no completion. The confidence verdict is worse: it replaces a
 * button with a coloured span in place, with no announcement whatsoever, so a
 * blind user clicks 'Check answer' and as far as their screen reader is
 * concerned nothing ever happens."
 *
 * Both halves are closed here. `agentic-progress.tsx` and
 * `streaming-phase-indicator.tsx` already did this correctly — the row's own
 * point was that the pattern existed and had not been applied.
 *
 * TWO DESIGN DECISIONS THIS FILE PINS, because both are easy to undo by
 * accident:
 *
 *  1. THE REGION IS STABLE ACROSS THE STATES. A live region has to be in the
 *     document BEFORE its text changes. Both components return structurally
 *     different trees per state, so the region is the fragment's first child
 *     in every branch rather than an attribute on one of them.
 *
 *  2. RESEARCH ANNOUNCES THE PHASE, NEVER THE COUNTERS. `phaseLabel` folds a
 *     result count that ticks several times a second into the search phase.
 *     In a polite live region that is a queue of a hundred near-identical
 *     sentences — worse than the silence it replaces, and much harder to
 *     undo. The last test below is the one that fails if someone "improves"
 *     the announcement by making it match the visible label exactly.
 *
 * WHAT THIS CANNOT SEE: jsdom announces nothing. It asserts the markup a
 * screen reader reads — a region with `role="status"` / `aria-live`, present
 * before the change, carrying the right text after it. Whether NVDA speaks it
 * is not measurable here and is not claimed.
 */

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
      throw new Error('P3-108: apiFetchRaw reached the network in a test that never stubbed it');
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

import { ConfidenceCheck } from '../confidence-check';

/** The live region, found the way an assistive technology would locate it. */
function liveRegions(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="status"][aria-live="polite"]'));
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  // The store's own reset, which is the half of P0-225's cure that a double
  // never needs and that a seeded real store always does.
  useResearchStore.getState().reset();
});

describe('P3-108 — the confidence check announces its own state', () => {
  it('has a live region before anything happens, not only once there is news', () => {
    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);

    const regions = liveRegions();
    expect(
      regions.length,
      'the idle state carries no live region, so the first state change has nothing to announce into',
    ).toBe(1);
    // Empty at rest: a live region whose initial content is text would have
    // that text read on mount, which is not a state change.
    expect(regions[0].textContent).toBe('');
  });

  it('announces the verdict, in the SAME live region the button was rendered beside', async () => {
    apiFetchMock.mockResolvedValue({
      overall: 0.22,
      action: 'refuse',
      explanation: 'Contradicts known facts.',
      signals: [{ name: 'logprob_entropy', value: 0.2, weight: 0.1 }],
      signals_used: 1,
      duration_ms: 4200,
    });

    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    const before = liveRegions()[0];

    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));
    await waitFor(() => expect(liveRegions()[0].textContent).toMatch(/Likely unreliable/i));

    // Same NODE, not a new one: an assistive technology observes a region it
    // already had. A region that appears together with its text is the
    // unreliable case this structure exists to avoid.
    expect(liveRegions()[0]).toBe(before);
  });

  it('announces a failed check as a failure', async () => {
    apiFetchMock.mockRejectedValue(new Error('backend said no'));

    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));

    await waitFor(() =>
      expect(liveRegions()[0].textContent).toMatch(/Could not check this answer/i),
    );
    expect(liveRegions()[0].textContent).toMatch(/backend said no/);
  });

  it('the announcement is not a second copy of the text for a sighted reader', async () => {
    apiFetchMock.mockResolvedValue({
      overall: 0.22,
      action: 'refuse',
      explanation: 'Contradicts known facts.',
      signals: [{ name: 'logprob_entropy', value: 0.2, weight: 0.1 }],
      signals_used: 1,
      duration_ms: 4200,
    });

    render(<ConfidenceCheck messageId="m2" model="gemma4:e4b" conversationId="c1" />);
    await userEvent.click(screen.getByRole('button', { name: /Check answer/i }));
    await waitFor(() => expect(liveRegions()[0].textContent).toMatch(/Likely unreliable/i));

    // `vitest.setup.ts` marks the mirror ignorable, so a query for the visible
    // verdict still resolves to exactly one element. Without that, adding an
    // accessibility fix would have failed six unrelated assertions.
    expect(screen.getByText(/Likely unreliable/i)).toBeTruthy();
    expect(liveRegions()[0].getAttribute('data-rr-announcement')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// The research half. The card reads a global store, so the store is the seam.
// ---------------------------------------------------------------------------

// P0-225: the REAL store, seeded and reset, not a double. `ratchet-gate`'s
// `storeDoubleMocks` rule counts store doubles precisely because this file's
// class has grown every wave since it was filed, and a literal standing in
// for a store also silently stops testing the store's real shape.
import { useResearchStore } from '@/stores/researchStore';

function seedResearch(patch: Record<string, unknown>): void {
  useResearchStore.setState(patch as never);
}

describe('P3-108 — a research run says what it is doing', () => {
  it('announces the phase, and changes the announcement when the phase changes', async () => {
    const { ResearchCard } = await import('../research-card');

    seedResearch({
      activeResearchId: 'r1',
      phase: 'search',
      title: 'A topic',
      query: 'a query',
      totalSources: 0,
      resultsFound: 3,
      queriesEmpty: 0,
      currentWave: 1,
      queriesCompleted: 1,
      queriesTotal: 6,
      elapsedSeconds: 4,
      startedAt: Date.now(),
      sources: [],
      reportMarkdown: '',
      domainCounts: {},
      sourceCredibility: new Map(),
      strategy: null,
      verification: null,
      verificationStatus: null,
    });

    const view = render(<ResearchCard research={{ id: 'r1' }} />);
    const region = liveRegions()[0];
    expect(region, 'the research card renders no live region at all').toBeTruthy();

    // The PHASE, not the label. The visible label at this moment reads
    // "3 results and counting..." because `resultsFound` is 3; the
    // announcement must not, or the region re-reads itself every time a
    // search result lands.
    expect(region.textContent).toBe('Searching sources');
    expect(screen.getByText(/3 results and counting/i)).toBeTruthy();

    seedResearch({ phase: 'report' });
    view.rerender(<ResearchCard research={{ id: 'r1' }} />);
    expect(liveRegions()[0].textContent).toBe('Writing report...');
    expect(
      liveRegions()[0],
      'the region was replaced rather than updated; an assistive technology has nothing it was already observing',
    ).toBe(region);

    seedResearch({ phase: 'complete' });
    view.rerender(<ResearchCard research={{ id: 'r1' }} />);
    expect(
      liveRegions()[0].textContent,
      'the completion of an eleven-minute run is the one announcement that must not be missed',
    ).toBe('Research complete');
  });

  it('says nothing at all for a finished card in the transcript', async () => {
    const { ResearchCard } = await import('../research-card');
    seedResearch({ activeResearchId: 'a-different-run', phase: 'search' });

    render(<ResearchCard research={{ id: 'r1', phase: 'complete', totalSources: 12 }} />);
    const regions = liveRegions();
    expect(regions.length).toBe(1);
    expect(
      regions[0].textContent,
      'a historical research card announced a live run it has nothing to do with',
    ).toBe('');
  });
});
