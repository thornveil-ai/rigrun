// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset, registerStoreRef } from '@/lib/store-registry';
import { useContentPanelStore } from '@/stores/contentPanelStore';

// ---------------------------------------------------------------------------
// researchStore
//
// Manages the state of the multi-agent research pipeline. Updated in real-time
// by SSE events (research_start, research_plan, research_progress,
// research_complete) dispatched from useStreamingChat → useSendMessage.
//
// UI consumers:
//   - ResearchCard (inline in chat bubble) — reads phase, progress, timer
//   - ContentPanelResearch (right-side panel) — reads full detail state
// ---------------------------------------------------------------------------

// --- Sub-types ---------------------------------------------------------------

export interface ResearchSubTopic {
  name: string;
  queries: string[];
  agentIndex: number;
}

export interface SubTopicProgress {
  agentIndex: number;
  name: string;
  /**
   * P0-470. `failed` and `no_sources` are new terminal states, and they are new
   * because the SERVER used to serialise a hardcoded `'complete'` for every
   * sub-topic including the ones whose summariser call errored -- so a run
   * where six of six summaries failed reported six complete sub-agents.
   */
  status: 'pending' | 'searching' | 'digesting' | 'complete' | 'failed' | 'no_sources';
  sourceCount: number;
}

export interface ResearchDigest {
  agentIndex: number;
  name: string;
  summary: string;
  sourceCount: number;
  /** P0-470. See SectionStatus. Absent on reports persisted before it landed. */
  status?: SectionStatus;
  /** The summariser's own error text when `status` is `failed`. Shown, never matched. */
  failureReason?: string;
}

/** What happened to ONE section's summarisation. Mirrors research.SectionStatus*. */
export type SectionStatus = 'summarized' | 'failed' | 'no_sources';

/**
 * WHETHER THIS REPORT WAS BUILT OVER ANYTHING -- FINISH.md P0-470.
 *
 * 52A drove a 296-source / 13m 42s run in which every one of six section
 * summaries failed. The report model was handed six copies of "Summary
 * generation failed.", refused, and its refusal -- *"I cannot fulfill this
 * request because the 'Research Findings' provided do not contain any
 * information"* -- was rendered by this product under the heading "read the
 * full analysis", above the label "296 sources cited".
 *
 * That is worse than a blank panel and worse than an error, because both of
 * those are legible as failures and this one is not.
 *
 * THE RENDERER MUST NOT DECIDE THIS BY LOOKING AT THE REPORT TEXT. Matching
 * "I cannot" / "I'm sorry" is a hardcoded fallback: it is English-only in a
 * product shipping five languages, it depends on which model answered, and it
 * mis-fires on a genuine report whose subject is refusals. The signal comes
 * from the pipeline, which knows because it holds the summariser's `err`.
 *
 * - `complete` -- every section was summarised (or the report did not come
 *   from the sectioned pipeline at all, which is the same absence of a warning
 *   to make).
 * - `partial`  -- some sections were summarised and some were not. Real, and
 *   incomplete, and both halves have to reach the screen.
 * - `none`     -- NO section was summarised. Whatever the report model then
 *   produced came from nothing, so it is a refusal or an invention. It is not
 *   a report, and it must not be presented as one.
 * - `fallback` -- the sections were summarised and the REPORT MODEL failed, so
 *   the panel holds the server's concatenation of the section digests rather
 *   than a written analysis. FINISH.md P0-267: this is a SECOND, independent
 *   degradation, and until wave 68 the three values above could not express it
 *   -- a run whose sections all succeeded answered `complete`, and the panel
 *   showed a concatenation under "read the full analysis".
 */
export type SynthesisStatus = 'complete' | 'partial' | 'none' | 'fallback';

/** The section outcome for one research run. See SynthesisStatus. */
export interface ResearchSynthesis {
  status: SynthesisStatus;
  /** How many sections the plan had. */
  total: number;
  /** How many of them produced no summary. */
  failed: number;
}

/**
 * Narrow untrusted metadata into a ResearchSynthesis, or null.
 *
 * Returns null -- not a cheerful `complete` -- when the keys are absent or
 * malformed, because absent means "this report predates P0-470, and I do not
 * know". A null renders no banner and makes no claim; a fabricated `complete`
 * would assert the report is sound on no evidence, which is the defect.
 */
