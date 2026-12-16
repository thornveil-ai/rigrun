// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

import { ContentPanelResearch } from '../content-panel-research';
import { ResearchCard, estimateExceeded } from '../research-card';
import { SourceFavicon } from '../source-favicon';
import { CitationChip, CitationLink } from '@rigrun/markdown-renderer';
import { useResearchStore } from '@/stores/researchStore';

// ---------------------------------------------------------------------------
// FINISH.md P3-107 / P3-106.
//
// The research surface leaked the domains being researched to Google (one
// favicon request per researched domain), showed an empty box under a source
// count after a reload, rendered nothing in that panel as a link, and made a
// dead citation look exactly like a live one.
// ---------------------------------------------------------------------------

const RESEARCH_CLIENT_FILES = [
  '../research-card.tsx',
  '../content-panel-research.tsx',
  '../source-favicon.tsx',
];

/** Hosts a local-first research feature must never contact. */
const THIRD_PARTY_HOSTS = [
  'google.com/s2/favicons',
  'gstatic.com',
  'googleapis.com',
  'icons.duckduckgo.com',
  'favicone.com',
  'icon.horse',
];

function sourceOf(rel: string): string {
  return readFileSync(join(__dirname, rel), 'utf8');
}

/** Strip comments so a host merely NAMED in a comment is not counted as a call. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('research does not phone home for a local feature (P3-107)', () => {
  it.each(RESEARCH_CLIENT_FILES)('%s contains no third-party asset host', (rel) => {
    const code = stripComments(sourceOf(rel));
    for (const host of THIRD_PARTY_HOSTS) {
      expect(code).not.toContain(host);
    }
  });

  it('renders a source icon with no network request at all', () => {
    render(<SourceFavicon domain="www.Example-Journal.ORG" />);
    const icon = screen.getByTestId('source-favicon');
    expect(icon.tagName).not.toBe('IMG');
    expect(icon.getAttribute('src')).toBeNull();
    expect(icon).toHaveAttribute('data-domain', 'example-journal.org');
  });

  it('gives the same domain the same icon every time', () => {
    const { container: a } = render(<SourceFavicon domain="arxiv.org" />);
    const { container: b } = render(<SourceFavicon domain="arxiv.org" />);
    expect(a.innerHTML).toBe(b.innerHTML);
  });
});

// ---------------------------------------------------------------------------

const SOURCES = [
  { id: 1, title: 'A paper', url: 'https://arxiv.org/abs/1', domain: 'arxiv.org' },
  { id: 2, title: 'Another paper', url: 'https://arxiv.org/abs/2', domain: 'arxiv.org' },
  { id: 3, title: 'A report', url: 'https://nature.com/r', domain: 'nature.com' },
];

function seedCompleted(over: Record<string, unknown> = {}) {
  useResearchStore.setState({
    activeResearchId: 'r1',
    phase: 'complete',
    title: 'T',
    query: 'q',
    sources: SOURCES,
    domainCounts: {},
    totalSources: SOURCES.length,
    elapsedSeconds: 10,
    ...over,
  });
}

describe('the sources panel after a reload (P3-107)', () => {
  beforeEach(() => {
    useResearchStore.setState({
      domainCounts: {},
      sources: [],
      sourceCredibility: new Map(),
      waves: [],
      followUpQuestions: [],
      digests: [],
      subTopics: [],
      verification: null,
      plan: null,
    });
  });

  it('lists the domains from the source list when the persisted map is empty', () => {
    seedCompleted();
    render(<ContentPanelResearch />);
    // domainCounts hydrates as {} on this path — the panel used to render its
    // header over an empty box.
    expect(screen.getByText('arxiv.org')).toBeInTheDocument();
    expect(screen.getByText('nature.com')).toBeInTheDocument();
  });

  it('makes every listed domain a link to a real source', () => {
    seedCompleted();
    render(<ContentPanelResearch />);
    const link = screen.getByText('arxiv.org').closest('a');
    expect(link).not.toBeNull();
    expect(link).toHaveAttribute('href', 'https://arxiv.org/abs/1');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('says the list could not be loaded instead of showing a count over nothing', () => {
    seedCompleted({ sources: [], domainCounts: {}, totalSources: 28 });
    render(<ContentPanelResearch />);
    expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    // And it must NOT present "28 Sources" as a heading over an empty list.
    expect(screen.queryByText('28 Sources')).toBeNull();
  });

  it('the same-site count is labelled as that', () => {
    const credMap = new Map([
      [
        'https://arxiv.org/abs/1',
        {
          url: 'https://arxiv.org/abs/1',
          domain: 'arxiv.org',
          domain_tier: 1,
          recency_score: 0.5,
          cross_ref_count: 14,
          overall_score: 0.6,
          tier: 'medium' as const,
        },
      ],
    ]);
    seedCompleted({
      sources: [SOURCES[0]],
      totalSources: 1,
      sourceCredibility: credMap,
    });
    const { container } = render(<ContentPanelResearch />);
    expect(screen.getByText('14 from this site')).toBeInTheDocument();
    expect(container.querySelector('[title="Cross-references"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------

describe('a dead citation must not look like a live one (P3-107)', () => {
  it('chip mode: an unresolved id is marked and is not a button', () => {
    render(<CitationChip citationId={12} />);
    const el = screen.getByTestId('citation-unresolved');
    expect(el.tagName).not.toBe('BUTTON');
    expect(screen.queryByText('Source 12')).toBeNull();
    expect(el).toHaveTextContent(/unavailable/i);
  });

  it('chip mode: a resolved id still opens its source', () => {
    render(
      <CitationChip
        citationId={3}
        sourceData={{ title: 'A paper', url: 'https://arxiv.org/abs/1', domain: 'arxiv.org' }}
      />,
    );
    expect(screen.queryByTestId('citation-unresolved')).toBeNull();
    expect(screen.getByRole('button', { name: /arxiv\.org/i })).toBeInTheDocument();
  });

  it('superscript mode: an unresolved id is marked and is not a button', () => {
    render(<CitationLink citationId={99} />);
    const el = screen.getByTestId('citation-unresolved');
    expect(el.tagName).not.toBe('BUTTON');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

// ---------------------------------------------------------------------------

describe('progress does not overstate itself (P3-106)', () => {
  it('withdraws an estimate the run has already blown past', () => {
    // The audited run said "~3-6 minutes" and took 11m02s.
    expect(estimateExceeded('3-6 minutes', 5 * 60)).toBe(false);
    expect(estimateExceeded('3-6 minutes', 6 * 60)).toBe(false);
    expect(estimateExceeded('3-6 minutes', 11 * 60 + 2)).toBe(true);
    expect(estimateExceeded('90 seconds', 100)).toBe(true);
    expect(estimateExceeded('1-2 hours', 30 * 60)).toBe(false);
  });

  it('leaves an unparseable estimate alone rather than guessing', () => {
    expect(estimateExceeded('a while', 99999)).toBe(false);
    expect(estimateExceeded('', 99999)).toBe(false);
  });

  it('the panel shows the live count while searching', () => {
    useResearchStore.setState({
      phase: 'search',
      queriesCompleted: 13,
      queriesTotal: 20,
      resultsFound: 116,
      totalSources: 0,
      waves: [
        {
          waveNumber: 1,
          reason: 'initial',
          sourcesAdded: 0,
          totalSources: 0,
          running: true,
        },
      ],
    });
    const { container } = render(<ContentPanelResearch />);
    expect(container.textContent).toContain('116 results so far');
    expect(container.textContent).toContain('searching');
    expect(container.textContent).not.toContain('0 sources');
  });

  it('keeps showing resultsFound instead of 0 sources during digest and report before deduped totalSources arrives', () => {
    for (const phase of ['digest', 'report'] as const) {
      useResearchStore.setState({
        phase,
        queriesCompleted: 20,
        queriesTotal: 20,
        queriesEmpty: 0,
        resultsFound: 78,
        totalSources: 0,
        waves: [],
      });
      const { container, unmount } = render(<ContentPanelResearch />);
      expect(container.textContent).toContain('20/20 queries · 78 results');
      expect(container.textContent).not.toContain('0 sources');
      unmount();
    }
  });

  it('the panel says how many queries returned results', () => {
    useResearchStore.setState({
      phase: 'complete',
      queriesCompleted: 6,
      queriesTotal: 6,
      queriesEmpty: 2,
      totalSources: 34,
    });
    const { container } = render(<ContentPanelResearch />);
    expect(container.textContent).toContain('4 of 6 queries returned results');
  });

  it('WaveIndicator names open questions and stop reason', () => {
    useResearchStore.setState({
      phase: 'complete',
      queriesCompleted: 12,
      queriesTotal: 12,
      queriesEmpty: 0,
      totalSources: 28,
      stopReason: 'all 2 questions answered',
      waves: [
        {
          waveNumber: 1,
          reason: 'initial',
          sourcesAdded: 10,
          totalSources: 10,
        },
        {
          waveNumber: 2,
          reason: 'gaps_detected',
          sourcesAdded: 18,
          totalSources: 28,
          openQuestions: ['total mirror area', 'comparison with Hubble'],
        },
      ],
    });
    const { container } = render(<ContentPanelResearch />);
    expect(container.textContent).toContain(
      '2 questions still open (total mirror area; comparison with Hubble)',
    );
  });
});

// ---------------------------------------------------------------------------

describe('the research card states what it does not know (P3-106)', () => {
  beforeEach(() => {
    useResearchStore.setState({
      activeResearchId: null,
      phase: 'idle',
      verification: null,
      domainCounts: {},
      sources: [],
      currentWave: null,
      queriesEmpty: 0,
      resultsFound: 0,
    });
  });

  it('says so when no trust verdict was produced, instead of showing nothing', () => {
    render(
      <ResearchCard
        research={{ id: 'r9', phase: 'complete', title: 'T', totalSources: 28, elapsedSeconds: 662 }}
      />,
    );
    expect(screen.getByText(/audit n\/a/i)).toBeInTheDocument();
  });

  it('shows the verdict when one exists, and does not claim it is unavailable', () => {
    render(
      <ResearchCard
        research={{
          id: 'r9',
          phase: 'complete',
          title: 'T',
          totalSources: 28,
          elapsedSeconds: 662,
          verification: { confidence: 0.82, supported: 11, flagged: 2 },
        }}
      />,
    );
    expect(screen.getByText(/82%/)).toBeInTheDocument();
    expect(screen.queryByText(/audit n\/a/i)).toBeNull();
  });

  it('shows the domains a completed run used without the store being live', () => {
    render(
      <ResearchCard
        research={{
          id: 'r9',
          phase: 'complete',
          title: 'T',
          totalSources: 3,
          sources: SOURCES,
        }}
      />,
    );
    // Derived from the persisted source list; previously hardcoded to {}.
    const icons = screen.getAllByTestId('source-favicon');
    expect(icons.length).toBeGreaterThan(0);
    expect(icons.map((n) => n.getAttribute('data-domain'))).toContain('arxiv.org');
  });

  it('labels query progress with the wave it describes and names empty searches', () => {
    useResearchStore.setState({
      activeResearchId: 'r-live',
      phase: 'search',
      queriesCompleted: 8,
      queriesTotal: 16,
      queriesEmpty: 5,
      currentWave: 2,
      startedAt: Date.now(),
    });
    render(<ResearchCard research={{ id: 'r-live' }} />);
    // "8 of 16 · 50%" used to reset from a completed wave 1 and counted searches
    // that returned nothing as coverage.
    expect(screen.getByText(/Wave 2 · 8 of 16 queries · 5 found nothing/)).toBeInTheDocument();
  });
});
