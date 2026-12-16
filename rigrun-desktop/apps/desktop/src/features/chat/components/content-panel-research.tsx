// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  useResearchStore,
  resolveSourceDisplayTier,
  summarizeCredibilityMix,
} from '@/stores/researchStore';
import { useTranslation } from '@/lib/use-translation';
import { SourceFavicon } from './source-favicon';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import type {
  SubTopicProgress,
  ResearchDigest,
  ResearchWave,
  ResearchStrategy,
  SourceCredibility,
  FollowUpQuestion,
} from '@/stores/researchStore';

// ---------------------------------------------------------------------------
// ContentPanelResearch
//
// Right-side detail panel for research mode. Reads from researchStore.
//
//   1. Header — title + overall status pill
//   2. Progress steps — plan → search → analyze → write (with icons)
//   3. Research plan — collapsible sub-topics with queries
//   4. Sub-agent cards — per-agent progress with summaries
//   5. Summary footer — total sources, time
// ---------------------------------------------------------------------------

function formatTime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toString().padStart(2, '0')}s`;
}

export const ContentPanelResearch = React.memo(function ContentPanelResearch() {
  const { t } = useTranslation('chat');
  const phase = useResearchStore((s) => s.phase);
  const statusText = useResearchStore((s) => s.statusText);
  const title = useResearchStore((s) => s.title);
  const query = useResearchStore((s) => s.query);
  const plan = useResearchStore((s) => s.plan);
  const subTopics = useResearchStore((s) => s.subTopics);
  const queriesCompleted = useResearchStore((s) => s.queriesCompleted);
  const queriesTotal = useResearchStore((s) => s.queriesTotal);
  const queriesEmpty = useResearchStore((s) => s.queriesEmpty);
  const resultsFound = useResearchStore((s) => s.resultsFound);
  const totalSources = useResearchStore((s) => s.totalSources);
  const storeElapsed = useResearchStore((s) => s.elapsedSeconds);
  const startedAt = useResearchStore((s) => s.startedAt);
  const digests = useResearchStore((s) => s.digests);
  const waves = useResearchStore((s) => s.waves);
  const stopReason = useResearchStore((s) => s.stopReason);
  const sources = useResearchStore((s) => s.sources);
  const domainCounts = useResearchStore((s) => s.domainCounts);
  const reportMarkdown = useResearchStore((s) => s.reportMarkdown);
  const pdfUrl = useResearchStore((s) => s.pdfUrl);
  const strategy = useResearchStore((s) => s.strategy);
  const sourceCredibility = useResearchStore((s) => s.sourceCredibility);
  const followUpQuestions = useResearchStore((s) => s.followUpQuestions);
  const openPanel = useContentPanelStore((s) => s.open);

  // Live timer
  const [elapsed, setElapsed] = useState(storeElapsed);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    // Always clear the previous interval on ANY phase transition to prevent
    // stale timers from ticking after the phase has moved on.
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (phase === 'complete' || phase === 'idle' || phase === 'error') {
      if (phase === 'complete') setElapsed(storeElapsed);
      return;
    }

    if (startedAt) {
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
  }, [phase, startedAt, storeElapsed]);

  const [planExpanded, setPlanExpanded] = useState(true);
  const isComplete = phase === 'complete';
  const searchCountLabel =
    phase === 'search'
      ? t('research.resultsSoFar', { n: resultsFound })
      : totalSources > 0
        ? t('research.sourcesCountLower', { n: totalSources })
        : resultsFound > 0
          ? t('research.resultsCount', { n: resultsFound })
          : t('research.sourcesCountLower', { n: 0 });
  const hasVisibleCount = (phase === 'search' ? resultsFound : totalSources || resultsFound) > 0;

  return (
    <div className="flex flex-col gap-4 p-4">
      {/* ── Header ── */}
      <div>
        <h4 className="text-sm font-semibold leading-snug" style={{ color: 'var(--c-text-primary)' }}>
          {title || query || 'Research'}
        </h4>
        {query && title && query !== title && (
          <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {query}
          </p>
        )}
      </div>

      {/* ── Preview Report button (placed at top so finished runs open in one click without scrolling) ── */}
      {isComplete && reportMarkdown && (
        <button
          type="button"
          onClick={() => {
            openPanel('report', {
              title: title || query || 'Research Report',
              markdown: reportMarkdown,
              sources,
              pdfUrl: pdfUrl ?? undefined,
            });
          }}
          className="flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-medium transition-all duration-200"
          style={{
            backgroundColor: 'var(--c-accent)',
            color: 'var(--c-bg-primary)',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--c-accent-hover)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--c-accent)';
          }}
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" />
            <line x1="16" y1="17" x2="8" y2="17" />
            <polyline points="10 9 9 9 8 9" />
          </svg>
          Preview Report
        </button>
      )}

      {/* ── Strategy Section (Feature 5) ── */}
      {strategy && <StrategySection strategy={strategy} />}

      {/* ── Pipeline steps ── */}
      <div
        className="rounded-xl px-3.5 py-3"
        style={{ backgroundColor: 'var(--c-bg-secondary)', border: '1px solid var(--c-border)' }}
      >
        <div className="flex flex-col gap-2.5">
          <PipelineStep
            label="Research plan"
            status={getStepStatus(phase, 'plan')}
            detail={plan ? `${plan.subTopics.length} topics, ${plan.totalQueries} queries` : undefined}
          />
          <PipelineStep
            label="Searching sources"
            status={getStepStatus(phase, 'search')}
            detail={
              phase === 'search' || isStepDone(phase, 'search')
                ? `${
                    queriesEmpty > 0
                      ? `${Math.max(0, queriesCompleted - queriesEmpty)} of ${queriesTotal} queries returned results`
                      : `${queriesCompleted}/${queriesTotal} queries`
                  } · ${searchCountLabel}`
                : undefined
            }
          />
          <PipelineStep
            label="Analyzing results"
            status={getStepStatus(phase, 'digest')}
          />
          <PipelineStep
            label="Writing report"
            status={getStepStatus(phase, 'report')}
          />
        </div>

        {/* Timer + source count */}
        <div className="mt-3 flex items-center justify-between border-t pt-2.5" style={{ borderColor: 'var(--c-border)' }}>
          <div className="flex items-center gap-1.5">
            {!isComplete && phase !== 'idle' && (
              <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="10" stroke="color-mix(in srgb, var(--c-accent) 15%, transparent)" strokeWidth="2" />
                <path d="M12 2a10 10 0 0 1 10 10" stroke="var(--c-accent)" strokeWidth="2" strokeLinecap="round" />
              </svg>
            )}
            {isComplete && <CheckIcon className="h-3 w-3" style={{ color: 'var(--c-accent)' }} />}
            {/* FINISH.md P0-2667. "In progress" for 182.9 s while the pipeline
                had already written "Writing research report..." and the
                handler threw it away. The producer's own sentence is shown
                when there is one; the generic label is the fallback, not the
                default. */}
            <span className="text-[11px] font-medium" style={{ color: isComplete ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}>
              {isComplete ? 'Complete' : statusText || 'In progress'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {hasVisibleCount && (
              <span className="text-[11px]" style={{ color: 'var(--c-accent)' }}>
                {searchCountLabel}
              </span>
            )}
            <span className="text-[11px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
              {formatTime(elapsed)}
            </span>
          </div>
        </div>
      </div>

      {/* ── Source domain breakdown with credibility ── */}
      {/* Rendered once anything about the sources is known — including the case
          where only a COUNT survived a reload, so the card can say the list is
          unavailable instead of showing a number over an empty box (P3-107). */}
      {(sources.length > 0 || Object.keys(domainCounts).length > 0 || (isComplete && totalSources > 0)) && (
        <DomainBreakdown
          domainCounts={domainCounts}
          sources={sources}
          knownSourceCount={totalSources}
        />
      )}

      {/* ── Source Credibility Section (Feature 5) ── */}
      {sourceCredibility.size > 0 && (
        <CredibilitySection sources={sources} credibilityMap={sourceCredibility} />
      )}

      {/* ── Wave progress (multi-wave research) ── */}
      {waves.length > 0 && (
        <div
          className="rounded-xl px-3.5 py-2.5"
          style={{ backgroundColor: 'var(--c-bg-secondary)', border: '1px solid var(--c-border)' }}
        >
          <p className="mb-2 text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Research Waves
          </p>
          <div className="space-y-1.5">
            {waves.map((w) => (
              <WaveIndicator key={`wave-${w.waveNumber}`} wave={w} />
            ))}
            {stopReason && (
              <p className="pt-0.5 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {waves.length === 1 ? `1 wave: ${stopReason}` : stopReason}
              </p>
            )}
          </div>
        </div>
      )}


      {/* ── Research Plan (collapsible) ── */}
      {plan && (
        <div>
          <button
            type="button"
            onClick={() => setPlanExpanded(!planExpanded)}
            aria-expanded={planExpanded}
            aria-label={planExpanded ? 'Collapse research plan' : 'Expand research plan'}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-white/[0.03]"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            <svg
              className="h-3 w-3 shrink-0 transition-transform duration-200"
              style={{ transform: planExpanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 5l7 7-7 7" />
            </svg>
            <span className="text-xs font-medium">
              Research Plan
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
              {plan.subTopics.length} topics · {plan.totalQueries} queries
            </span>
          </button>

          {planExpanded && (
            <div className="ml-5 mt-1.5 space-y-3">
              {plan.subTopics.map((st) => (
                <div key={st.agentIndex}>
                  <p className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                    {st.name}
                  </p>
                  <ul className="ml-3 mt-1 space-y-0.5">
                    {st.queries.map((q, qi) => (
                      <li
                        key={`${st.agentIndex}-q${qi}`}
                        className="flex items-start gap-1.5 text-[11px] leading-relaxed"
                        style={{ color: 'var(--c-text-secondary)' }}
                      >
                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-current" />
                        <span>{q}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── Sub-agent cards ── */}
      {subTopics.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Research Topics
          </p>
          {subTopics.map((st, idx) => (
            <SubAgentCard
              key={`agent-${st.agentIndex}-${idx}`}
              subTopic={st}
              digest={digests.find((d) => d.agentIndex === st.agentIndex)}
            />
          ))}
        </div>
      )}

      {/* ── Summary footer ── */}
      {isComplete && (
        <div
          className="rounded-xl px-3.5 py-2.5"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-accent) 6%, transparent)',
            border: '1px solid color-mix(in srgb, var(--c-accent) 15%, transparent)',
          }}
        >
          <div className="flex items-center gap-2">
            <CheckIcon className="h-3.5 w-3.5" style={{ color: 'var(--c-accent)' }} />
            <span className="text-xs font-medium" style={{ color: 'var(--c-accent)' }}>
              {totalSources} sources from {queriesTotal} queries in {formatTime(elapsed)}
            </span>
          </div>
        </div>
      )}

      {/* ── Follow-Up Questions (Feature 5) ── */}
      {isComplete && followUpQuestions.length > 0 && (
        <FollowUpSection questions={followUpQuestions} />
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Pipeline step indicator
// ---------------------------------------------------------------------------

type StepStatus = 'pending' | 'active' | 'done';

function getStepStatus(
  currentPhase: string,
  stepPhase: string,
): StepStatus {
  const order = ['starting', 'plan', 'search', 'digest', 'report', 'complete'];
  const currentIdx = order.indexOf(currentPhase);
  const stepIdx = order.indexOf(stepPhase);

  if (currentIdx < 0) return 'pending';
  if (currentPhase === stepPhase) return 'active';
  if (currentIdx > stepIdx) return 'done';
  return 'pending';
}

function isStepDone(currentPhase: string, stepPhase: string): boolean {
  return getStepStatus(currentPhase, stepPhase) === 'done';
}

function PipelineStep({
  label,
  status,
  detail,
}: {
  label: string;
  status: StepStatus;
  detail?: string;
}) {
  return (
    <div className="flex items-center gap-2.5">
      {/* Status icon */}
      {status === 'done' && <CheckIcon className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--c-accent)' }} />}
      {status === 'active' && (
        <svg className="h-3.5 w-3.5 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="10" stroke="color-mix(in srgb, var(--c-accent) 15%, transparent)" strokeWidth="2.5" />
          <path d="M12 2a10 10 0 0 1 10 10" stroke="var(--c-accent)" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
      )}
      {status === 'pending' && (
        <div className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
          <div className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: 'var(--c-bg-hover)' }} />
        </div>
      )}

      {/* Label + detail */}
      <div className="flex flex-1 items-baseline gap-2">
        <span
          className="text-xs font-medium"
          style={{
            color: status === 'done' ? 'var(--c-accent)' : status === 'active' ? 'var(--c-text-primary)' : 'var(--c-text-tertiary)',
          }}
        >
          {label}
        </span>
        {detail && (
          <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {detail}
          </span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SubAgentCard
// ---------------------------------------------------------------------------

interface SubAgentCardProps {
  subTopic: SubTopicProgress;
  digest?: ResearchDigest;
}

const SubAgentCard = React.memo(function SubAgentCard({
  subTopic,
  digest,
}: SubAgentCardProps) {
  const isDone = subTopic.status === 'complete';
  const isWorking = subTopic.status === 'searching' || subTopic.status === 'digesting';

  return (
    <div
      className="rounded-xl px-3.5 py-2.5"
      style={{
        backgroundColor: 'var(--c-bg-secondary)',
        borderLeft: `3px solid ${isDone ? 'var(--c-accent)' : isWorking ? 'color-mix(in srgb, var(--c-accent) 50%, transparent)' : 'var(--c-bg-hover)'}`,
      }}
    >
      <div className="flex items-center gap-2">
        {isDone && <CheckIcon className="h-3 w-3 shrink-0" style={{ color: 'var(--c-accent)' }} />}
        {isWorking && (
          <svg className="h-3 w-3 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="10" stroke="color-mix(in srgb, var(--c-accent) 15%, transparent)" strokeWidth="2.5" />
            <path d="M12 2a10 10 0 0 1 10 10" stroke="var(--c-accent)" strokeWidth="2.5" strokeLinecap="round" />
          </svg>
        )}
        <p className="flex-1 text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {subTopic.name}
        </p>
        {subTopic.sourceCount > 0 && (
          <span
            className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)',
              color: 'var(--c-accent)',
            }}
          >
            {subTopic.sourceCount} sources
          </span>
        )}
      </div>

      {digest && digest.summary && (
        <p
          className="mt-2 text-[11px] leading-relaxed"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {digest.summary.length > 200 ? digest.summary.slice(0, 200) + '...' : digest.summary}
        </p>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Wave indicator
// ---------------------------------------------------------------------------

function WaveIndicator({ wave }: { wave: ResearchWave }) {
  const openCount = wave.openQuestions?.length ?? 0;
  const label =
    openCount > 0
      ? `${openCount} ${openCount === 1 ? 'question' : 'questions'} still open (${wave.openQuestions!.join('; ')})`
      : wave.reason === 'initial'
        ? 'Broad search'
        : wave.reason === 'gaps_detected'
          ? 'Gap filling'
          : 'Refinement';

  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-medium" style={{ color: 'var(--c-text-primary)' }}>
          Wave {wave.waveNumber}:
        </span>
        <span className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
          {label}
        </span>
      </div>
      <span className="text-[11px] tabular-nums" style={{ color: 'var(--c-accent)' }}>
        {wave.running
          ? 'searching'
          : wave.sourcesAdded > 0
            ? `+${wave.sourcesAdded} sources`
            : `${wave.totalSources} sources`}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Domain Breakdown
// ---------------------------------------------------------------------------

const TOP_DOMAINS = 5;

// FINISH.md P3-107. This card used to take a pre-computed `domainCounts` map and
// nothing else, while its header counted `sources.length`. After a reload the map
// hydrates as `{}` but the source list does not, so the card rendered as
// "28 Sources" over an empty box — the one place that shows where an answer came
// from, blank, with a count on it. It now derives the breakdown from the sources
// themselves whenever the pre-computed map is missing, links every row to the
// source it represents, and — when neither is available — SAYS the list could not
// be loaded instead of rendering an empty container under a number.
function DomainBreakdown({
  domainCounts,
  sources,
  knownSourceCount,
}: {
  domainCounts: Record<string, number>;
  sources: Array<{ id: number; title: string; url: string; domain: string }>;
  /** Source count the run reported, used only to explain an unloadable list. */
  knownSourceCount: number;
}) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);

  // Prefer the persisted map; fall back to deriving it from the source list,
  // which carries the same information and survives paths the map does not.
  const counts = Object.keys(domainCounts).length > 0
    ? domainCounts
    : sources.reduce<Record<string, number>>((acc, src) => {
        if (!src.domain) return acc;
        acc[src.domain] = (acc[src.domain] ?? 0) + 1;
        return acc;
      }, {});

  // First URL seen per domain, so a row can link somewhere real.
  const urlByDomain = new Map<string, string>();
  for (const src of sources) {
    if (src.domain && src.url && !urlByDomain.has(src.domain)) {
      urlByDomain.set(src.domain, src.url);
    }
  }

  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const totalSources = sorted.reduce((sum, [, c]) => sum + c, 0);
  const shown = expanded ? sorted : sorted.slice(0, TOP_DOMAINS);
  const rest = sorted.slice(TOP_DOMAINS);
  const restCount = rest.reduce((sum, [, c]) => sum + c, 0);
  const maxCount = sorted[0]?.[1] ?? 1;

  // Nothing to show. Never render a count over an empty box: state plainly that
  // the source list is not available rather than implying it is empty.
  if (sorted.length === 0) {
    return (
      <div
        className="rounded-xl px-3.5 py-2.5"
        style={{ backgroundColor: 'var(--c-bg-secondary)', border: '1px solid var(--c-border)' }}
      >
        <p className="mb-1 text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
          {t('research.sources')}
        </p>
        <p className="text-[11px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {knownSourceCount > 0
            ? t('research.sourceListUnloadable', { count: knownSourceCount })
            : t('research.noSourceList')}
        </p>
      </div>
    );
  }

  return (
    <div
      className="rounded-xl px-3.5 py-2.5"
      style={{ backgroundColor: 'var(--c-bg-secondary)', border: '1px solid var(--c-border)' }}
    >
      <p className="mb-2 text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
        {t('research.sourcesWithCount', { n: totalSources })}
      </p>
      <div className="space-y-1.5">
        {shown.map(([domain, count]) => {
          const href = urlByDomain.get(domain);
          const inner = (
            <>
              <SourceFavicon domain={domain} size={16} className="rounded-sm" />
              <span className="w-28 truncate text-[11px]" style={{ color: href ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}>
                {domain}
              </span>
              <div className="flex-1">
                <div
                  className="h-1.5 rounded-full"
                  style={{
                    width: `${Math.round((count / maxCount) * 100)}%`,
                    backgroundColor: 'var(--c-accent)',
                    minWidth: '4px',
                  }}
                />
              </div>
              <span className="w-6 text-right text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
                {count}
              </span>
            </>
          );
          return href ? (
            <a
              key={domain}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              title={t('research.openSource', { name: domain })}
              className="flex items-center gap-2 rounded hover:opacity-80"
            >
              {inner}
            </a>
          ) : (
            <div key={domain} className="flex items-center gap-2" title={domain}>
              {inner}
            </div>
          );
        })}
        {!expanded && restCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="flex w-full items-center gap-2 pt-0.5 text-left hover:opacity-80"
          >
            <div className="flex h-4 w-4 shrink-0 items-center justify-center">
              <div className="h-1 w-1 rounded-full" style={{ backgroundColor: 'var(--c-bg-hover)' }} />
            </div>
            <span className="text-[11px]" style={{ color: 'var(--c-accent)' }}>
              {rest.length === 1
                ? t('research.showMoreDomain', { n: rest.length })
                : t('research.showMoreDomains', { n: rest.length })}
            </span>
            <div className="flex-1" />
            <span className="w-6 text-right text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
              {restCount}
            </span>
          </button>
        )}
        {expanded && rest.length > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className="pt-0.5 text-[11px] hover:opacity-80"
            style={{ color: 'var(--c-accent)' }}
          >
            {t('research.showFewer')}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Check Icon
// ---------------------------------------------------------------------------

function CheckIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Depth Level Badge (Feature 5)
// ---------------------------------------------------------------------------

const DEPTH_COLORS: Record<string, { bg: string; text: string; border: string }> = {
  quick: { bg: 'rgba(59, 130, 246, 0.1)', text: 'rgb(59, 130, 246)', border: 'rgba(59, 130, 246, 0.2)' },
  standard: { bg: 'rgba(34, 197, 94, 0.1)', text: 'rgb(34, 197, 94)', border: 'rgba(34, 197, 94, 0.2)' },
  deep: { bg: 'rgba(249, 115, 22, 0.1)', text: 'rgb(249, 115, 22)', border: 'rgba(249, 115, 22, 0.2)' },
  comprehensive: { bg: 'rgba(168, 85, 247, 0.1)', text: 'rgb(168, 85, 247)', border: 'rgba(168, 85, 247, 0.2)' },
};

function DepthBadge({ depth }: { depth: string }) {
  const colors = DEPTH_COLORS[depth] ?? DEPTH_COLORS.standard;
  return (
    <span
      className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
      style={{
        backgroundColor: colors.bg,
        color: colors.text,
        border: `1px solid ${colors.border}`,
      }}
    >
      {depth}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Strategy Section (Feature 5)
// ---------------------------------------------------------------------------

function StrategySection({ strategy }: { strategy: ResearchStrategy }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      className="rounded-xl px-3.5 py-3"
      style={{ backgroundColor: 'var(--c-bg-secondary)', border: '1px solid var(--c-border)' }}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="var(--c-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" />
          </svg>
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
            Research Strategy
          </span>
          <DepthBadge depth={strategy.depth_level} />
        </div>
        <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
          ~{strategy.estimated_time}
        </span>
      </div>

      {/* Questions summary */}
      {(strategy.questions?.length ?? 0) > 0 && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            className="flex items-center gap-1.5 text-[11px] font-medium transition-colors hover:opacity-80"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            <svg
              className="h-2.5 w-2.5 shrink-0 transition-transform duration-200"
              style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 5l7 7-7 7" />
            </svg>
            {strategy.questions?.length ?? 0} research questions
            {(strategy.hypotheses?.length ?? 0) > 0 && ` · ${strategy.hypotheses.length} hypotheses`}
            {(strategy.search_strategy?.length ?? 0) > 0 && ` · ${strategy.search_strategy.length} search phases`}
          </button>
        </div>
      )}

      {expanded && (
        <div className="mt-2.5 space-y-3">
          {/* Research questions with priority */}
          {(strategy.questions?.length ?? 0) > 0 && (
            <div>
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                Questions
              </p>
              <ul className="space-y-1">
                {strategy.questions
                  .sort((a, b) => a.priority - b.priority)
                  .map((q, i) => (
                    <li
                      key={`sq-${i}`}
                      className="flex items-start gap-2 text-[11px] leading-relaxed"
                      style={{ color: 'var(--c-text-secondary)' }}
                    >
                      <span className="mt-0.5 shrink-0 text-[10px] font-bold tabular-nums" style={{ color: 'var(--c-accent)' }}>
                        P{q.priority}
                      </span>
                      <span className="flex-1">{q.question}</span>
                      <span
                        className="mt-0.5 shrink-0 rounded px-1 py-0.5 text-[10px]"
                        style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-tertiary)' }}
                      >
                        {q.category}
                      </span>
                    </li>
                  ))}
              </ul>
            </div>
          )}

          {/* Hypotheses */}
          {(strategy.hypotheses?.length ?? 0) > 0 && (
            <div>
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                Hypotheses
              </p>
              <ul className="space-y-0.5">
                {strategy.hypotheses.map((h, i) => (
                  <li
                    key={`hyp-${i}`}
                    className="flex items-start gap-1.5 text-[11px] leading-relaxed"
                    style={{ color: 'var(--c-text-secondary)' }}
                  >
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
                    <span>{h}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Search phases */}
          {(strategy.search_strategy?.length ?? 0) > 0 && (
            <div>
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                Search Phases
              </p>
              <div className="space-y-1.5">
                {strategy.search_strategy.map((sp) => (
                  <div
                    key={`sp-${sp.phase}`}
                    className="rounded-lg px-2.5 py-1.5"
                    style={{ backgroundColor: 'var(--c-bg-primary)' }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--c-text-primary)' }}>
                        Phase {sp.phase}: {sp.purpose}
                      </span>
                      <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
                        {sp.queries.length} queries · max {sp.max_results}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Credibility Section (Feature 5 / BB3)
// ---------------------------------------------------------------------------

const CREDIBILITY_COLORS: Record<string, string> = {
  high: 'rgb(34, 197, 94)',
  medium: 'rgb(234, 179, 8)',
  low: 'rgb(239, 68, 68)',
  unrated: 'rgb(148, 163, 184)',
  unknown: 'rgb(148, 163, 184)',
};

function CredibilityBadge({ tier, label }: { tier: string; label?: string }) {
  const color = CREDIBILITY_COLORS[tier] ?? CREDIBILITY_COLORS.unrated;
  return (
    <span
      className="inline-flex h-2 w-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
      title={label ?? tier}
    />
  );
}

/** How many credibility rows are shown before the list is collapsed. */
const CRED_VISIBLE = 15;

function CredibilitySection({
  sources,
  credibilityMap,
}: {
  sources: Array<{ id: number; title: string; url: string; domain: string }>;
  credibilityMap: Map<string, SourceCredibility>;
}) {
  const { t } = useTranslation('chat');
  const [sortBy, setSortBy] = useState<'default' | 'credibility'>('default');
  // P3-107: the list sliced to 15 behind a dead '+N more sources' line.
  const [showAll, setShowAll] = useState(false);

  // Merge sources with credibility data
  const enriched = sources.map((s) => {
    const credibility = credibilityMap.get(s.url) ?? null;
    return {
      ...s,
      credibility,
      displayTier: resolveSourceDisplayTier(credibility),
    };
  });

  const sorted = sortBy === 'credibility'
    ? [...enriched].sort((a, b) => (b.credibility?.overall_score ?? 0) - (a.credibility?.overall_score ?? 0))
    : enriched;

  // Summarize mix in plain words (BB3): established vs unrated (neutral) vs
  // known low-credibility (red).
  const mix = summarizeCredibilityMix(
    enriched
      .map((s) => s.credibility)
      .filter((c): c is SourceCredibility => c !== null),
  );
  const mixParts: string[] = [];
  if (mix.established > 0) {
    mixParts.push(t('research.sourceMixEstablished', { count: mix.established }));
  }
  if (mix.unrated > 0) {
    mixParts.push(t('research.sourceMixUnrated', { count: mix.unrated }));
  }
  if (mix.low > 0) {
    mixParts.push(t('research.sourceMixLow', { count: mix.low }));
  }
  const mixSummaryText = mixParts.join(', ');

  const displayTierLabel = (tier: string): string => {
    if (tier === 'low') return t('research.tierLow');
    if (tier === 'high' || tier === 'medium') return t('research.tierEstablished');
    return t('research.tierUnrated');
  };

  return (
    <div
      className="rounded-xl px-3.5 py-2.5"
      style={{ backgroundColor: 'var(--c-bg-secondary)', border: '1px solid var(--c-border)' }}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <p
            className="text-xs font-medium cursor-help"
            style={{ color: 'var(--c-text-secondary)' }}
            title={t('research.credibilityFormulaTooltip')}
          >
            Source Credibility
          </p>
          {/* Plain-word mix summary (BB3) */}
          {mixSummaryText && (
            <span
              data-testid="credibility-mix-summary"
              className="flex flex-wrap items-center gap-1 text-[10px] tabular-nums cursor-help"
              style={{ color: 'var(--c-text-tertiary)' }}
              title={t('research.sourceMixTooltip', { summary: mixSummaryText })}
            >
              {mix.established > 0 && (
                <span>{t('research.sourceMixEstablished', { count: mix.established })}</span>
              )}
              {mix.established > 0 && (mix.unrated > 0 || mix.low > 0) && <span>,</span>}
              {mix.unrated > 0 && (
                <span>{t('research.sourceMixUnrated', { count: mix.unrated })}</span>
              )}
              {mix.unrated > 0 && mix.low > 0 && <span>,</span>}
              {mix.low > 0 && (
                <span style={{ color: CREDIBILITY_COLORS.low }}>
                  {t('research.sourceMixLow', { count: mix.low })}
                </span>
              )}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setSortBy(sortBy === 'credibility' ? 'default' : 'credibility')}
          className="shrink-0 text-[10px] font-medium transition-colors hover:opacity-80"
          style={{ color: 'var(--c-accent)' }}
        >
          {sortBy === 'credibility' ? 'Default order' : 'Sort by score'}
        </button>
      </div>
      <div className="max-h-48 space-y-1 overflow-y-auto">
        {(showAll ? sorted : sorted.slice(0, CRED_VISIBLE)).map((s) => {
          const tierLabel = displayTierLabel(s.displayTier);
          const scorePct = s.credibility ? Math.round(s.credibility.overall_score * 100) : null;
          return (
          // P3-107: these were <div>s. Every entry names a source the answer was
          // built on, so each one opens that source.
          <a
            key={`cred-${s.id}`}
            href={s.url || undefined}
            target={s.url ? '_blank' : undefined}
            rel={s.url ? 'noopener noreferrer' : undefined}
            title={
              s.url
                ? t('research.openSource', { name: s.title || s.domain })
                : t('research.noUrlRecorded', { name: s.title || s.domain })
            }
            className="flex items-center gap-2 rounded-lg px-2 py-1 hover:opacity-80"
            style={{ backgroundColor: 'var(--c-bg-primary)' }}
          >
            <CredibilityBadge tier={s.displayTier} label={tierLabel} />
            <SourceFavicon domain={s.domain} size={12} className="rounded-sm" />
            <span className="flex-1 truncate text-[11px]" style={{ color: s.url ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}>
              {s.title || s.domain}
            </span>
            {s.credibility && scorePct !== null && (
              <div className="flex items-center gap-1.5 shrink-0">
                {s.credibility.cross_ref_count > 0 && (
                  <span
                    className="text-[10px]"
                    style={{ color: 'var(--c-text-tertiary)' }}
                    title={t('research.sameSiteTooltip')}
                  >
                    {t('research.sameSiteCount', { count: s.credibility.cross_ref_count })}
                  </span>
                )}
                {s.displayTier === 'unrated' && (
                  <span
                    data-testid="source-unrated-label"
                    className="text-[10px]"
                    style={{ color: 'var(--c-text-tertiary)' }}
                  >
                    {t('research.tierUnrated')}
                  </span>
                )}
                {s.displayTier === 'low' && (
                  <span
                    data-testid="source-low-label"
                    className="text-[10px] font-medium"
                    style={{ color: CREDIBILITY_COLORS.low }}
                  >
                    {t('research.tierLow')}
                  </span>
                )}
                <span
                  data-testid="source-credibility-score"
                  className="w-7 text-right text-[10px] font-medium tabular-nums"
                  style={{ color: CREDIBILITY_COLORS[s.displayTier] ?? CREDIBILITY_COLORS.unrated }}
                  title={t('research.sourceScoreTooltip', { tier: tierLabel, score: scorePct })}
                >
                  {scorePct}
                </span>
              </div>
            )}
          </a>
          );
        })}
        {sorted.length > CRED_VISIBLE && (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="w-full pt-0.5 text-center text-[10px] hover:opacity-80"
            style={{ color: 'var(--c-accent)' }}
          >
            {showAll
              ? t('research.showFewer')
              : t('research.showMoreSources', { n: sorted.length - CRED_VISIBLE })}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Synthesis Progress Section (Feature 5)
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Follow-Up Questions Section (Feature 5)
// ---------------------------------------------------------------------------

function FollowUpSection({ questions }: { questions: FollowUpQuestion[] }) {
  // Import useSendMessage indirectly: clicking a follow-up triggers a new
  // research via the global event system. We'll dispatch a custom event.
  const handleFollowUp = useCallback((question: string) => {
    // Dispatch a custom event that the ChatInput can listen for to pre-fill
    // and send a new research query.
    const event = new CustomEvent('rigrun:research-followup', {
      detail: { question },
    });
    window.dispatchEvent(event);
  }, []);

  return (
    <div>
      <p className="mb-2 text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
        Follow-up questions
      </p>
      <div className="space-y-1.5">
        {questions.map((q, i) => (
          <button
            key={`fq-${i}`}
            type="button"
            onClick={() => handleFollowUp(q.question)}
            className="group w-full rounded-xl px-3.5 py-2.5 text-left transition-all duration-200"
            style={{
              backgroundColor: 'var(--c-bg-secondary)',
              border: '1px solid var(--c-border)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--c-accent) 40%, transparent)';
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-accent) 4%, var(--c-bg-secondary))';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = 'var(--c-border)';
              e.currentTarget.style.backgroundColor = 'var(--c-bg-secondary)';
            }}
          >
            <div className="flex items-start gap-2">
              <svg
                className="mt-0.5 h-3.5 w-3.5 shrink-0 transition-colors"
                viewBox="0 0 24 24"
                fill="none"
                stroke="var(--c-text-secondary)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="8" />
                <path d="M21 21l-4.35-4.35" />
              </svg>
              <div className="flex-1">
                <p className="text-xs font-medium leading-snug" style={{ color: 'var(--c-text-primary)' }}>
                  {q.question}
                </p>
                {q.rationale && (
                  <p className="mt-0.5 text-[10px] leading-relaxed" style={{ color: 'var(--c-text-tertiary)' }}>
                    {q.rationale}
                  </p>
                )}
              </div>
              <DepthBadge depth={q.depth} />
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