export function parseSynthesis(
  status: unknown,
  total: unknown,
  failed: unknown,
): ResearchSynthesis | null {
  // P0-267. A status the client does not know about narrows to null, and null
  // renders NO banner -- so an unrecognised value is not a warning that fails
  // to appear, it is a warning that appears as a healthy report. Every value
  // the server can send must have an arm here AND copy in SynthesisNotice.
  if (
    status !== 'complete' &&
    status !== 'partial' &&
    status !== 'none' &&
    status !== 'fallback'
  ) {
    return null;
  }
  if (typeof total !== 'number' || typeof failed !== 'number') return null;
  if (!Number.isFinite(total) || !Number.isFinite(failed)) return null;
  return { status, total, failed };
}

export type ResearchPhase =
  | 'idle'
  | 'starting'
  | 'plan'
  | 'search'
  | 'digest'
  | 'report'
  | 'complete'
  | 'error';

// --- SSE event payloads (match Go backend types.go) --------------------------

export interface ResearchStartEvent {
  research_id: string;
  title: string;
  query: string;
}

export interface ResearchPlanEvent {
  title: string;
  sub_topics: Array<{
    name: string;
    queries: string[];
    agent_index: number;
  }>;
  total_queries: number;
}

export interface ResearchProgressEvent {
  phase: 'search' | 'digest' | string;
  /**
   * FINISH.md P0-2667. The sentence the pipeline wrote when it entered this
   * phase. Present on the five PHASE ANNOUNCEMENTS -- "Creating research
   * plan...", "Writing research report...", "Generating research
   * strategy...", "Wave N: Creating plan..." -- which the server used to drop
   * because they carry no other payload. Each marks the start of a stretch
   * that emits nothing else until it finishes; 234.6 s of one measured 855.8 s
   * run was silence the producer had already written the words to fill.
   */
  status?: string;
  queries_completed?: number;
  queries_total?: number;
  sources_found?: number;
  /** How many of queries_completed returned ZERO results. */
  queries_empty?: number;
  current_query?: string;
  agent_sources?: Array<{
    agent_index: number;
    name: string;
    status: string;
    source_count: number;
  }>;
  digests_completed?: number;
  digests_total?: number;
  elapsed_seconds?: number;
}

export interface ResearchCompleteEvent {
  title: string;
  total_sources: number;
  total_queries: number;
  queries_empty?: number;
  elapsed_seconds: number;
  digests: Array<{
    agent_index: number;
    name: string;
    summary: string;
    source_count: number;
    status?: string;
    failure_reason?: string;
  }>;
  sources?: Array<{
    id: number;
    title: string;
    url: string;
    domain: string;
  }>;
  pdf_url?: string;
  response_id?: string;
  message_id?: string;
  report_markdown?: string;
  /** P0-470. Arrives in the SAME event as report_markdown, deliberately. */
  sections_total?: number;
  sections_failed?: number;
  synthesis_status?: string;
  stop_reason?: string;
  verification?: Verification | null;
  verification_status?: string;
}

/** Sent as a separate SSE event after pipeline completion with the full report. */
export interface ResearchReportEvent {
  report_markdown: string;
  pdf_url?: string;
  response_id?: string;
  message_id?: string;
}

// --- Enhanced research types (Feature 5) ----------------------------------

export interface ResearchStrategy {
  topic: string;
  depth_level: 'quick' | 'standard' | 'deep' | 'comprehensive';
  questions: ResearchQuestion[];
  hypotheses: string[];
  search_strategy: SearchPhase[];
  estimated_time: string;
}

export interface ResearchQuestion {
  question: string;
  priority: number;
  category: string;
}

export interface SearchPhase {
  phase: number;
  queries: string[];
  purpose: string;
  max_results: number;
}

export interface SourceCredibility {
  url: string;
  domain: string;
  domain_tier: number;
  recency_score: number;
  cross_ref_count: number;
  overall_score: number;
  tier: 'high' | 'medium' | 'low' | 'unrated' | 'unknown';
}

export type SourceDisplayTier = 'high' | 'medium' | 'low' | 'unrated';

/**
 * Normalise a SourceCredibility tier for UI display (BB3). Unlisted sites
 * (domain_tier === 4) are always displayed as "unrated" in a neutral colour,
 * including persisted runs scored before BB3; red ("low") is reserved for
 * known low-credibility / content-farm domains (domain_tier === 5 or explicit
 * "low" on a non-tier-4 record).
 */
export function resolveSourceDisplayTier(
  cred: SourceCredibility | null | undefined,
): SourceDisplayTier {
  if (!cred) return 'unrated';
  if (cred.domain_tier === 5) return 'low';
  if (cred.tier === 'unrated' || cred.tier === 'unknown') return 'unrated';
  if (cred.domain_tier === 4 && cred.tier === 'low') return 'unrated';
  return cred.tier;
}

