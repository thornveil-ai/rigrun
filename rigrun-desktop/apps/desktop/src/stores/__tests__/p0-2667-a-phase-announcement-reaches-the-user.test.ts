// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach } from 'vitest';
import { useResearchStore } from '@/stores/researchStore';

/**
 * FINISH.md P0-2667.
 *
 * The pipeline announces every phase it enters and the SSE handler deleted
 * exactly the announcements, so research went silent for the two stretches
 * where a user would conclude it had hung: 51.7 s while "Creating research
 * plan..." was generated and discarded, and 182.9 s while "Writing research
 * report..." was. 234.6 s of an 855.8 s run -- 27% -- in a silence the
 * producer had already written the words to fill, with heartbeats flowing
 * throughout so the socket looked alive and the product looked stopped.
 *
 * The server half carries the sentence through as a `research_progress`
 * frame. This is the half that puts it on the screen: without it the fix is
 * one of wave 64's quiet no-ops -- the bytes arrive and nothing changes.
 *
 * THE "Writing report" STEP HAS NEVER ACTIVATED. `phase` is only ever set to
 * 'report' by an announcement, and every announcement was dropped, so
 * content-panel-research.tsx's fourth PipelineStep went from pending straight
 * to done on completion for the entire life of the feature.
 */
describe('P0-2667 a phase announcement reaches the user', () => {
  beforeEach(() => {
    useResearchStore.getState().reset();
  });

  it('carries the producer’s sentence into statusText', () => {
    useResearchStore.getState().updateProgress({
      phase: 'report',
      status: 'Writing research report...',
    });
    expect(useResearchStore.getState().statusText).toBe('Writing research report...');
  });

  it('advances the phase so the "Writing report" step can light up', () => {
    const store = useResearchStore.getState();
    store.updateProgress({ phase: 'digest' });
    expect(useResearchStore.getState().phase).toBe('digest');
    useResearchStore.getState().updateProgress({
      phase: 'report',
      status: 'Writing research report...',
    });
    expect(useResearchStore.getState().phase).toBe('report');
  });

  it('never rewinds the step indicator for a later wave’s plan announcement', () => {
    useResearchStore.getState().updateProgress({ phase: 'digest' });
    useResearchStore.getState().updateProgress({
      phase: 'plan',
      status: 'Wave 2: Creating plan...',
    });
    const s = useResearchStore.getState();
    // The sentence still reaches the user...
    expect(s.statusText).toBe('Wave 2: Creating plan...');
    // ...but the pipeline steps do not run backwards.
    expect(s.phase).toBe('digest');
  });

  it('leaves an announcement-free progress event alone', () => {
    useResearchStore.getState().updateProgress({
      phase: 'search',
      queries_completed: 3,
      queries_total: 10,
    });
    const s = useResearchStore.getState();
    expect(s.phase).toBe('search');
    expect(s.statusText).toBe('');
    expect(s.queriesCompleted).toBe(3);
  });
});
