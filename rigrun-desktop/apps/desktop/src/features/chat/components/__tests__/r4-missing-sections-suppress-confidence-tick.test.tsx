// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBearerToken: vi.fn().mockResolvedValue('t'),
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw must not be called in unit test');
    }),
  };
});

vi.mock('@rigrun/markdown-renderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
}));

import { ResearchCard } from '../research-card';
import { ContentPanelReport } from '../content-panel-report';
import { useResearchStore } from '@/stores/researchStore';

describe('R4 — suppress confidence tick when most research sections failed', () => {
  beforeEach(() => {
    useResearchStore.getState().reset();
    global.fetch = vi.fn().mockResolvedValue({
      status: 404,
      ok: false,
      headers: new Headers(),
      text: async () => '',
    }) as never;
  });

  afterEach(() => {
    cleanup();
    useResearchStore.getState().reset();
    vi.clearAllMocks();
  });

  it('replaces the confidence tick with the missing-sections count on a live ResearchCard when 10 of 11 sections failed (k-21)', () => {
    const store = useResearchStore.getState();
    store.startResearch(
      {
        research_id: 'res_r4_live',
        title: 'Go Release History',
        query: 'Latest Go release',
      },
      'msg_r4',
      'conv_r4',
    );
    store.completeResearch({
      title: 'Go Release History',
      total_sources: 7,
      total_queries: 67,
      elapsed_seconds: 180,
      sections_total: 11,
      sections_failed: 10,
      synthesis_status: 'partial',
      digests: [],
      sources: [],
      verification: {
        confidence: 0.71,
        supported: 5,
        flagged: 2,
        claims: [{ text: 'Claim 1', status: 'supported' }],
        gaps: [],
      },
      verification_status: 'completed',
    } as Parameters<typeof store.completeResearch>[0]);

    render(
      <ResearchCard
        research={{
          id: 'res_r4_live',
          phase: 'complete',
          title: 'Go Release History',
          totalSources: 7,
          elapsedSeconds: 180,
        }}
      />,
    );

    expect(screen.queryByText(/71%/)).toBeNull();
    expect(screen.queryByText(/✓/)).toBeNull();
    const badge = screen.getByTestId('research-missing-sections-badge');
    expect(badge.textContent).toContain('10 of 11 sections missing');
  });

  it('replaces the confidence tick with the missing-sections count on a persisted ResearchCard when 10 of 11 sections failed', () => {
    render(
      <ResearchCard
        research={{
          id: 'res_r4_persisted',
          phase: 'complete',
          title: 'Go Release History',
          totalSources: 7,
          elapsedSeconds: 180,
          sectionsTotal: 11,
          sectionsFailed: 10,
          synthesisStatus: 'partial',
          verification: { confidence: 0.71, supported: 5, flagged: 2 },
          verificationStatus: 'completed',
        } as Parameters<typeof ResearchCard>[0]['research']}
      />,
    );

    expect(screen.queryByText(/71%/)).toBeNull();
    expect(screen.queryByText(/✓/)).toBeNull();
    const badge = screen.getByTestId('research-missing-sections-badge');
    expect(badge.textContent).toContain('10 of 11 sections missing');
  });

  it('derives missing sections from persisted digests when section counters are absent', () => {
    const digests = [
      { agentIndex: 0, name: 'S1', summary: 'ok', sourceCount: 3, status: 'ok' },
      { agentIndex: 1, name: 'S2', summary: '', sourceCount: 0, status: 'no_sources' },
      { agentIndex: 2, name: 'S3', summary: '', sourceCount: 0, status: 'failed' },
      { agentIndex: 3, name: 'S4', summary: '', sourceCount: 0, status: 'no_sources' },
    ];
    render(
      <ResearchCard
        research={{
          id: 'res_r4_digests',
          phase: 'complete',
          title: 'Partial Digest Report',
          totalSources: 3,
          elapsedSeconds: 90,
          digests,
          verification: { confidence: 0.85, supported: 4, flagged: 0 },
          verificationStatus: 'completed',
        } as Parameters<typeof ResearchCard>[0]['research']}
      />,
    );

    expect(screen.queryByText(/85%/)).toBeNull();
    const badge = screen.getByTestId('research-missing-sections-badge');
    expect(badge.textContent).toContain('3 of 4 sections missing');
  });

  it('keeps the confidence tick when only a minority of sections failed (2 of 11)', () => {
    render(
      <ResearchCard
        research={{
          id: 'res_r4_minority',
          phase: 'complete',
          title: 'Mostly Complete Report',
          totalSources: 30,
          elapsedSeconds: 120,
          sectionsTotal: 11,
          sectionsFailed: 2,
          synthesisStatus: 'partial',
          verification: { confidence: 0.71, supported: 5, flagged: 2 },
          verificationStatus: 'completed',
        } as Parameters<typeof ResearchCard>[0]['research']}
      />,
    );

    expect(screen.queryByTestId('research-missing-sections-badge')).toBeNull();
    expect(screen.getByText(/71%/)).toBeTruthy();
  });

  it('suppresses the TrustCard confidence ring in ContentPanelReport when most sections failed', () => {
    useResearchStore.setState({
      synthesis: { status: 'partial', total: 11, failed: 10 },
      verification: {
        confidence: 0.71,
        supported: 5,
        flagged: 2,
        claims: [{ text: 'Claim 1', status: 'supported' }],
        gaps: [],
      },
    });

    render(
      <ContentPanelReport
        data={{
          title: 'Go Release History',
          markdown: '## Report\n\nPartial content.',
          sources: [],
        }}
      />,
    );

    expect(screen.getByTestId('report-synthesis-notice').textContent).toContain(
      '10 of 11 sections could not be summarised',
    );
    expect(screen.queryByLabelText(/Confidence 71 percent/i)).toBeNull();
  });

  it('T7: drops the checkmark tick on the confidence pill below the 50% Low-confidence threshold (49%)', () => {
    render(
      <ResearchCard
        research={{
          id: 'res_t7_low_conf',
          phase: 'complete',
          title: 'SQLite vs PostgreSQL',
          totalSources: 33,
          elapsedSeconds: 95,
          verification: { confidence: 0.49, supported: 4, flagged: 5 },
          verificationStatus: 'completed',
        }}
      />,
    );

    const pill = screen.getByTestId('research-confidence-pill');
    expect(pill.textContent?.trim()).toBe('Confidence 49%');
    expect(pill.textContent).not.toContain('✓');
  });

  it('BB3: drops the checkmark tick on middling confidence (52%) and labels the figure', () => {
    render(
      <ResearchCard
        research={{
          id: 'res_bb3_mid_conf',
          phase: 'complete',
          title: 'SQLite vs PostgreSQL',
          totalSources: 57,
          elapsedSeconds: 384,
          verification: { confidence: 0.52, supported: 5, flagged: 3 },
          verificationStatus: 'completed',
        }}
      />,
    );

    const pill = screen.getByTestId('research-confidence-pill');
    expect(pill.textContent?.trim()).toBe('Confidence 52%');
    expect(pill.textContent).not.toContain('✓');
    expect(pill.getAttribute('title')).toMatch(/claim support/i);
  });

  it('T7/BB3: keeps the checkmark tick at or above the 75% High-confidence threshold', () => {
    render(
      <ResearchCard
        research={{
          id: 'res_t7_ok_conf',
          phase: 'complete',
          title: 'SQLite vs PostgreSQL',
          totalSources: 33,
          elapsedSeconds: 95,
          verification: { confidence: 0.75, supported: 9, flagged: 1 },
          verificationStatus: 'completed',
        }}
      />,
    );

    const pill = screen.getByTestId('research-confidence-pill');
    expect(pill.textContent?.trim()).toBe('✓ Confidence 75%');
  });
});