export interface CredibilityMixCounts {
  total: number;
  established: number;
  high: number;
  medium: number;
  unrated: number;
  low: number;
}

export function summarizeCredibilityMix(creds: SourceCredibility[]): CredibilityMixCounts {
  const counts: CredibilityMixCounts = {
    total: creds.length,
    established: 0,
    high: 0,
    medium: 0,
    unrated: 0,
    low: 0,
  };
  for (const cred of creds) {
    const tier = resolveSourceDisplayTier(cred);
    if (tier === 'high') {
      counts.high++;
      counts.established++;
    } else if (tier === 'medium') {
      counts.medium++;
      counts.established++;
    } else if (tier === 'low') {
      counts.low++;
    } else {
      counts.unrated++;
    }
  }
  return counts;
}

export interface FollowUpQuestion {
  question: string;
  rationale: string;
  depth: string;
}

// --- Trust Layer (verification / self-critique) ---------------------------

export interface ClaimVerdict {
  text: string;
  status: 'supported' | 'flagged' | 'uncertain';
  note?: string;
  sourceIds?: number[];
}

export interface Verification {
  confidence: number; // 0..1
  supported: number;
  flagged: number;
  claims: ClaimVerdict[];
  gaps: string[];
}

/**
 * What HAPPENED to the trust audit, which a null `verification` cannot say.
 *
 * P3-171: a missing verdict rendered one generic "audit n/a" badge for two
 * different facts -- the audit ran and FAILED, and no audit was ever
 * attempted. The server now sends `verificationStatus` on every persisted
 * research message so a reader can tell them apart.
 *
 * Absent (a message written before the server sent it) means UNKNOWN, and
 * unknown is presented as "not attempted", never as a failure: asserting a
 * failure that may not have happened is the worse of the two errors.
 */
export type VerificationStatus = 'completed' | 'failed' | 'not_attempted';

/** Narrow an unknown metadata value to a VerificationStatus, or null. */
export function parseVerificationStatus(v: unknown): VerificationStatus | null {
  return v === 'completed' || v === 'failed' || v === 'not_attempted' ? v : null;
}

// --- Wave events (multi-wave research) ------------------------------------

export interface ResearchSource {
  id: number;
  title: string;
  url: string;
  domain: string;
}

export interface ResearchWave {
  waveNumber: number;
  reason: string;
  sourcesAdded: number;
  totalSources: number;
  running?: boolean;
  openQuestions?: string[];
}

export interface ResearchWaveStartEvent {
  wave_number: number;
  total_waves: number;
  reason: string;
  open_questions?: string[];
}

export interface ResearchWaveCompleteEvent {
  wave_number: number;
  sources_added: number;
  total_sources: number;
  elapsed_seconds: number;
}

// --- Store interface ---------------------------------------------------------

interface ResearchStore {
  // State
  activeResearchId: string | null;
  messageId: string | null;
  conversationId: string | null;
  query: string;
  title: string;
  phase: ResearchPhase;
  /**
   * FINISH.md P0-2667. The most recent phase announcement, rendered in the
   * research panel's status line. Deliberately NOT part of ResearchSnapshot:
   * it describes what the pipeline is doing right now, and restoring a stale
   * "Writing research report..." onto a conversation that finished hours ago
   * would be a claim rather than a status.
   */
  statusText: string;
  plan: {
    title: string;
    subTopics: ResearchSubTopic[];
    totalQueries: number;
  } | null;
  subTopics: SubTopicProgress[];
  queriesCompleted: number;
  queriesTotal: number;
  /** Queries that completed but returned nothing (a failed search is not coverage). */
  queriesEmpty: number;
  totalSources: number;
  /**
   * Monotonic count of raw search hits seen so far, across every wave.
   *
   * P3-106: `sources_found` on the search event is a PER-WAVE counter that
   * restarts at 0, while `totalSources` is the DEDUPED total written at wave
   * completion. Both were assigned to the same field, so the number on screen
   * ran backwards mid-run (40 -> 28). They are now separate values and this
   * one can only increase.
   */
  resultsFound: number;
  /** resultsFound at the moment the current wave started (per-wave offset). */
  resultsAtWaveStart: number;
  elapsedSeconds: number;
  digests: ResearchDigest[];
  startedAt: number | null;
  error: string | null;
  waves: ResearchWave[];
  sources: ResearchSource[];
  currentWave: number | null;
  domainCounts: Record<string, number>;
  reportMarkdown: string;
  pdfUrl: string | null;
  responseId: string | null;

