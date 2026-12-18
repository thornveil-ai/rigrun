// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

import {
  useResearchStore,
  type ResearchStartEvent,
  type ResearchPlanEvent,
  type ResearchProgressEvent,
  type ResearchCompleteEvent,
  type ResearchWaveStartEvent,
  type ResearchWaveCompleteEvent,
  type ResearchStrategy,
  type SourceCredibility,
  type FollowUpQuestion,
  type ResearchSource,
} from '../researchStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeStartEvent(overrides: Partial<ResearchStartEvent> = {}): ResearchStartEvent {
  return {
    research_id: 'res-001',
    title: 'Quantum Computing Overview',
    query: 'What is quantum computing?',
    ...overrides,
  };
}

function makePlanEvent(overrides: Partial<ResearchPlanEvent> = {}): ResearchPlanEvent {
  return {
    title: 'Quantum Computing Overview',
    sub_topics: [
      { name: 'Fundamentals', queries: ['quantum bits', 'superposition'], agent_index: 0 },
      { name: 'Applications', queries: ['quantum algorithms'], agent_index: 1 },
    ],
    total_queries: 3,
    ...overrides,
  };
}

function makeProgressEvent(overrides: Partial<ResearchProgressEvent> = {}): ResearchProgressEvent {
  return {
    phase: 'search',
    queries_completed: 2,
    queries_total: 3,
    sources_found: 12,
    elapsed_seconds: 5,
    ...overrides,
  };
}

function makeCompleteEvent(overrides: Partial<ResearchCompleteEvent> = {}): ResearchCompleteEvent {
  return {
    title: 'Quantum Computing Overview',
    total_sources: 24,
    total_queries: 3,
    elapsed_seconds: 30,
    digests: [
      { agent_index: 0, name: 'Fundamentals', summary: 'Summary A', source_count: 14 },
      { agent_index: 1, name: 'Applications', summary: 'Summary B', source_count: 10 },
    ],
    sources: [
      { id: 1, title: 'Source 1', url: 'https://example.com/1', domain: 'example.com' },
      { id: 2, title: 'Source 2', url: 'https://example.com/2', domain: 'example.com' },
      { id: 3, title: 'Source 3', url: 'https://arxiv.org/1', domain: 'arxiv.org' },
    ],
    report_markdown: '# Report\n\nBody text.',
    pdf_url: '/api/v1/research/res-001/pdf',
    response_id: 'resp-001',
    ...overrides,
  };
}

function makeResearchSource(overrides: Partial<ResearchSource> = {}): ResearchSource {
  return {
    id: 1,
    title: 'Test Source',
    url: 'https://example.com/source',
    domain: 'example.com',
    ...overrides,
  };
}

function makeStrategy(overrides: Partial<ResearchStrategy> = {}): ResearchStrategy {
  return {
    topic: 'Quantum Computing',
    depth_level: 'standard',
    questions: [{ question: 'What is QC?', priority: 1, category: 'fundamentals' }],
    hypotheses: ['QC will surpass classical for certain problems'],
    search_strategy: [{ phase: 1, queries: ['quantum computing basics'], purpose: 'overview', max_results: 10 }],
    estimated_time: '2 minutes',
    ...overrides,
  };
}

function makeSourceCredibility(overrides: Partial<SourceCredibility> = {}): SourceCredibility {
  return {
    url: 'https://arxiv.org/abs/2401.00001',
    domain: 'arxiv.org',
    domain_tier: 1,
    recency_score: 0.95,
    cross_ref_count: 12,
    overall_score: 0.92,
    tier: 'high',
    ...overrides,
  };
}

