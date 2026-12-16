// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  useResearchStore,
  type ResearchSubTopic,
  type SubTopicProgress,
  type ResearchDigest,
  type ResearchSource,
  type ResearchWave,
  type SourceCredibility,
  type ResearchSynthesis,
  parseSynthesis,
  parseVerificationStatus,
  summarizeCredibilityMix,
} from '@/stores/researchStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { SourceFavicon } from './source-favicon';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// ResearchCard
//
// Inline card in the assistant message bubble for research mode.
//
//   Active:  Animated shimmer border, globe icon, phase text, live progress
//   Complete: Compact row — icon + title + source count + time + chevron
// ---------------------------------------------------------------------------

interface ResearchCardProps {
  research: {
    id?: string;
    phase?: string;
    query?: string;
    title?: string;
    totalSources?: number;
    totalQueries?: number;
    queriesCompleted?: number;
    queriesTotal?: number;
    elapsedSeconds?: number;
    // Enhanced metadata (Feature 5)
    strategy?: {
      depth_level?: string;
      estimated_time?: string;
    };
    sourceCredibility?: SourceCredibility[];
    // Persisted alongside the rest of the research metadata. Declared so the
    // completed card can show the domains an answer came from without the
    // store being live (P3-107).
    domainCounts?: Record<string, number>;
    sources?: ResearchSource[];
    reportMarkdown?: string;
    pdfUrl?: string;
    verification?: { confidence?: number; supported?: number; flagged?: number } | null;
    /**
     * P3-171: what happened to the trust audit. A null `verification` alone is
     * ambiguous -- it is what BOTH "the audit failed" and "no audit ran" look
     * like -- and the card rendered one badge for both.
     */
    verificationStatus?: import('@/stores/researchStore').VerificationStatus | null;
    sectionsTotal?: number;
    sectionsFailed?: number;
    synthesisStatus?: string;
    synthesis?: ResearchSynthesis | null;
    digests?: ResearchDigest[];
  };
}

/**
 * R4: resolve section counts for a completed research card (live store,
 * persisted section counters, or persisted per-section digest statuses).
 */
function resolveSectionCounts(
  isLiveResearch: boolean,
  storeSynthesis: ResearchSynthesis | null,
  research: ResearchCardProps['research'],
): { total: number; failed: number } | null {
  if (isLiveResearch && storeSynthesis && storeSynthesis.total > 0) {
    return { total: storeSynthesis.total, failed: storeSynthesis.failed };
  }
  if (
    typeof research.sectionsTotal === 'number' &&
    research.sectionsTotal > 0 &&
    typeof research.sectionsFailed === 'number' &&
    research.sectionsFailed >= 0
  ) {
    return { total: research.sectionsTotal, failed: research.sectionsFailed };
  }
  if (research.synthesis && research.synthesis.total > 0) {
    return { total: research.synthesis.total, failed: research.synthesis.failed };
  }
  if (Array.isArray(research.digests) && research.digests.length > 0) {
    let failed = 0;
    let hasStatus = false;
    for (const d of research.digests) {
      if (d?.status) hasStatus = true;
      if (d?.status === 'failed' || d?.status === 'no_sources') failed++;
    }
    if (hasStatus) {
      return { total: research.digests.length, failed };
    }
  }
  return null;
}

/**
 * True once elapsed has passed the TOP of an estimate like "3-6 minutes".
 *
 * P3-106: the card kept displaying "~3-6 minutes" through an 11-minute run. An
 * estimate that has already been beaten is not an estimate, it is a false
 * statement about the run in progress. Unparseable estimates return false, so
 * an unrecognised format is left alone rather than hidden.
 */
export function estimateExceeded(estimate: string, elapsedSeconds: number): boolean {
  const unitMatch = /(second|minute|hour)/i.exec(estimate);
  if (!unitMatch) return false;
  const unit = unitMatch[1].toLowerCase();
  const perUnit = unit === 'second' ? 1 : unit === 'minute' ? 60 : 3600;
  const numbers = estimate.match(/\d+(?:\.\d+)?/g);
  if (!numbers || numbers.length === 0) return false;
  const upper = Math.max(...numbers.map(Number));
  if (!Number.isFinite(upper) || upper <= 0) return false;
  return elapsedSeconds > upper * perUnit;
}