  // Enhanced research state (Feature 5)
  strategy: ResearchStrategy | null;
  sourceCredibility: Map<string, SourceCredibility>;
  followUpQuestions: FollowUpQuestion[];
  verification: Verification | null;
  /** P3-171. See VerificationStatus. */
  verificationStatus: VerificationStatus | null;
  /** P0-470. See SynthesisStatus. Null means "this report predates the field". */
  synthesis: ResearchSynthesis | null;
  stopReason: string | null;

  // Per-conversation snapshots so switching conversations doesn't
  // destroy in-progress research. Keyed by conversation id.
  snapshots: Map<string, ResearchSnapshot>;

  // Actions
  startResearch: (data: ResearchStartEvent, messageId: string, conversationId?: string | null) => void;
  setPlan: (data: ResearchPlanEvent) => void;
  updateProgress: (data: ResearchProgressEvent) => void;
  completeResearch: (data: ResearchCompleteEvent) => void;
  startWave: (data: ResearchWaveStartEvent) => void;
  completeWave: (data: ResearchWaveCompleteEvent) => void;
  setError: (error: string) => void;
  setReportMarkdown: (markdown: string) => void;

  // Enhanced research actions (Feature 5)
  setStrategy: (strategy: ResearchStrategy) => void;
  setSourceCredibility: (url: string, credibility: SourceCredibility) => void;
  setFollowUpQuestions: (questions: FollowUpQuestion[]) => void;

  // Conversation-scoped lifecycle
  snapshotForConversation: (conversationId: string | null) => void;
  hydrateForConversation: (conversationId: string | null) => void;
  hydrateFromMessageMetadata: (
    conversationId: string | null,
    messageId: string,
    metaResearch: unknown,
  ) => void;
  cancel: () => void;

  reset: () => void;
}

/**
 * Snapshot of all live research state. Stored per-conversation so switching
 * conversations preserves any in-progress research and allows round-tripping
 * back into the detail panel.
 */
export interface ResearchSnapshot {
  activeResearchId: string | null;
  messageId: string | null;
  query: string;
  title: string;
  phase: ResearchPhase;
  plan: ResearchStore['plan'];
  subTopics: SubTopicProgress[];
  queriesCompleted: number;
  queriesTotal: number;
  queriesEmpty: number;
  totalSources: number;
  resultsFound: number;
  resultsAtWaveStart: number;
  elapsedSeconds: number;
  digests: ResearchDigest[];
  startedAt: number | null;
  error: string | null;
  waves: ResearchWave[];
  sources: ResearchSource[];
  currentWave: number | null;
  domainCounts: Record<string, number>;
  reportMarkdown: string;
  pdfUrl: string | null;
  responseId: string | null;
  strategy: ResearchStrategy | null;
  sourceCredibility: Map<string, SourceCredibility>;
  followUpQuestions: FollowUpQuestion[];
  verification: Verification | null;
  verificationStatus: VerificationStatus | null;
  synthesis: ResearchSynthesis | null;
  stopReason: string | null;
}

const initialLiveState = {
  activeResearchId: null as string | null,
  messageId: null as string | null,
  conversationId: null as string | null,
  query: '',
  title: '',
  phase: 'idle' as ResearchPhase,
  statusText: '',
  plan: null as ResearchStore['plan'],
  subTopics: [] as SubTopicProgress[],
  queriesCompleted: 0,
  queriesTotal: 0,
  queriesEmpty: 0,
  totalSources: 0,
  resultsFound: 0,
  resultsAtWaveStart: 0,
  elapsedSeconds: 0,
  digests: [] as ResearchDigest[],
  startedAt: null as number | null,
  error: null as string | null,
  waves: [] as ResearchWave[],
  sources: [] as ResearchSource[],
  currentWave: null as number | null,
  domainCounts: {} as Record<string, number>,
  reportMarkdown: '',
  pdfUrl: null as string | null,
  responseId: null as string | null,
  // Enhanced research initial state (Feature 5)
  strategy: null as ResearchStrategy | null,
  sourceCredibility: new Map<string, SourceCredibility>(),
  followUpQuestions: [] as FollowUpQuestion[],
  verification: null as Verification | null,
  verificationStatus: null as VerificationStatus | null,
  synthesis: null as ResearchSynthesis | null,
  stopReason: null as string | null,
};

/** Freshly-constructed empty containers for reset/hydrate paths. */
function freshLiveState() {
  return {
    ...initialLiveState,
    subTopics: [] as SubTopicProgress[],
    digests: [] as ResearchDigest[],
    waves: [] as ResearchWave[],
    sources: [] as ResearchSource[],
    sourceCredibility: new Map<string, SourceCredibility>(),
    followUpQuestions: [] as FollowUpQuestion[],
  };
}