function makeFollowUpQuestion(overrides: Partial<FollowUpQuestion> = {}): FollowUpQuestion {
  return {
    question: 'How does error correction work in quantum computers?',
    rationale: 'Core challenge not fully covered',
    depth: 'deep',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('researchStore — Zustand store for multi-agent research pipeline', () => {
  beforeEach(() => {
    useResearchStore.getState().reset();
    mockApiFetch.mockReset();
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with no active research, idle phase, and empty data', () => {
      const state = useResearchStore.getState();
      expect(state.activeResearchId).toBeNull();
      expect(state.messageId).toBeNull();
      expect(state.phase).toBe('idle');
      expect(state.query).toBe('');
      expect(state.title).toBe('');
      expect(state.plan).toBeNull();
      expect(state.subTopics).toEqual([]);
      expect(state.queriesCompleted).toBe(0);
      expect(state.queriesTotal).toBe(0);
      expect(state.totalSources).toBe(0);
      expect(state.elapsedSeconds).toBe(0);
      expect(state.digests).toEqual([]);
      expect(state.startedAt).toBeNull();
      expect(state.error).toBeNull();
      expect(state.waves).toEqual([]);
      expect(state.sources).toEqual([]);
      expect(state.currentWave).toBeNull();
      expect(state.domainCounts).toEqual({});
      expect(state.reportMarkdown).toBe('');
      expect(state.pdfUrl).toBeNull();
      expect(state.responseId).toBeNull();
      expect(state.strategy).toBeNull();
      expect(state.sourceCredibility).toBeInstanceOf(Map);
      expect(state.sourceCredibility.size).toBe(0);
      expect(state.followUpQuestions).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // startResearch
  // --------------------------------------------------------------------------

  describe('startResearch', () => {
    it('should set active research ID, phase to starting, query, and title', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-100');

      const state = useResearchStore.getState();
      expect(state.activeResearchId).toBe('res-001');
      expect(state.messageId).toBe('msg-100');
      expect(state.phase).toBe('starting');
      expect(state.query).toBe('What is quantum computing?');
      expect(state.title).toBe('Quantum Computing Overview');
      expect(state.startedAt).toBeGreaterThan(0);
      expect(state.error).toBeNull();
    });

    it('should reject events with empty or missing research_id', () => {
      useResearchStore.getState().startResearch(makeStartEvent({ research_id: '' }), 'msg-x');

      const state = useResearchStore.getState();
      expect(state.activeResearchId).toBeNull();
      expect(state.phase).toBe('idle');
    });

    it('should reset enhanced research state on new session', () => {
      // Populate some enhanced state first
      useResearchStore.getState().setStrategy(makeStrategy());

      // Start new research session
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-200');

      const state = useResearchStore.getState();
      expect(state.strategy).toBeNull();
      expect(state.sourceCredibility.size).toBe(0);
      expect(state.followUpQuestions).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // setPlan
  // --------------------------------------------------------------------------

  describe('setPlan', () => {
    it('should set plan with subTopics and initialize progress', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().setPlan(makePlanEvent());

      const state = useResearchStore.getState();
      expect(state.phase).toBe('plan');
      expect(state.title).toBe('Quantum Computing Overview');
      expect(state.queriesTotal).toBe(3);
      expect(state.plan).not.toBeNull();
      expect(state.plan!.subTopics).toHaveLength(2);
      expect(state.plan!.subTopics[0]).toEqual({
        name: 'Fundamentals',
        queries: ['quantum bits', 'superposition'],
        agentIndex: 0,
      });
      expect(state.plan!.subTopics[1]).toEqual({
        name: 'Applications',
        queries: ['quantum algorithms'],
        agentIndex: 1,
      });
      expect(state.plan!.totalQueries).toBe(3);

      // SubTopicProgress should be initialized as pending
      expect(state.subTopics).toHaveLength(2);
      expect(state.subTopics[0]).toEqual({
        agentIndex: 0,
        name: 'Fundamentals',
        status: 'pending',
        sourceCount: 0,
      });
      expect(state.subTopics[1]).toEqual({
        agentIndex: 1,
        name: 'Applications',
        status: 'pending',
        sourceCount: 0,
      });
    });
  });

  // --------------------------------------------------------------------------
  // updateProgress
  // --------------------------------------------------------------------------

  describe('updateProgress', () => {
    it('should update phase, queries completed/total, and sources for search phase', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');

      useResearchStore.getState().updateProgress(makeProgressEvent({
        phase: 'search',
        queries_completed: 2,
        queries_total: 3,
        sources_found: 12,
        elapsed_seconds: 5,
      }));

      const state = useResearchStore.getState();
      expect(state.phase).toBe('search');
      expect(state.queriesCompleted).toBe(2);
      expect(state.queriesTotal).toBe(3);
      // FINISH.md P3-106: `sources_found` is a PER-WAVE count of RAW hits and
      // `totalSources` is the DEDUPED total written when a wave finishes. This
      // test used to assert they were the same field, which is exactly the bug
      // that made the on-screen counter run backwards (40 -> 28).
      expect(state.resultsFound).toBe(12);
      expect(state.totalSources).toBe(0);
      expect(state.elapsedSeconds).toBe(5);
    });

    it('never lets the visible result counter run backwards across waves', () => {
      const store = () => useResearchStore.getState();
      store().startResearch(makeStartEvent(), 'msg-1');

      // Wave 1: 40 raw hits.
      store().updateProgress(makeProgressEvent({ phase: 'search', sources_found: 40 }));
      expect(store().resultsFound).toBe(40);

      // Wave 1 finishes and dedups down to 28. The authoritative source count
      // drops; the results-seen counter must not.
      store().completeWave({ wave_number: 1, sources_added: 40, total_sources: 28, elapsed_seconds: 30 });
      expect(store().totalSources).toBe(28);
      expect(store().resultsFound).toBe(40);

      // Wave 2 restarts the per-wave counter at 0. Offsetting keeps it climbing.
      store().startWave({ wave_number: 2, total_waves: 3, reason: 'gaps_detected' });
      store().updateProgress(makeProgressEvent({ phase: 'search', sources_found: 3 }));
      expect(store().resultsFound).toBe(43);

      // A late/duplicate event for an earlier point must not rewind it either.
      store().updateProgress(makeProgressEvent({ phase: 'search', sources_found: 1 }));
      expect(store().resultsFound).toBe(43);
    });

    it('reports queries that returned nothing so an empty search is not coverage', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().updateProgress(makeProgressEvent({
        phase: 'search',
        queries_completed: 8,
        queries_total: 16,
        queries_empty: 5,
      }));
      expect(useResearchStore.getState().queriesEmpty).toBe(5);
    });

    it('should update phase to digest', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().updateProgress(makeProgressEvent({ phase: 'digest' }));

      expect(useResearchStore.getState().phase).toBe('digest');
    });

    it('should validate agent statuses and fall back to pending for invalid values', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');

      useResearchStore.getState().updateProgress({
        phase: 'search',
        agent_sources: [
          { agent_index: 0, name: 'Topic A', status: 'searching', source_count: 5 },
          { agent_index: 1, name: 'Topic B', status: 'INVALID_STATUS', source_count: 3 },
          { agent_index: 2, name: 'Topic C', status: 'complete', source_count: 8 },
        ],
      });

      const state = useResearchStore.getState();
      expect(state.subTopics).toHaveLength(3);
      expect(state.subTopics[0].status).toBe('searching');
      expect(state.subTopics[1].status).toBe('pending'); // Invalid -> fallback
      expect(state.subTopics[2].status).toBe('complete');
    });

    it('should update agent sub-topic progress from agent_sources', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');

      useResearchStore.getState().updateProgress({
        phase: 'search',
        agent_sources: [
          { agent_index: 0, name: 'Fundamentals', status: 'searching', source_count: 7 },
          { agent_index: 1, name: 'Applications', status: 'digesting', source_count: 4 },
        ],
      });

      const state = useResearchStore.getState();
      expect(state.subTopics[0]).toEqual({
        agentIndex: 0,
        name: 'Fundamentals',
        status: 'searching',
        sourceCount: 7,
      });
      expect(state.subTopics[1]).toEqual({
        agentIndex: 1,
        name: 'Applications',
        status: 'digesting',
        sourceCount: 4,
      });
    });
  });

  // --------------------------------------------------------------------------
  // completeResearch
  // --------------------------------------------------------------------------

  describe('completeResearch', () => {
    it('should set phase to complete and populate digests, sources, and domain counts', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().completeResearch(makeCompleteEvent());

      const state = useResearchStore.getState();
      expect(state.phase).toBe('complete');
      expect(state.title).toBe('Quantum Computing Overview');
      expect(state.totalSources).toBe(24);
      expect(state.queriesTotal).toBe(3);
      expect(state.queriesCompleted).toBe(3);
      expect(state.elapsedSeconds).toBe(30);

      // Digests
      expect(state.digests).toHaveLength(2);
      expect(state.digests[0]).toEqual({
        agentIndex: 0,
        name: 'Fundamentals',
        summary: 'Summary A',
        sourceCount: 14,
      });

      // Sources
      expect(state.sources).toHaveLength(3);
      expect(state.sources[0].url).toBe('https://example.com/1');

      // Domain counts
      expect(state.domainCounts['example.com']).toBe(2);
      expect(state.domainCounts['arxiv.org']).toBe(1);

      // SubTopics should be marked as complete
      expect(state.subTopics).toHaveLength(2);
      expect(state.subTopics[0].status).toBe('complete');
      expect(state.subTopics[1].status).toBe('complete');

      // Report / PDF / response
      expect(state.reportMarkdown).toBe('# Report\n\nBody text.');
      expect(state.pdfUrl).toBe('/api/v1/research/res-001/pdf');
      expect(state.responseId).toBe('resp-001');
    });

    it('should handle missing optional sources gracefully', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().completeResearch(makeCompleteEvent({ sources: undefined }));

      const state = useResearchStore.getState();
      expect(state.sources).toEqual([]);
      expect(state.domainCounts).toEqual({});
    });

    it('keeps the empty-query count', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore
        .getState()
        .completeResearch(makeCompleteEvent({ queries_empty: 2 }));

      expect(useResearchStore.getState().queriesEmpty).toBe(2);
    });
  });

  // --------------------------------------------------------------------------
  // startWave
  // --------------------------------------------------------------------------

  describe('startWave', () => {
    it('should add a wave entry and update currentWave', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');

      useResearchStore.getState().startWave({
        wave_number: 1,
        total_waves: 3,
        reason: 'Insufficient coverage on topic A',
      });

      const state = useResearchStore.getState();
      expect(state.currentWave).toBe(1);
      expect(state.waves).toHaveLength(1);
      expect(state.waves[0]).toEqual({
        waveNumber: 1,
        reason: 'Insufficient coverage on topic A',
        sourcesAdded: 0,
        totalSources: 0, // totalSources was 0 at time of wave start
        running: true,
      });
    });

    it('should deduplicate — same wave_number is not added twice', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');

      const waveEvent: ResearchWaveStartEvent = {
        wave_number: 2,
        total_waves: 3,
        reason: 'Need more sources',
      };

      useResearchStore.getState().startWave(waveEvent);
      useResearchStore.getState().startWave(waveEvent); // Duplicate

      const state = useResearchStore.getState();
      expect(state.waves).toHaveLength(1);
      expect(state.currentWave).toBe(2);
    });

    it('should add multiple distinct waves', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');

      useResearchStore.getState().startWave({ wave_number: 1, total_waves: 3, reason: 'Wave 1' });
      useResearchStore.getState().startWave({ wave_number: 2, total_waves: 3, reason: 'Wave 2' });

      const state = useResearchStore.getState();
      expect(state.waves).toHaveLength(2);
      expect(state.currentWave).toBe(2);
    });
  });

  // --------------------------------------------------------------------------
  // completeWave
  // --------------------------------------------------------------------------

  describe('completeWave', () => {
    it('should update wave metrics and totalSources', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().startWave({ wave_number: 1, total_waves: 2, reason: 'Coverage gap' });

      useResearchStore.getState().completeWave({
        wave_number: 1,
        sources_added: 8,
        total_sources: 20,
        elapsed_seconds: 15,
      });

      const state = useResearchStore.getState();
      expect(state.totalSources).toBe(20);
      expect(state.waves[0].sourcesAdded).toBe(8);
      expect(state.waves[0].totalSources).toBe(20);
      expect(state.waves[0].running).toBe(false);
    });

    it('should only update the matching wave and leave others untouched', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().startWave({ wave_number: 1, total_waves: 3, reason: 'Wave 1' });
      useResearchStore.getState().startWave({ wave_number: 2, total_waves: 3, reason: 'Wave 2' });

      useResearchStore.getState().completeWave({
        wave_number: 2,
        sources_added: 5,
        total_sources: 30,
        elapsed_seconds: 10,
      });

      const state = useResearchStore.getState();
      // Wave 1 untouched
      expect(state.waves[0].sourcesAdded).toBe(0);
      // Wave 2 updated
      expect(state.waves[1].sourcesAdded).toBe(5);
      expect(state.waves[1].totalSources).toBe(30);
    });
  });

  // --------------------------------------------------------------------------
  // setError
  // --------------------------------------------------------------------------

  describe('setError', () => {
    it('should set phase to error and store error message', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().setError('Search timeout after 60s');

      const state = useResearchStore.getState();
      expect(state.phase).toBe('error');
      expect(state.error).toBe('Search timeout after 60s');
    });

    it('should overwrite a previous error', () => {
      useResearchStore.getState().setError('First error');
      useResearchStore.getState().setError('Second error');

      expect(useResearchStore.getState().error).toBe('Second error');
    });
  });

  // --------------------------------------------------------------------------
  // setReportMarkdown
  // --------------------------------------------------------------------------

  describe('setReportMarkdown', () => {
    it('should store markdown report', () => {
      useResearchStore.getState().setReportMarkdown('# Deep Dive\n\nFull analysis.');

      expect(useResearchStore.getState().reportMarkdown).toBe('# Deep Dive\n\nFull analysis.');
    });
  });

  // --------------------------------------------------------------------------
  // setStrategy
  // --------------------------------------------------------------------------

  describe('setStrategy', () => {
    it('should set the research strategy', () => {
      const strategy = makeStrategy({ depth_level: 'deep' });
      useResearchStore.getState().setStrategy(strategy);

      const state = useResearchStore.getState();
      expect(state.strategy).not.toBeNull();
      expect(state.strategy!.depth_level).toBe('deep');
      expect(state.strategy!.topic).toBe('Quantum Computing');
      expect(state.strategy!.questions).toHaveLength(1);
      expect(state.strategy!.search_strategy).toHaveLength(1);
    });
  });

  // --------------------------------------------------------------------------
  // setSourceCredibility
  // --------------------------------------------------------------------------

  describe('setSourceCredibility', () => {
    it('should set credibility for a URL in the Map', () => {
      const cred = makeSourceCredibility();
      useResearchStore.getState().setSourceCredibility(cred.url, cred);

      const state = useResearchStore.getState();
      expect(state.sourceCredibility).toBeInstanceOf(Map);
      expect(state.sourceCredibility.size).toBe(1);
      expect(state.sourceCredibility.get(cred.url)).toEqual(cred);
    });

    it('should overwrite credibility for an existing URL', () => {
      const url = 'https://arxiv.org/abs/2401.00001';
      useResearchStore.getState().setSourceCredibility(url, makeSourceCredibility({ overall_score: 0.5 }));
      useResearchStore.getState().setSourceCredibility(url, makeSourceCredibility({ overall_score: 0.99 }));

      const state = useResearchStore.getState();
      expect(state.sourceCredibility.size).toBe(1);
      expect(state.sourceCredibility.get(url)!.overall_score).toBe(0.99);
    });

    it('should store credibility for multiple distinct URLs', () => {
      useResearchStore.getState().setSourceCredibility(
        'https://a.com',
        makeSourceCredibility({ url: 'https://a.com', domain: 'a.com', tier: 'high' }),
      );
      useResearchStore.getState().setSourceCredibility(
        'https://b.com',
        makeSourceCredibility({ url: 'https://b.com', domain: 'b.com', tier: 'low' }),
      );

      const state = useResearchStore.getState();
      expect(state.sourceCredibility.size).toBe(2);
      expect(state.sourceCredibility.get('https://a.com')!.tier).toBe('high');
      expect(state.sourceCredibility.get('https://b.com')!.tier).toBe('low');
    });
  });

  // --------------------------------------------------------------------------
  // setFollowUpQuestions
  // --------------------------------------------------------------------------

  describe('setFollowUpQuestions', () => {
    it('should store follow-up questions', () => {
      const questions: FollowUpQuestion[] = [
        makeFollowUpQuestion({ question: 'Q1?' }),
        makeFollowUpQuestion({ question: 'Q2?' }),
      ];
      useResearchStore.getState().setFollowUpQuestions(questions);

      const state = useResearchStore.getState();
      expect(state.followUpQuestions).toHaveLength(2);
      expect(state.followUpQuestions[0].question).toBe('Q1?');
      expect(state.followUpQuestions[1].question).toBe('Q2?');
    });

    it('should replace previous follow-up questions', () => {
      useResearchStore.getState().setFollowUpQuestions([makeFollowUpQuestion({ question: 'Old?' })]);
      useResearchStore.getState().setFollowUpQuestions([makeFollowUpQuestion({ question: 'New?' })]);

      expect(useResearchStore.getState().followUpQuestions).toHaveLength(1);
      expect(useResearchStore.getState().followUpQuestions[0].question).toBe('New?');
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should clear all state with fresh containers', () => {
      // Populate the store with a full research session
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      useResearchStore.getState().setPlan(makePlanEvent());
      useResearchStore.getState().updateProgress(makeProgressEvent());
      useResearchStore.getState().startWave({ wave_number: 1, total_waves: 2, reason: 'Gap' });
      useResearchStore.getState().setStrategy(makeStrategy());
      useResearchStore.getState().setSourceCredibility('https://x.com', makeSourceCredibility({ url: 'https://x.com' }));
      useResearchStore.getState().setFollowUpQuestions([makeFollowUpQuestion()]);
      useResearchStore.getState().setReportMarkdown('# Report');
      useResearchStore.getState().completeResearch(makeCompleteEvent());

      useResearchStore.getState().reset();

      const state = useResearchStore.getState();
      expect(state.activeResearchId).toBeNull();
      expect(state.messageId).toBeNull();
      expect(state.phase).toBe('idle');
      expect(state.query).toBe('');
      expect(state.title).toBe('');
      expect(state.plan).toBeNull();
      expect(state.subTopics).toEqual([]);
      expect(state.queriesCompleted).toBe(0);
      expect(state.queriesTotal).toBe(0);
      expect(state.totalSources).toBe(0);
      expect(state.digests).toEqual([]);
      expect(state.waves).toEqual([]);
      expect(state.sources).toEqual([]);
      expect(state.currentWave).toBeNull();
      expect(state.domainCounts).toEqual({});
      expect(state.reportMarkdown).toBe('');
      expect(state.pdfUrl).toBeNull();
      expect(state.responseId).toBeNull();
      expect(state.strategy).toBeNull();
      expect(state.sourceCredibility).toBeInstanceOf(Map);
      expect(state.sourceCredibility.size).toBe(0);
      expect(state.followUpQuestions).toEqual([]);
    });

    it('should produce fresh containers that do not share references with prior state', () => {
      useResearchStore.getState().startResearch(makeStartEvent(), 'msg-1');
      const prevSubTopics = useResearchStore.getState().subTopics;

      useResearchStore.getState().reset();

      const newSubTopics = useResearchStore.getState().subTopics;
      // Different array references => mutation-safe
      expect(newSubTopics).not.toBe(prevSubTopics);
    });
  });
});
