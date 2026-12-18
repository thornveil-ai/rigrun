// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ResearchCard } from '../research-card';
import { ContentPanelResearch } from '../content-panel-research';
import { ContentPanelReport } from '../content-panel-report';
import { useResearchStore, type SourceCredibility } from '@/stores/researchStore';

describe('BB3 — research trust figures are labelled, explained, and unrated sites stay neutral', () => {
  beforeEach(() => {
    useResearchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useResearchStore.getState().reset();
  });

  it('labels middling confidence (52%) without a checkmark tick and explains how it is worked out', () => {
    const creds: SourceCredibility[] = [
      { url: 'https://dev.to/a', domain: 'dev.to', domain_tier: 3, recency_score: 0.5, cross_ref_count: 0, overall_score: 0.52, tier: 'medium' },
      { url: 'https://sitepoint.com/b', domain: 'sitepoint.com', domain_tier: 4, recency_score: 0.5, cross_ref_count: 0, overall_score: 0.33, tier: 'unrated' },
      // Historical saved record: tier 4 stored as 'low' before BB3 still renders neutrally as unrated
      { url: 'https://dasroot.net/c', domain: 'dasroot.net', domain_tier: 4, recency_score: 0.5, cross_ref_count: 0, overall_score: 0.31, tier: 'low' },
    ];

    render(
      <ResearchCard
        research={{
          id: 'bb3-card',
          phase: 'complete',
          title: 'SQLite vs PostgreSQL',
          totalSources: 3,
          elapsedSeconds: 384,
          sourceCredibility: creds,
          verification: { confidence: 0.52, supported: 5, flagged: 3 },
          verificationStatus: 'completed',
        }}
      />,
    );

    const pill = screen.getByTestId('research-confidence-pill');
    expect(pill.textContent?.trim()).toBe('Confidence 52%');
    expect(pill.textContent).not.toContain('✓');
    expect(pill.getAttribute('title')).toMatch(/claim support/i);
    expect(pill.getAttribute('title')).toMatch(/domain tier/i);

    const mix = screen.getByTestId('research-card-source-mix');
    expect(mix.getAttribute('title')).toMatch(/^Source mix: 1 established, 2 unrated\./);
    expect(mix.getAttribute('title')).not.toMatch(/\d+\s+low-credibility/);
  });

  it('shows source mix in words ("3 established, 54 unrated"), labels unlisted sites neutrally, and reserves red for known-bad domains', () => {
    const sources: Array<{ id: number; title: string; url: string; domain: string }> = [];
    const credMap = new Map<string, SourceCredibility>();

    for (let i = 1; i <= 3; i++) {
      const url = `https://github.com/org/repo-${i}`;
      sources.push({ id: i, title: `Repo ${i}`, url, domain: 'github.com' });
      credMap.set(url, {
        url,
        domain: 'github.com',
        domain_tier: 2,
        recency_score: 0.5,
        cross_ref_count: 2,
        overall_score: 0.62,
        tier: 'medium',
      });
    }
    for (let i = 4; i <= 57; i++) {
      const url = `https://sitepoint.com/post-${i}`;
      sources.push({ id: i, title: `Article ${i}`, url, domain: 'sitepoint.com' });
      credMap.set(url, {
        url,
        domain: 'sitepoint.com',
        domain_tier: 4,
        recency_score: 0.5,
        cross_ref_count: 0,
        overall_score: 0.33,
        tier: 'unrated',
      });
    }

    useResearchStore.setState({
      activeResearchId: 'bb3-panel',
      phase: 'complete',
      title: 'SQLite vs PostgreSQL',
      totalSources: 57,
      sources,
      sourceCredibility: credMap,
    });

    render(<ContentPanelResearch />);

    const summary = screen.getByTestId('credibility-mix-summary');
    expect(summary.textContent).toContain('3 established');
    expect(summary.textContent).toContain('54 unrated');
    expect(summary.textContent).not.toContain('low-credibility');

    // Unrated rows are explicitly labelled "Unrated site" in neutral colour (not red)
    const unratedLabels = screen.getAllByTestId('source-unrated-label');
    expect(unratedLabels.length).toBeGreaterThan(0);
    expect(unratedLabels[0].textContent).toBe('Unrated site');
    expect(screen.queryByTestId('source-low-label')).toBeNull();

    // Score stays uninflated (33) and carries a formula tooltip
    const scores = screen.getAllByTestId('source-credibility-score');
    const unratedScore = scores.find((el) => el.textContent === '33');
    expect(unratedScore).toBeTruthy();
    expect(unratedScore?.getAttribute('style')).not.toContain('rgb(239, 68, 68)');
    expect(unratedScore?.getAttribute('title')).toMatch(/domain tier 50%/i);
  });

  it('paints known low-credibility (tier 5) domains red and discloses unrated sources in the report TrustCard', () => {
    const sources = [
      { id: 1, title: 'Nature paper', url: 'https://nature.com/paper', domain: 'nature.com' },
      { id: 2, title: 'Unrated blog', url: 'https://smallblog.example/post', domain: 'smallblog.example' },
      { id: 3, title: 'Content farm', url: 'https://ezinearticles.com/farm', domain: 'ezinearticles.com' },
    ];
    const credMap = new Map<string, SourceCredibility>([
      [sources[0].url, { url: sources[0].url, domain: 'nature.com', domain_tier: 1, recency_score: 0.5, cross_ref_count: 0, overall_score: 0.85, tier: 'high' }],
      [sources[1].url, { url: sources[1].url, domain: 'smallblog.example', domain_tier: 4, recency_score: 0.5, cross_ref_count: 0, overall_score: 0.33, tier: 'unrated' }],
      [sources[2].url, { url: sources[2].url, domain: 'ezinearticles.com', domain_tier: 5, recency_score: 0.5, cross_ref_count: 0, overall_score: 0.15, tier: 'low' }],
    ]);

    useResearchStore.setState({
      activeResearchId: 'bb3-low',
      phase: 'complete',
      title: 'Mixed Sources',
      totalSources: 3,
      sources,
      sourceCredibility: credMap,
      verification: {
        confidence: 0.62,
        supported: 4,
        flagged: 1,
        claims: [{ text: 'Claim A', status: 'supported' }],
        gaps: [],
      },
    });

    const { unmount } = render(<ContentPanelResearch />);
    expect(screen.getByTestId('credibility-mix-summary').textContent).toContain('1 established');
    expect(screen.getByTestId('credibility-mix-summary').textContent).toContain('1 unrated');
    expect(screen.getByTestId('credibility-mix-summary').textContent).toContain('1 low-credibility');
    expect(screen.getByTestId('source-low-label').textContent).toBe('Low credibility');
    expect(screen.getByTestId('source-low-label').getAttribute('style')).toContain('rgb(239, 68, 68)');
    unmount();

    render(
      <ContentPanelReport
        data={{
          title: 'Mixed Sources',
          markdown: '# Mixed Sources\n\nFinding [^cite:1].',
          sources,
        }}
      />,
    );
    expect(screen.getByTestId('report-source-mix-pill').textContent).toContain('1 established, 1 unrated, 1 low-credibility');
  });
});