/** Narrow an unknown wire value to a SectionStatus, or undefined. */
export function parseSectionStatus(v: unknown): SectionStatus | undefined {
  return v === 'summarized' || v === 'failed' || v === 'no_sources' ? v : undefined;
}

/**
 * Map a section outcome onto the sub-agent card's status vocabulary.
 *
 * An ABSENT status maps to 'complete', matching the server's own rule: a report
 * persisted before P0-470 must not retroactively grow a warning neither side
 * can substantiate.
 */
export function subTopicStatusFor(v: SectionStatus | undefined): SubTopicProgress['status'] {
  if (v === 'failed') return 'failed';
  if (v === 'no_sources') return 'no_sources';
  return 'complete';
}

/** Extract the live-state fields from a full store state for snapshotting. */
function liveStateFrom(state: ResearchStore): ResearchSnapshot {
  return {
    activeResearchId: state.activeResearchId,
    messageId: state.messageId,
    query: state.query,
    title: state.title,
    phase: state.phase,
    plan: state.plan,
    subTopics: state.subTopics,
    queriesCompleted: state.queriesCompleted,
    queriesTotal: state.queriesTotal,
    queriesEmpty: state.queriesEmpty,
    totalSources: state.totalSources,
    resultsFound: state.resultsFound,
    resultsAtWaveStart: state.resultsAtWaveStart,
    elapsedSeconds: state.elapsedSeconds,
    digests: state.digests,
    startedAt: state.startedAt,
    error: state.error,
    waves: state.waves,
    sources: state.sources,
    currentWave: state.currentWave,
    domainCounts: state.domainCounts,
    reportMarkdown: state.reportMarkdown,
    pdfUrl: state.pdfUrl,
    responseId: state.responseId,
    strategy: state.strategy,
    sourceCredibility: state.sourceCredibility,
    followUpQuestions: state.followUpQuestions,
    verification: state.verification,
    verificationStatus: state.verificationStatus,
    synthesis: state.synthesis,
    stopReason: state.stopReason,
  };
}

/** Snapshot → live-state fragment used when restoring into the live store. */
function applySnapshot(snap: ResearchSnapshot) {
  return {
    activeResearchId: snap.activeResearchId,
    messageId: snap.messageId,
    query: snap.query,
    title: snap.title,
    phase: snap.phase,
    plan: snap.plan,
    subTopics: snap.subTopics,
    queriesCompleted: snap.queriesCompleted,
    queriesTotal: snap.queriesTotal,
    queriesEmpty: snap.queriesEmpty,
    totalSources: snap.totalSources,
    resultsFound: snap.resultsFound,
    resultsAtWaveStart: snap.resultsAtWaveStart,
    elapsedSeconds: snap.elapsedSeconds,
    digests: snap.digests,
    startedAt: snap.startedAt,
    error: snap.error,
    waves: snap.waves,
    sources: snap.sources,
    currentWave: snap.currentWave,
    domainCounts: snap.domainCounts,
    reportMarkdown: snap.reportMarkdown,
    pdfUrl: snap.pdfUrl,
    responseId: snap.responseId,
    strategy: snap.strategy,
    sourceCredibility: snap.sourceCredibility,
    followUpQuestions: snap.followUpQuestions,
    verification: snap.verification,
    verificationStatus: snap.verificationStatus,
    synthesis: snap.synthesis,
    stopReason: snap.stopReason,
  };
}