function formatTime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toString().padStart(2, '0')}s`;
}

/**
 * Hydrate researchStore from persisted message metadata so the research panel
 * can display historical research data after navigating back to a conversation.
 */
function hydrateStoreFromMetadata(meta: Record<string, unknown>) {
  const store = useResearchStore.getState();
  // Only hydrate if the store isn't already tracking this research
  if (store.activeResearchId === meta.id && store.phase === 'complete') return;

  useResearchStore.setState({
    activeResearchId: typeof meta.id === 'string' ? meta.id : null,
    query: typeof meta.query === 'string' ? meta.query : '',
    title: typeof meta.title === 'string' ? meta.title : '',
    phase: 'complete',
    totalSources: typeof meta.totalSources === 'number' ? meta.totalSources : 0,
    queriesTotal: typeof meta.totalQueries === 'number' ? meta.totalQueries : 0,
    queriesCompleted: typeof meta.totalQueries === 'number' ? meta.totalQueries : 0,
    elapsedSeconds: typeof meta.elapsedSeconds === 'number' ? meta.elapsedSeconds : 0,
    plan: (meta.plan && typeof meta.plan === 'object') ? meta.plan as { title: string; subTopics: ResearchSubTopic[]; totalQueries: number } : null,
    digests: Array.isArray(meta.digests) ? meta.digests as ResearchDigest[] : [],
    subTopics: Array.isArray(meta.subTopics) ? meta.subTopics as SubTopicProgress[] : [],
    sources: Array.isArray(meta.sources) ? meta.sources as ResearchSource[] : [],
    waves: Array.isArray(meta.waves) ? meta.waves as ResearchWave[] : [],
    domainCounts: (meta.domainCounts && typeof meta.domainCounts === 'object' && !Array.isArray(meta.domainCounts)) ? meta.domainCounts as Record<string, number> : {},
    reportMarkdown: typeof meta.reportMarkdown === 'string' ? meta.reportMarkdown : '',
    pdfUrl: typeof meta.pdfUrl === 'string' ? meta.pdfUrl : null,
    responseId: typeof meta.responseId === 'string' ? meta.responseId : null,
    // Enhanced research state hydration (Feature 5)
    strategy: (meta.strategy && typeof meta.strategy === 'object') ? meta.strategy as import('@/stores/researchStore').ResearchStrategy : null,
    sourceCredibility: Array.isArray(meta.sourceCredibility)
      ? new Map((meta.sourceCredibility as SourceCredibility[]).map((c) => [c.url, c]))
      : new Map(),
    followUpQuestions: Array.isArray(meta.followUpQuestions) ? meta.followUpQuestions as import('@/stores/researchStore').FollowUpQuestion[] : [],
    verification: (meta.verification && typeof meta.verification === 'object') ? meta.verification as import('@/stores/researchStore').Verification : null,
    verificationStatus: parseVerificationStatus(meta.verificationStatus),
    synthesis: parseSynthesis(meta.synthesisStatus, meta.sectionsTotal, meta.sectionsFailed),
  });
}

export const ResearchCard = React.memo(function ResearchCard({
  research,
}: ResearchCardProps) {
  const { t } = useTranslation('chat');
  const storePhase = useResearchStore((s) => s.phase);
  const storeVerification = useResearchStore((s) => s.verification);
  const storeVerificationStatus = useResearchStore((s) => s.verificationStatus);
  const storeSynthesis = useResearchStore((s) => s.synthesis);
  const storeActiveId = useResearchStore((s) => s.activeResearchId);
  const queriesCompleted = useResearchStore((s) => s.queriesCompleted);
  const queriesTotal = useResearchStore((s) => s.queriesTotal);
  const storeTotalSources = useResearchStore((s) => s.totalSources);
  const storeResultsFound = useResearchStore((s) => s.resultsFound);
  const storeQueriesEmpty = useResearchStore((s) => s.queriesEmpty);
  const storeCurrentWave = useResearchStore((s) => s.currentWave);
  const storeElapsed = useResearchStore((s) => s.elapsedSeconds);
  const startedAt = useResearchStore((s) => s.startedAt);
  const storeTitle = useResearchStore((s) => s.title);
  const storeQuery = useResearchStore((s) => s.query);
  const storeDomainCounts = useResearchStore((s) => s.domainCounts);
  const storeReportMarkdown = useResearchStore((s) => s.reportMarkdown);
  const storePdfUrl = useResearchStore((s) => s.pdfUrl);
  const storeSources = useResearchStore((s) => s.sources);
  const storeStrategy = useResearchStore((s) => s.strategy);
  const storeSourceCredibility = useResearchStore((s) => s.sourceCredibility);

  const openPanel = useContentPanelStore((s) => s.open);

  // Determine if this card represents the currently active research or
  // a historical one loaded from persisted message metadata.
  const isLiveResearch = storePhase !== 'idle' && storeActiveId === research.id;

  // When the store is idle or tracking a different research, fall back to
  // the persisted metadata from the message props.
  const phase = isLiveResearch ? storePhase : (research.phase ?? 'complete');
  const title = isLiveResearch ? storeTitle : research.title;
  const query = isLiveResearch ? storeQuery : research.query;
  const totalSources = isLiveResearch ? storeTotalSources : (research.totalSources ?? 0);
  const resultsFound = isLiveResearch ? storeResultsFound : 0;
  const queriesEmpty = isLiveResearch ? storeQueriesEmpty : 0;
  const currentWave = isLiveResearch ? storeCurrentWave : null;
  // Read the trust verdict from the persisted metadata when this card is not
  // the live run — the store is only hydrated once the panel is opened, and
  // reading it from the store alone would report "audit n/a" for every
  // historical card that does have a verdict.
  const verification = isLiveResearch ? storeVerification : (research.verification ?? null);
  const hasVerdict = Boolean(verification && typeof verification.confidence === 'number');
  // P3-171: distinguish "the audit FAILED" from "no audit was attempted".
  // Unknown (an older message, written before the server sent the field) is
  // presented as "not attempted" -- asserting a failure that may not have
  // happened is the worse of the two errors.
  const verificationStatus = isLiveResearch ? storeVerificationStatus : (research.verificationStatus ?? null);
  const auditFailed = !hasVerdict && verificationStatus === 'failed';
  const sectionCounts = resolveSectionCounts(isLiveResearch, storeSynthesis, research);
  const majoritySectionsFailed =
    sectionCounts !== null &&
    sectionCounts.total > 0 &&
    sectionCounts.failed * 2 > sectionCounts.total;
  // P3-107: this was hardcoded to `{}` for anything that was not the live run,
  // so a completed card never showed which domains the answer came from. Use the
  // persisted map, and derive it from the persisted source list when the map did
  // not survive.
  const domainCounts: Record<string, number> = isLiveResearch
    ? storeDomainCounts
    : (research.domainCounts && Object.keys(research.domainCounts).length > 0
        ? research.domainCounts
        : (research.sources ?? []).reduce<Record<string, number>>((acc, src) => {
            if (src?.domain) acc[src.domain] = (acc[src.domain] ?? 0) + 1;
            return acc;
          }, {}));

  // Enhanced research data (Feature 5)
  const depthLevel = isLiveResearch
    ? storeStrategy?.depth_level
    : research.strategy?.depth_level;
  const estimatedTime = isLiveResearch
    ? storeStrategy?.estimated_time
    : research.strategy?.estimated_time;

  // Credibility summary for completed research (BB3: unrated sites stay neutral,
  // never painted red alongside known low-credibility domains).
  const credibilitySummary = (() => {
    const creds = isLiveResearch
      ? Array.from(storeSourceCredibility.values())
      : (research.sourceCredibility ?? []);
    if (creds.length === 0) return null;
    return summarizeCredibilityMix(creds);
  })();
  const credibilitySummaryWords = (() => {
    if (!credibilitySummary) return '';
    const parts: string[] = [];
    if (credibilitySummary.established > 0) {
      parts.push(t('research.sourceMixEstablished', { count: credibilitySummary.established }));
    }
    if (credibilitySummary.unrated > 0) {
      parts.push(t('research.sourceMixUnrated', { count: credibilitySummary.unrated }));
    }
    if (credibilitySummary.low > 0) {
      parts.push(t('research.sourceMixLow', { count: credibilitySummary.low }));
    }
    return parts.join(', ');
  })();


  // Top 3 domains for favicon display
  const topDomains = Object.entries(domainCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([domain]) => domain);

  // Live timer
  const [elapsed, setElapsed] = useState(
    isLiveResearch ? storeElapsed : (research.elapsedSeconds ?? 0),
  );
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!isLiveResearch || phase === 'complete' || phase === 'idle' || phase === 'error') {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      return;
    }

    if (startedAt && !timerRef.current) {
      timerRef.current = setInterval(() => {
        setElapsed(Math.floor((Date.now() - startedAt) / 1000));
      }, 1000);
    }

    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [isLiveResearch, phase, startedAt]);

  useEffect(() => {
    if (isLiveResearch && phase === 'complete') setElapsed(storeElapsed);
  }, [storeElapsed, phase, isLiveResearch]);

  const isActive = phase !== 'idle' && phase !== 'complete' && phase !== 'error';
  const isComplete = phase === 'complete';
  const resolvedMarkdown = isLiveResearch ? storeReportMarkdown : (research.reportMarkdown ?? '');
  const resolvedPdfUrl = isLiveResearch ? storePdfUrl : (research.pdfUrl ?? null);
  const resolvedSources = isLiveResearch ? storeSources : (research.sources ?? []);

  const handleClick = () => {
    if (isComplete && !isLiveResearch) {
      // Historical: hydrate researchStore from persisted message metadata
      hydrateStoreFromMetadata(research);
    }
    if (isComplete && resolvedMarkdown) {
      openPanel('report', {
        title: title || query || 'Research Report',
        markdown: resolvedMarkdown,
        sources: resolvedSources,
        pdfUrl: resolvedPdfUrl ?? undefined,
      });
      return;
    }
    openPanel('research', { researchId: research.id ?? '' });
  };

  // FINISH.md P3-108. Split so the phase has a name that does NOT move with
  // the counters. `phaseBase` depends on `phase` alone; `phaseLabel` is what
  // is painted and still folds in the running result count.
  const phaseBase = (() => {
    switch (phase) {
      case 'starting': return 'Starting research';
      case 'plan': return 'Creating research plan';
      case 'search': return 'Searching sources';
      case 'digest': return 'Analyzing sources';
      case 'report': return 'Writing report...';
      case 'complete': return 'Research complete';
      case 'error': return 'Research failed';
      default: return 'Researching';
    }
  })();
  // P3-106: this read the per-wave RAW hit counter and called it "sources",
  // so the number ran backwards (40 -> 28) when the deduped total landed.
  // `resultsFound` is monotonic and "results" is what it actually counts.
  const phaseLabel = phase === 'search' && resultsFound > 0
    ? `${resultsFound} results and counting...`
    : phaseBase;

  // -------------------------------------------------------------------------
  // FINISH.md P3-108 -- the run says what it is doing.
  // -------------------------------------------------------------------------
  //
  // Every component on this surface had zero `aria-live` regions and zero
  // `role="status"`, so an eleven-minute research run was, to a screen
  // reader, one "Assistant is responding" followed by eleven minutes of
  // nothing. The pattern is already correct two files away in
  // `agentic-progress.tsx` and `streaming-phase-indicator.tsx`; it was simply
  // never applied here.
  //
  // THE PHASE, NOT THE COUNTERS. `phaseLabel` folds `resultsFound` in, and
  // that number ticks several times a second -- a polite live region reading
  // it would hand the user a queue of a hundred near-identical sentences,
  // which is worse than the silence it replaces. `phaseBase` changes once per
  // phase, so the region's text changes about six times in a run.
  //
  // Only while THIS card is the live one: `isLiveResearch` already gates
  // every other live value here, and a transcript of finished research cards
  // must not announce anything at all.
  //
  // It is the fragment's first child in BOTH branches below, so the node
  // survives the active -> complete transition; a live region inserted at the
  // moment its text arrives is the unreliable case, and "Research complete"
  // is the announcement that matters most.
  const announcement = isLiveResearch ? phaseBase : '';
  const live = (
    <span
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
      // P3-108. This span repeats what is on screen, for a reader that
      // cannot see it. `vitest.setup.ts` tells testing-library that a
      // node carrying this attribute is not a second occurrence of the
      // text, so a screen-reader mirror cannot quietly turn six
      // `getByText` assertions into ambiguity failures.
      data-rr-announcement=""
    >
      {announcement}
    </span>
  );

  // P3-106: `queriesCompleted`/`queriesTotal` are PER-WAVE counters. Presented
  // as overall progress they hit 100% and then "reset" to 50% when wave 2 began.
  // The percentage is unchanged; what changes is that it is now labelled as the
  // wave it actually describes, so reaching 100% of wave 1 is not a claim about
  // the run.
  const progressPercent = queriesTotal > 0
    ? Math.round((queriesCompleted / queriesTotal) * 100)
    : 0;
  const queryLabel = (() => {
    const base = currentWave && currentWave > 1
      ? `Wave ${currentWave} · ${queriesCompleted} of ${queriesTotal} queries`
      : `${queriesCompleted} of ${queriesTotal} queries`;
    // A query that returned nothing still ticks the counter. Say so rather than
    // let an empty search read as coverage.
    return queriesEmpty > 0 ? `${base} · ${queriesEmpty} found nothing` : base;
  })();

  // --- Compact completed state ---
  if (isComplete) {
    return (
      <>
      {live}
      <button
        type="button"
        onClick={handleClick}
        aria-label={`View research: ${title || query || 'Research'} — ${research.totalSources ?? totalSources} sources`}
        className="group mb-3 flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left transition-all duration-200"
        style={{
          backgroundColor: 'rgba(77, 172, 176, 0.06)',
          border: '1px solid rgba(77, 172, 176, 0.15)',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'rgba(77, 172, 176, 0.1)';
          e.currentTarget.style.borderColor = 'rgba(77, 172, 176, 0.3)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = 'rgba(77, 172, 176, 0.06)';
          e.currentTarget.style.borderColor = 'rgba(77, 172, 176, 0.15)';
        }}
      >
        {/* Domain favicons or globe fallback */}
        {topDomains.length > 0 ? (
          <div className="flex -space-x-1 shrink-0">
            {topDomains.map((domain) => (
              <SourceFavicon
                key={domain}
                domain={domain}
                size={16}
                className="rounded-full border"
                style={{ borderColor: 'var(--c-bg-secondary)' }}
              />
            ))}
          </div>
        ) : (
          <GlobeIcon className="h-4 w-4 shrink-0" style={{ color: 'var(--c-accent)' }} />
        )}

        {/* Title / query */}
        <span className="flex-1 truncate text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
          {title || query || research.query || 'Research'}
        </span>

        {/* Depth badge (Feature 5) */}
        {depthLevel && <DepthBadgeMini depth={depthLevel} />}

        {/* Source count and credibility dots */}
        <span className="shrink-0 flex items-center gap-1.5 text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
          <span>{research.totalSources ?? totalSources} sources</span>
          {credibilitySummary && (
            <span
              data-testid="research-card-source-mix"
              className="flex items-center gap-0.5"
              title={t('research.sourceMixTooltip', { summary: credibilitySummaryWords })}
            >
              {credibilitySummary.high > 0 && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: '#22C55E' }} />}
              {credibilitySummary.medium > 0 && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: '#F59E0B' }} />}
              {credibilitySummary.unrated > 0 && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: '#94A3B8' }} />}
              {credibilitySummary.low > 0 && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: '#EF4444' }} />}
            </span>
          )}
          <span>·</span>
          <span>{formatTime(research.elapsedSeconds ?? elapsed)}</span>
          {/* R4: when most sections failed to summarise, never show a
              confidence tick beside the title — show the missing-section count
              in its place so an incomplete report does not look verified. */}
          {isComplete && majoritySectionsFailed && sectionCounts !== null && (
            <span
              data-testid="research-missing-sections-badge"
              className="rounded px-1.5 py-0.5 font-semibold"
              title={t('research.sectionsMissingTitle', {
                failed: sectionCounts.failed,
                total: sectionCounts.total,
              })}
              style={
                sectionCounts.failed >= sectionCounts.total
                  ? { color: '#D9534F', backgroundColor: 'rgba(217,83,79,0.12)' }
                  : { color: '#E0A23C', backgroundColor: 'rgba(224,162,60,0.14)' }
              }
            >
              {t('research.sectionsMissingBadge', {
                failed: sectionCounts.failed,
                total: sectionCounts.total,
              })}
            </span>
          )}
          {/* P3-106: when the verification pass failed the badge simply did not
              render, so "no verdict" looked identical to "not applicable". The
              absence is now stated. */}
          {isComplete && !majoritySectionsFailed && !hasVerdict && (
            <span
              className="rounded px-1 py-0.5 font-semibold"
              title={auditFailed ? t('research.auditFailedTitle') : t('research.auditMissingTitle')}
              style={auditFailed
                ? { color: '#D9534F', backgroundColor: 'rgba(217,83,79,0.12)' }
                : { color: 'var(--c-text-tertiary)', backgroundColor: 'var(--c-bg-hover)' }}
            >
              {auditFailed ? t('research.auditFailed') : t('research.auditMissing')}
            </span>
          )}
          {!majoritySectionsFailed && hasVerdict && verification && typeof verification.confidence === 'number' && (() => {
            const pct = Math.round(verification.confidence * 100);
            const isHigh = pct >= 75;
            const isModerate = pct >= 50;
            const confidenceText = t('research.confidenceLabel', { pct });
            return (
              <span
                data-testid="research-confidence-pill"
                className="rounded px-1.5 py-0.5 font-semibold"
                title={t('research.confidenceTooltip', {
                  pct,
                  supported: verification.supported ?? 0,
                  flagged: verification.flagged ?? 0,
                })}
                style={{
                  color: isHigh ? 'var(--c-accent)' : isModerate ? '#E0A23C' : '#D9534F',
                  backgroundColor: isHigh
                    ? 'rgba(77,172,176,0.12)'
                    : isModerate
                      ? 'rgba(224,162,60,0.14)'
                      : 'rgba(217,83,79,0.12)',
                }}
              >
                {isHigh ? `✓ ${confidenceText}` : confidenceText}
              </span>
            );
          })()}
        </span>

        {/* Chevron */}
        <svg
          className="h-3 w-3 shrink-0 transition-transform group-hover:translate-x-0.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-text-secondary)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </button>
      </>
    );
  }

  // --- Active research state ---
  return (
    <>
    {live}
    <button
      type="button"
      onClick={handleClick}
      aria-label={`Research in progress: ${title || query || 'Research'}`}
      className="group relative mb-3 w-full overflow-hidden rounded-xl text-left transition-all duration-200"
      style={{
        backgroundColor: 'var(--c-bg-secondary)',
        border: '1px solid rgba(77, 172, 176, 0.2)',
      }}
    >
      {/* Animated shimmer overlay (active only) */}
      {isActive && (
        <>
          <style>{shimmerCSS}</style>
          <div
            className="research-shimmer pointer-events-none absolute inset-0 rounded-xl"
            aria-hidden="true"
          />
        </>
      )}

      <div className="relative z-10 px-4 py-3">
        {/* Header: favicons/globe + title + depth badge */}
        <div className="flex items-start gap-2.5">
          {topDomains.length > 0 ? (
            <div className="mt-0.5 flex -space-x-1 shrink-0">
              {topDomains.map((domain) => (
                <SourceFavicon
                  key={domain}
                  domain={domain}
                  size={16}
                  className="rounded-full border"
                  style={{ borderColor: 'var(--c-bg-secondary)' }}
                />
              ))}
            </div>
          ) : (
            <GlobeIcon
              className={`mt-0.5 h-4 w-4 shrink-0 ${isActive ? 'animate-pulse' : ''}`}
              style={{ color: 'var(--c-accent)' }}
            />
          )}
          <p className="flex-1 truncate text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {title || query || research.query || 'Researching...'}
          </p>
          {depthLevel && <DepthBadgeMini depth={depthLevel} />}
        </div>

        {/* Status row */}
        <div className="mt-2.5 flex items-center gap-2">
          {/* Spinner */}
          {isActive && (
            <svg
              className="h-3.5 w-3.5 shrink-0 animate-spin"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="10" stroke="rgba(77, 172, 176, 0.2)" strokeWidth="2.5" />
              <path
                d="M12 2a10 10 0 0 1 10 10"
                stroke="var(--c-accent)"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
            </svg>
          )}
          <span className="flex-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {phaseLabel}
          </span>
          {(phase === 'search' ? resultsFound : totalSources) > 0 && (
            <span
              className="rounded-full px-2 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: 'rgba(77, 172, 176, 0.12)',
                color: 'var(--c-accent)',
              }}
            >
              {phase === 'search'
                ? `${resultsFound} results`
                : `${totalSources} sources`}
            </span>
          )}
          {/* P3-106: the run said "~3-6 minutes" and took 11m02s, still showing
              the estimate. Once elapsed passes the top of the estimate the
              estimate is false, so it is withdrawn rather than left on screen. */}
          {estimatedTime && !estimateExceeded(estimatedTime, elapsed) && (
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }} title={t('research.estimatedTotalTime')}>
              ~{estimatedTime}
            </span>
          )}
          {estimatedTime && estimateExceeded(estimatedTime, elapsed) && (
            <span
              className="text-[10px]"
              style={{ color: 'var(--c-text-tertiary)' }}
              title={t('research.originalEstimate', { estimate: estimatedTime })}
            >
              {t('research.overEstimate')}
            </span>
          )}
          <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
            {formatTime(elapsed)}
          </span>
        </div>


        {/* Progress bar */}
        {(phase === 'search' || phase === 'digest') && queriesTotal > 0 && (
          <div className="mt-2.5">
            <div
              className="h-1 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'rgba(77, 172, 176, 0.1)' }}
            >
              <div
                className="h-full rounded-full transition-all duration-500 ease-out"
                style={{
                  width: `${progressPercent}%`,
                  backgroundColor: 'var(--c-accent)',
                  boxShadow: '0 0 8px rgba(77, 172, 176, 0.4)',
                }}
              />
            </div>
            <div className="mt-1 flex items-center justify-between">
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {queryLabel}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {progressPercent}%
              </span>
            </div>
          </div>
        )}
      </div>
    </button>
    </>
  );
});

// ---------------------------------------------------------------------------
// Globe Icon
// ---------------------------------------------------------------------------

function GlobeIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Depth Badge Mini (Feature 5) — compact badge for inline card display
// ---------------------------------------------------------------------------

const DEPTH_BADGE_COLORS: Record<string, { bg: string; text: string }> = {
  quick: { bg: 'rgba(59, 130, 246, 0.12)', text: 'rgb(59, 130, 246)' },
  standard: { bg: 'rgba(34, 197, 94, 0.12)', text: 'rgb(34, 197, 94)' },
  deep: { bg: 'rgba(249, 115, 22, 0.12)', text: 'rgb(249, 115, 22)' },
  comprehensive: { bg: 'rgba(168, 85, 247, 0.12)', text: 'rgb(168, 85, 247)' },
};

const DEPTH_TOOLTIPS: Record<string, string> = {
  quick: 'Fast overview with key findings',
  standard: 'Balanced depth and breadth',
  deep: 'Thorough multi-wave investigation',
  comprehensive: 'Exhaustive research with full analysis',
};

function DepthBadgeMini({ depth }: { depth: string }) {
  const colors = DEPTH_BADGE_COLORS[depth] ?? DEPTH_BADGE_COLORS.standard;
  return (
    <span
      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
      style={{ backgroundColor: colors.bg, color: colors.text }}
      title={DEPTH_TOOLTIPS[depth] ?? depth}
    >
      {depth}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Shimmer animation for active research
// ---------------------------------------------------------------------------

const shimmerCSS = `
@keyframes research-shimmer {
  0% {
    background-position: -200% 0;
  }
  100% {
    background-position: 200% 0;
  }
}
.research-shimmer {
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(77, 172, 176, 0.06) 25%,
    rgba(77, 172, 176, 0.12) 50%,
    rgba(77, 172, 176, 0.06) 75%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: research-shimmer 3s ease-in-out infinite;
}
`;
