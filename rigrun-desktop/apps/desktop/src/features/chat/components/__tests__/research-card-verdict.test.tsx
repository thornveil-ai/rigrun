// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ResearchCard } from '../research-card';
import { useResearchStore } from '@/stores/researchStore';

describe('B23: live research completion renders single-shot verification verdict on ResearchCard', () => {
  beforeEach(() => {
    useResearchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useResearchStore.getState().reset();
  });

  it('displays the verified confidence percentage instead of audit n/a when completeResearch carries verification', () => {
    const store = useResearchStore.getState();
    store.startResearch(
      {
        research_id: 'res_live_b23',
        title: 'JWST Mirror',
        query: 'What is the JWST primary mirror made of?',
      },
      'msg_b23',
      'conv_b23',
    );

    store.completeResearch({
      title: 'JWST Primary Mirror Materials',
      total_sources: 106,
      total_queries: 20,
      elapsed_seconds: 407,
      digests: [
        {
          agent_index: 0,
          name: 'Materials',
          summary: 'Gold-coated beryllium [1].',
          source_count: 48,
          status: 'summarized',
        },
      ],
      sources: [
        {
          id: 1,
          title: 'NASA JWST Mirrors',
          url: 'https://science.nasa.gov/mission/webb/mirrors/',
          domain: 'science.nasa.gov',
        },
      ],
      verification: {
        confidence: 0.55,
        supported: 5,
        flagged: 6,
        claims: [
          { text: 'Gold-coated beryllium', status: 'supported' },
        ],
        gaps: ['coating thickness'],
      },
      verification_status: 'completed',
    } as Parameters<typeof store.completeResearch>[0]);

    render(
      <ResearchCard
        research={{
          id: 'res_live_b23',
          phase: 'complete',
          query: 'What is the JWST primary mirror made of?',
          title: 'JWST Primary Mirror Materials',
          totalSources: 106,
          elapsedSeconds: 407,
        }}
      />,
    );

    expect(screen.queryByText(/audit n\/a/i)).toBeNull();
    expect(screen.getByText(/55%/)).toBeTruthy();
  });
});