export const useResearchStore = create<ResearchStore>((set, get) => ({
  ...initialLiveState,
  snapshots: new Map<string, ResearchSnapshot>(),

  startResearch: (data, messageId, conversationId = null) => {
    // FIX: Validate research_id before starting. Missing or empty ID would
    // make it impossible to correlate subsequent SSE events with this session.
    if (!data.research_id) {
      console.error('[researchStore] startResearch called with empty research_id');
      return;
    }
    set({
      activeResearchId: data.research_id,
      messageId,
      conversationId,
      query: data.query,
      title: data.title,
      phase: 'starting',
      plan: null,
      subTopics: [],
      queriesCompleted: 0,
      queriesTotal: 0,
      queriesEmpty: 0,
      totalSources: 0,
      resultsFound: 0,
      resultsAtWaveStart: 0,
      elapsedSeconds: 0,
      digests: [],
      startedAt: Date.now(),
      error: null,
      waves: [],
      currentWave: null,
      sources: [],
      domainCounts: {},
      reportMarkdown: '',
      pdfUrl: null,
      responseId: null,
      // Reset enhanced research state
      strategy: null,
      sourceCredibility: new Map(),
      followUpQuestions: [],
      stopReason: null,
    });
  },

  setPlan: (data) =>
    set({
      title: data.title,
      phase: 'plan',
      plan: {
        title: data.title,
        subTopics: data.sub_topics.map((st) => ({
          name: st.name,
          queries: st.queries,
          agentIndex: st.agent_index,
        })),
        totalQueries: data.total_queries,
      },
      queriesTotal: data.total_queries,
      subTopics: data.sub_topics.map((st) => ({
        agentIndex: st.agent_index,
        name: st.name,
        status: 'pending',
        sourceCount: 0,
      })),
    }),

  updateProgress: (data) =>
    set((state) => {
      const updates: Partial<ResearchStore> = {};

      // FINISH.md P0-2667. A PHASE ANNOUNCEMENT arrives here: a progress
      // event whose only content is `status`, forwarded under
      // `research_progress` because the `research_plan` arm calls
      // `data.sub_topics.map(...)` and would throw on it.
      //
      // The phase is advanced but never REWOUND. "Wave 2: Creating plan..."
      // announces a plan phase in the middle of a run whose steps already show
      // search and digest done, and driving the indicator backwards there
      // reads as a fault rather than as progress -- so the sentence still
      // reaches the user through statusText while the step row keeps its
      // furthest point. The order below is the one content-panel-research.tsx
      // uses to decide which step is active.
      if (typeof data.status === 'string' && data.status.trim() !== '') {
        updates.statusText = data.status;
        const order: ResearchPhase[] = ['idle', 'starting', 'plan', 'search', 'digest', 'report', 'complete'];
        const announced = order.indexOf(data.phase as ResearchPhase);
        if (announced > 0 && announced > order.indexOf(state.phase)) {
          updates.phase = data.phase as ResearchPhase;
        }
      }

      if (data.phase === 'search') {
        updates.phase = 'search';
        if (data.queries_completed !== undefined) updates.queriesCompleted = data.queries_completed;
        if (data.queries_total !== undefined) updates.queriesTotal = data.queries_total;
        if (data.queries_empty !== undefined) updates.queriesEmpty = data.queries_empty;
        if (data.sources_found !== undefined) {
          // `sources_found` restarts at 0 on every wave and counts RAW hits;
          // `totalSources` is the deduped total written when a wave finishes.
          // Assigning the former to the latter is what made the visible counter
          // run backwards. Offset by the wave's starting point and clamp so the
          // displayed number can only ever advance.
          updates.resultsFound = Math.max(
            state.resultsFound,
            state.resultsAtWaveStart + data.sources_found,
          );
        }
      } else if (data.phase === 'digest') {
        updates.phase = 'digest';
      }

      if (data.elapsed_seconds !== undefined) updates.elapsedSeconds = data.elapsed_seconds;

      // Update per-agent progress from agent_sources array.
      // FIX: Validate status string at runtime instead of blind 'as' cast.
      // Invalid statuses from the backend fall back to 'pending'.
      if (data.agent_sources) {
        const validStatuses = new Set<SubTopicProgress['status']>(['pending', 'searching', 'digesting', 'complete']);
        updates.subTopics = data.agent_sources.map((as) => ({
          agentIndex: as.agent_index,
          name: as.name,
          status: validStatuses.has(as.status as SubTopicProgress['status'])
            ? (as.status as SubTopicProgress['status'])
            : 'pending',
          sourceCount: as.source_count,
        }));
      }

      return { ...state, ...updates };
    }),

  completeResearch: (data) =>
    set((state) => ({
      phase: 'complete',
      title: data.title,
      totalSources: data.total_sources,
      queriesTotal: data.total_queries,
      queriesCompleted: data.total_queries,
      queriesEmpty: data.queries_empty ?? 0,
      elapsedSeconds: data.elapsed_seconds,
      waves: state.waves.map((w) => ({ ...w, running: false })),
      digests: data.digests.map((d) => ({
        agentIndex: d.agent_index,
        name: d.name,
        summary: d.summary,
        sourceCount: d.source_count,
        status: parseSectionStatus(d.status),
        failureReason: typeof d.failure_reason === 'string' ? d.failure_reason : undefined,
      })),
      // P0-470. This was `'complete' as const` for every sub-topic, mirroring
      // the server's own hardcoded 'complete'. Two independent places asserting
      // the same unmeasured claim is how a failed run looked finished from
      // both the live stream and the reload.
      subTopics: data.digests.map((d) => ({
        agentIndex: d.agent_index,
        name: d.name,
        status: subTopicStatusFor(parseSectionStatus(d.status)),
        sourceCount: d.source_count,
      })),
      synthesis: parseSynthesis(
        data.synthesis_status,
        data.sections_total,
        data.sections_failed,
      ),
      stopReason: typeof data.stop_reason === 'string' && data.stop_reason ? data.stop_reason : null,
      sources: (data.sources ?? []).map((s) => ({
        id: s.id,
        title: s.title,
        url: s.url,
        domain: s.domain,
      })),
      domainCounts: (data.sources ?? []).reduce<Record<string, number>>((acc, s) => {
        acc[s.domain] = (acc[s.domain] ?? 0) + 1;
        return acc;
      }, {}),
      reportMarkdown: data.report_markdown ?? '',
      pdfUrl: data.pdf_url ?? null,
      responseId: data.response_id ?? null,
      verification:
        data.verification && typeof data.verification === 'object'
          ? data.verification
          : state.verification,
      verificationStatus:
        parseVerificationStatus(data.verification_status) ?? state.verificationStatus,
    })),

  startWave: (data) =>
    set((state) => {
      // Deduplicate: don't add a wave that already exists
      if (state.waves.some((w) => w.waveNumber === data.wave_number)) {
        return { currentWave: data.wave_number };
      }
      return {
        currentWave: data.wave_number,
        // Anchor the next wave's per-wave hit counter to what has already been
        // seen, so resultsFound keeps climbing instead of restarting at zero.
        resultsAtWaveStart: state.resultsFound,
        queriesEmpty: 0,
        waves: [
          ...state.waves,
          {
            waveNumber: data.wave_number,
            reason: data.reason,
            sourcesAdded: 0,
            totalSources: state.totalSources,
            running: true,
            ...(Array.isArray(data.open_questions) && data.open_questions.length > 0
              ? { openQuestions: data.open_questions }
              : {}),
          },
        ],
      };
    }),

  completeWave: (data) =>
    set((state) => ({
      totalSources: data.total_sources,
      resultsFound: Math.max(state.resultsFound, data.total_sources),
      waves: state.waves.map((w) =>
        w.waveNumber === data.wave_number
          ? { ...w, sourcesAdded: data.sources_added, totalSources: data.total_sources, running: false }
          : w
      ),
    })),

  setError: (error) =>
    set({ phase: 'error', error }),

  setReportMarkdown: (markdown) =>
    set({ reportMarkdown: markdown }),

  // Enhanced research actions (Feature 5)
  setStrategy: (strategy) =>
    set({ strategy }),


  setSourceCredibility: (url, credibility) =>
    set((state) => {
      const next = new Map(state.sourceCredibility);
      next.set(url, credibility);
      return { sourceCredibility: next };
    }),


  setFollowUpQuestions: (questions) =>
    set({ followUpQuestions: questions }),

  /**
   * Save the current live research state into the per-conversation snapshot
   * map keyed by `conversationId`. Called by conversationStore right before
   * switching away from a conversation so the research in flight is not lost.
   *
   * If there's nothing meaningful to snapshot (phase is 'idle' AND no
   * activeResearchId), we skip — avoids polluting the map with empties.
   */
  snapshotForConversation: (conversationId) => {
    if (!conversationId) return;
    const state = get();
    if (state.phase === 'idle' && !state.activeResearchId) return;
    const snap = liveStateFrom(state);
    const next = new Map(state.snapshots);
    next.set(conversationId, snap);
    set({ snapshots: next });
  },

  /**
   * Restore the live research state for the given conversation, or clear the
   * live state if no snapshot exists. Called by conversationStore AFTER
   * switching so the detail panel and inline card match the conversation.
   *
   * Side effect: dynamically imports `useContentPanelStore` and closes the
   * panel when the target conversation has no research snapshot, so the
   * previous conversation's research doesn't bleed into an empty view.
   */
  hydrateForConversation: (conversationId) => {
    if (!conversationId) {
      set({ ...freshLiveState() });
      useContentPanelStore.getState().close();
      return;
    }
    const snap = get().snapshots.get(conversationId);
    if (snap) {
      set({ ...applySnapshot(snap), conversationId });
    } else {
      set({ ...freshLiveState(), conversationId });
      // No research for this conversation → make absolutely sure the panel
      // isn't displaying someone else's state.
      useContentPanelStore.getState().close();
    }
  },

  /**
   * Rebuild live state from a message's persisted `metadata.research` payload.
   * Used when loading a conversation that has a completed research response
   * but no in-memory snapshot (e.g. fresh app launch). Non-destructive:
   * only applies fields present in the metadata; leaves the rest at defaults.
   */
  hydrateFromMessageMetadata: (conversationId, messageId, metaResearch) => {
    if (!metaResearch || typeof metaResearch !== 'object') return;
    const m = metaResearch as Record<string, unknown>;
    const phase = (m.phase as ResearchPhase | undefined) ?? 'complete';
    set((state) => ({
      ...state,
      conversationId,
      messageId,
      activeResearchId: typeof m.id === 'string' ? m.id : state.activeResearchId,
      query: typeof m.query === 'string' ? m.query : state.query,
      title: typeof m.title === 'string' ? m.title : state.title,
      phase,
      plan: (m.plan && typeof m.plan === 'object')
        ? (m.plan as ResearchStore['plan'])
        : state.plan,
      digests: Array.isArray(m.digests) ? (m.digests as ResearchDigest[]) : state.digests,
      subTopics: Array.isArray(m.subTopics) ? (m.subTopics as SubTopicProgress[]) : state.subTopics,
      sources: Array.isArray(m.sources) ? (m.sources as ResearchSource[]) : state.sources,
      waves: Array.isArray(m.waves) ? (m.waves as ResearchWave[]) : state.waves,
      domainCounts: (m.domainCounts && typeof m.domainCounts === 'object' && !Array.isArray(m.domainCounts))
        ? (m.domainCounts as Record<string, number>)
        : state.domainCounts,
      totalSources: typeof m.totalSources === 'number' ? m.totalSources : state.totalSources,
      queriesTotal: typeof m.totalQueries === 'number' ? m.totalQueries : state.queriesTotal,
      queriesCompleted: typeof m.queriesCompleted === 'number' ? m.queriesCompleted : state.queriesCompleted,
      queriesEmpty: typeof m.queriesEmpty === 'number' ? m.queriesEmpty : state.queriesEmpty,
      elapsedSeconds: typeof m.elapsedSeconds === 'number' ? m.elapsedSeconds : state.elapsedSeconds,
      reportMarkdown: typeof m.reportMarkdown === 'string' ? m.reportMarkdown : state.reportMarkdown,
      pdfUrl: typeof m.pdfUrl === 'string' ? m.pdfUrl : state.pdfUrl,
      responseId: typeof m.responseId === 'string' ? m.responseId : state.responseId,
      strategy: (m.strategy && typeof m.strategy === 'object')
        ? (m.strategy as ResearchStrategy)
        : state.strategy,
      followUpQuestions: Array.isArray(m.followUpQuestions)
        ? (m.followUpQuestions as FollowUpQuestion[])
        : state.followUpQuestions,
      verification: (m.verification && typeof m.verification === 'object')
        ? (m.verification as Verification)
        : state.verification,
      // P3-171: the key the server writes on EVERY persisted research message,
      // including when `verification` itself is null -- that null is precisely
      // the case the client could not read.
      verificationStatus: parseVerificationStatus(m.verificationStatus) ?? state.verificationStatus,
      // P0-470: the server writes these three on EVERY persisted research
      // message, so a reloaded conversation warns exactly as the live one did.
      // A report persisted before the field existed parses to null and is
      // presented with no claim either way.
      synthesis: parseSynthesis(m.synthesisStatus, m.sectionsTotal, m.sectionsFailed)
        ?? state.synthesis,
      stopReason: typeof m.stopReason === 'string' ? m.stopReason : state.stopReason,
    }));
  },

  /**
   * Stop the currently-live research from the UI's perspective. Marks the
   * current conversation's snapshot as an error state so the card renders a
   * terminal state instead of perpetual in-progress. Does NOT kill the backend
   * pipeline; a server-side cancel endpoint is a follow-up.
   */
  cancel: () => {
    set((state) => {
      const cancelled: Partial<ResearchStore> = {
        phase: 'error' as ResearchPhase,
        error: 'Cancelled by user',
      };
      // Also update the snapshot for this conversation so revisits show the
      // cancelled state instead of the last in-flight state.
      if (state.conversationId) {
        const next = new Map(state.snapshots);
        const prev = next.get(state.conversationId);
        if (prev) {
          next.set(state.conversationId, {
            ...prev,
            phase: 'error',
            error: 'Cancelled by user',
          });
          return { ...cancelled, snapshots: next };
        }
      }
      return cancelled;
    });
  },

  reset: () => set((state) => ({
    ...freshLiveState(),
    // Intentionally preserve snapshots across resets — they're long-lived
    // per-conversation history, not live state. Only hard-reset clears them.
    snapshots: state.snapshots,
  })),
}));

// Self-register for global store reset (logout, etc.)
registerStoreReset('research', () => useResearchStore.getState().reset());
registerStoreRef('researchStore', useResearchStore);
