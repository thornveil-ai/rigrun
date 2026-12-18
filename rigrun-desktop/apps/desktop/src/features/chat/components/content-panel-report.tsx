// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { MarkdownRenderer } from '@rigrun/markdown-renderer';
import { getBackendUrl, getBackendUrlAsync, getBearerToken } from '@/lib/api';
import { saveFromResponse } from '@/lib/save-blob';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';
import { saveResearchReportPdf } from './research-report-pdf';
import type { ReportContentData } from '@/stores/contentPanelStore';
import {
  useResearchStore,
  summarizeCredibilityMix,
  type CredibilityMixCounts,
  type Verification,
  type ClaimVerdict,
  type ResearchSynthesis,
} from '@/stores/researchStore';
import { useTranslation } from '@/lib/use-translation';

/**
 * Count distinct citation markers in the report body that resolve to an entry
 * in sources. Recognises both canonical [^cite:N] markers and numbered bracket
 * citations like [42] or [39, 41, 42] (V2), while ignoring fenced code blocks,
 * markdown links ([1](url)), and the trailing "## References" section.
 */
export function countCitedSources(
  markdown: string,
  sources: Array<{ id: number }>,
): number {
  if (!markdown || sources.length === 0) return 0;
  const valid = new Set(sources.map((s) => s.id));
  const cited = new Set<number>();

  // Exclude trailing References section and fenced code blocks so reference
  // list numbering or code array literals are never counted as body citations.
  const bodyOnly = markdown
    .replace(/\r?\n##\s+References\b[\s\S]*$/i, '')
    .replace(/(^|\r?\n)(?:```|~~~)[\s\S]*?(?:\r?\n(?:```|~~~)|$)/g, '$1');

  const citeRe = /\[\^cite:(\d+)\]/g;
  for (const match of bodyOnly.matchAll(citeRe)) {
    const id = Number.parseInt(match[1] ?? '', 10);
    if (valid.has(id)) cited.add(id);
  }

  // Also recognise numeric bracket citations like [42] or [39, 41, 42] that
  // are not markdown links ("[1](url)") or image/reference brackets.
  const bareRe = /(?<![![])\[\s*(\d+(?:\s*,\s*\d+)*)\s*\](?![([\]])/g;
  for (const match of bodyOnly.matchAll(bareRe)) {
    const group = match[1] ?? '';
    for (const part of group.split(',')) {
      const id = Number.parseInt(part.trim(), 10);
      if (valid.has(id)) cited.add(id);
    }
  }

  return cited.size;
}

/**
 * FINISH.md P0-250 (adjacent finding, and it was four call sites rather than
 * the one that was filed).
 *
 * Every raw `fetch` in this file addressed a RigRun backend route with NO
 * Authorization header. `/research/pdf/{id}`, `/research/docx/{id}`,
 * `/research/pptx/{id}` and `/research/verify-claim` are none of them in
 * `publicPaths` (go-server/internal/server/auth_middleware.go:48), so the JWT
 * middleware answered 401 to all four -- the PDF poll silently twenty times
 * over a minute, and the three buttons with a generic failure notice.
 *
 * These deliberately do NOT go through `apiFetchRaw`: this file needs the raw
 * Response, because the poll distinguishes 200 from 202 from an error body, and
 * apiFetchRaw collapses every non-ok status into a throw. What was missing was
 * the header, so that is what this adds -- one place, so a fifth fetch added to
 * this file has somewhere obvious to go.
 */
async function authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = await getBearerToken();
  return fetch(url, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
}

/**
 * What the Office export server said went wrong — FINISH.md P0-363 (sibling).
 *
 * `handleResearchOffice` answers a failure with a JSON body carrying `error`
 * and `message`, and `message` is the real diagnosis (`pandoc not found in
 * PATH: …`, or the report having aged out of the in-memory store). The caller
 * used to discard the whole response and throw `HTTP 500`, which is the same
 * measurement-drop as the PDF above, one floor down.
 *
 * NO HOMEWORK, per WAVES.md: this names what is missing and what still works
 * INSIDE RigRun. It never tells the user to open a terminal or go and install
 * something — nothing here can be installed by RigRun today, so the honest
 * close is the alternative that is already on their screen. When an installer
 * path for the converter exists, this sentence is where the button goes.
 */
/**
 * Why the three export controls are off when no section was summarised.
 *
 * P0-470. One string, because three controls asserting the same fact in three
 * different words is how they come to disagree.
 */
const NO_ANALYSIS_EXPORT_REASON =
  'There is no analysis to export: none of this run\u2019s sections could be summarised, ' +
  'so the report text is not a report. The sources are listed in the research card.';

function officeUnavailableReason(format: 'docx' | 'pptx'): string {
  const label = format === 'docx' ? 'Word' : 'Slides';
  return `${label} export is not available on this computer. Copy text still copies the whole report.`;
}

function wordUnavailableReason(): string {
  return officeUnavailableReason('docx');
}

function slidesUnavailableReason(): string {
  return officeUnavailableReason('pptx');
}

async function officeFailureReason(res: Response, format: 'docx' | 'pptx'): Promise<string> {
  if (res.status === 501) {
    return officeUnavailableReason(format);
  }
  const label = format === 'docx' ? 'Word' : 'PowerPoint';
  const alternative =
    ` The report itself is unaffected — "Copy text" copies the full text, and` +
    ` the download button above saves the version the research backend was able to build.`;

  let served: string | null = null;
  try {
    served = await res.text();
  } catch {
    // The body could not be read. That is its own answer and is reported as
    // one; it is NOT collapsed into a generic failure.
    return `The ${label} export failed (HTTP ${res.status}) and the server's` +
      ` explanation could not be read from the response.${alternative}`;
  }

  let message = '';
  try {
    const parsed = JSON.parse(served) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === 'string' && parsed.message) message = parsed.message;
    else if (typeof parsed.error === 'string' && parsed.error) message = parsed.error;
  } catch {
    // Not JSON. The raw body is still the server's own words, so a short
    // excerpt of it beats inventing a sentence.
    message = served.trim().slice(0, 300);
  }

  if (!message) {
    return `The ${label} export failed (HTTP ${res.status}) and the server sent` +
      ` no explanation with it.${alternative}`;
  }
  return `The ${label} export failed (HTTP ${res.status}): ${message}${alternative}`;
}

// ---------------------------------------------------------------------------
// SynthesisNotice — FINISH.md P0-470.
//
// THE DEFECT THIS EXISTS FOR, verbatim from 52A's packaged run (build
// `d1fb034`, 296 sources, 13m 42s, reproduced at 237):
//
//   panel heading:  Research Report
//   toolbar label:  296 sources cited
//   panel body:     "I cannot fulfill this request because the 'Research
//                    Findings' provided do not contain any information. Every
//                    section in your input contains the error message: 'Summary
//                    generation failed.'"
//   chat message:   "...found 296 sources across 30 search queries in 13m 42s.
//                    Click the report panel on the right to read the full
//                    analysis."
//
// The report model behaved correctly and refused. The PRODUCT framed its
// refusal as a finished deliverable and put a source count on top of it. A user
// who skims that has been actively misled, which is a worse failure than a
// blank panel: a blank panel is legible.
//
// HOW THIS COMPONENT KNOWS, and how it deliberately does NOT know:
//
//   It never reads `data.markdown`. Detecting a refusal by matching apology
//   text -- /I cannot|I'm sorry|I am unable/ -- is a hardcoded fallback. It is
//   English against a product shipping en/es/ar/ja/ko, it changes with the
//   model, and it mis-fires on a genuine report whose subject is refusals.
//
//   The signal comes from the pipeline, which holds the summariser's `err` for
//   each section and computed the outcome from it (research.Report.
//   SynthesisStatus). It travels on the completion event beside the source
//   count and in the persisted message metadata, so the live render and the
//   render after a restart make the same claim.
//
// A null synthesis -- a report persisted before the field existed -- renders
// NOTHING. Unknown is not a warning, and it is not an all-clear either.
// ---------------------------------------------------------------------------

function SynthesisNotice({ synthesis }: { synthesis: ResearchSynthesis }) {
  if (synthesis.status === 'complete') return null;

  const none = synthesis.status === 'none';
  // FINISH.md P0-267. Two independent degradations reach this component, and
  // before this arm existed the second one fell through to the PARTIAL copy and
  // printed "0 of 3 sections could not be summarised" -- a false sentence about
  // the step that worked, which is worse than the silence it replaced. The
  // sections are fine here; the report model is what failed.
  const fallback = synthesis.status === 'fallback';
  const color = none ? '#D9534F' : '#E0A23C';

  const headline = none
    ? `None of the ${synthesis.total} sections could be summarised`
    : fallback
      ? 'The report could not be written'
      : `${synthesis.failed} of ${synthesis.total} sections could not be summarised`;

  // NO HOMEWORK (WAVES.md): this names what happened and what is still true.
  // It does not tell anyone to open a terminal, and it does not suggest a retry
  // whose outcome this panel cannot predict.
  const body = none
    ? 'The summarisation step returned nothing for every section, so the text below was written' +
      ' from no findings at all. It is not an analysis of the sources and must not be read as one.' +
      ' The sources themselves were collected and are real.'
    : fallback
      ? `Below are the ${synthesis.total} section summaries as they were written, one after another,` +
        ' because the step that draws them together into an analysis did not run. They are real' +
        ' gathered material and they cite their sources; what is missing is the synthesis over them.'
      : 'The text below covers only the sections that were summarised. The missing sections are' +
        ' named in the body; their sources were still collected.';

  return (
    <div
      role="alert"
      data-testid="report-synthesis-notice"
      className="mb-4 rounded-lg border px-3.5 py-3"
      style={{
        borderColor: `color-mix(in srgb, ${color} 45%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 10%, transparent)`,
      }}
    >
      <div className="flex items-start gap-2.5">
        <svg
          className="mt-0.5 h-4 w-4 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke={color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <div>
          <p className="text-xs font-semibold" style={{ color }}>
            {headline}
          </p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {body}
          </p>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TrustCard — the "Trust Layer" header: an animated confidence ring plus an
// audit summary (supported / flagged / gaps). Rendered above the report body.
// ---------------------------------------------------------------------------

function confidenceColor(pct: number): string {
  if (pct >= 75) return 'var(--c-accent)'; // teal — high
  if (pct >= 50) return '#E0A23C'; // amber — medium
  return '#D9534F'; // red — low
}

interface ClaimCheckResult { verdict: string; explanation: string; loading?: boolean; error?: boolean }

function TrustCard({
  v,
  credMix,
  onClaimClick,
  backendUrl,
  topic,
}: {
  v: Verification;
  credMix?: CredibilityMixCounts | null;
  onClaimClick?: (text: string) => void;
  backendUrl: string;
  topic: string;
}) {
  const { t } = useTranslation('chat');
  const pct = Math.round((v.confidence ?? 0) * 100);
  const color = confidenceColor(pct);
  const r = 26;
  const circ = 2 * Math.PI * r;
  const flagged = (v.claims ?? []).filter((c) => c.status === 'flagged');
  const [open, setOpen] = useState(false);
  const [checks, setChecks] = useState<Record<number, ClaimCheckResult>>({});

  const mixSummaryText = (() => {
    if (!credMix || credMix.total === 0) return '';
    const parts: string[] = [];
    if (credMix.established > 0) parts.push(t('research.sourceMixEstablished', { count: credMix.established }));
    if (credMix.unrated > 0) parts.push(t('research.sourceMixUnrated', { count: credMix.unrated }));
    if (credMix.low > 0) parts.push(t('research.sourceMixLow', { count: credMix.low }));
    return parts.join(', ');
  })();

  const reCheck = async (i: number, claim: string) => {
    setChecks((prev) => ({ ...prev, [i]: { verdict: '', explanation: '', loading: true } }));
    try {
      const res = await authedFetch(`${backendUrl}/research/verify-claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claim, topic }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setChecks((prev) => ({ ...prev, [i]: { verdict: data.verdict ?? 'unclear', explanation: data.explanation ?? '' } }));
    } catch {
      setChecks((prev) => ({ ...prev, [i]: { verdict: '', explanation: 'Re-check failed.', error: true } }));
    }
  };

  const verdictColor = (verdict: string) =>
    verdict === 'supported' ? 'var(--c-accent)' : verdict === 'refuted' ? '#D9534F' : '#E0A23C';

  return (
    <div
      className="mx-auto mb-4 rounded-lg border px-4 py-3"
      style={{ maxWidth: '100%', borderColor: 'var(--c-border)', backgroundColor: 'rgba(77,172,176,0.05)' }}
    >
      <div className="flex items-center gap-4">
        {/* Confidence ring */}
        <svg width="64" height="64" viewBox="0 0 64 64" className="shrink-0" aria-label={`Confidence ${pct} percent`}>
          <circle cx="32" cy="32" r={r} fill="none" stroke="var(--c-border)" strokeWidth="6" />
          <circle
            cx="32" cy="32" r={r} fill="none" stroke={color} strokeWidth="6" strokeLinecap="round"
            strokeDasharray={circ} strokeDashoffset={circ * (1 - pct / 100)}
            transform="rotate(-90 32 32)"
            style={{ transition: 'stroke-dashoffset 900ms ease-out' }}
          />
          <text x="32" y="36" textAnchor="middle" fontSize="15" fontWeight="700" fill={color}>{pct}%</text>
        </svg>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span
              className="text-[13px] font-semibold cursor-help"
              style={{ color: 'var(--c-text-primary)' }}
              title={t('research.trustFormulaNote')}
            >
              Trust audit
            </span>
            <span
              className="text-[11px] cursor-help"
              style={{ color }}
              title={t('research.trustFormulaNote')}
            >
              {pct >= 75 ? 'High confidence' : pct >= 50 ? 'Moderate confidence' : 'Low confidence'}
            </span>
          </div>
          <p className="mt-0.5 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('research.trustFormulaNote')}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-2 text-[11px]">
            <span className="rounded px-1.5 py-0.5" style={{ backgroundColor: 'rgba(77,172,176,0.15)', color: 'var(--c-accent)' }}>
              ✓ {v.supported} supported
            </span>
            <span className="rounded px-1.5 py-0.5" style={{ backgroundColor: flagged.length ? 'rgba(224,162,60,0.16)' : 'rgba(255,255,255,0.04)', color: flagged.length ? '#E0A23C' : 'var(--c-text-secondary)' }}>
              ⚠ {v.flagged} flagged
            </span>
            <span className="rounded px-1.5 py-0.5" style={{ backgroundColor: 'rgba(255,255,255,0.04)', color: 'var(--c-text-secondary)' }}>
              🕳 {(v.gaps ?? []).length} gaps
            </span>
            {mixSummaryText && (credMix?.unrated || credMix?.low) ? (
              <span
                data-testid="report-source-mix-pill"
                className="rounded px-1.5 py-0.5"
                style={{ backgroundColor: 'rgba(148,163,184,0.12)', color: 'var(--c-text-secondary)' }}
                title={t('research.sourceMixTooltip', { summary: mixSummaryText })}
              >
                {mixSummaryText}
              </span>
            ) : null}
            {(flagged.length > 0 || (v.gaps ?? []).length > 0) && (
              <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                className="rounded px-1.5 py-0.5 underline"
                style={{ color: 'var(--c-accent)' }}
              >
                {open ? 'Hide details' : 'Details'}
              </button>
            )}
          </div>
        </div>
      </div>

      {open && (
        <div className="mt-3 border-t pt-2 text-[12px]" style={{ borderColor: 'var(--c-border)' }}>
          {flagged.length > 0 && (
            <div className="mb-2">
              <div className="mb-1 font-semibold" style={{ color: '#E0A23C' }}>Flagged claims</div>
              <ul className="space-y-1">
                {flagged.map((c: ClaimVerdict, i) => {
                  const chk = checks[i];
                  return (
                    <li key={i}>
                      <div className="flex items-start gap-2">
                        <button
                          type="button"
                          onClick={() => onClaimClick?.(c.text)}
                          className="flex-1 text-left hover:underline"
                          style={{ color: 'var(--c-text-secondary)' }}
                          title="Jump to this claim in the report"
                        >
                          ⚠ {c.text}{c.note ? <span style={{ opacity: 0.8 }}> — {c.note}</span> : null}
                        </button>
                        <button
                          type="button"
                          onClick={() => reCheck(i, c.text)}
                          disabled={chk?.loading}
                          className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                          style={{ backgroundColor: 'rgba(77,172,176,0.12)', color: 'var(--c-accent)' }}
                          title="Run a fresh web search to re-verify this claim"
                        >
                          {chk?.loading ? 'Checking…' : 'Re-check'}
                        </button>
                      </div>
                      {chk && !chk.loading && (chk.verdict || chk.error) && (
                        <div className="ml-4 mt-0.5 text-[11px]" style={{ color: chk.error ? '#D9534F' : verdictColor(chk.verdict) }}>
                          {chk.error ? '' : `${chk.verdict === 'supported' ? '✓ Supported' : chk.verdict === 'refuted' ? '✗ Refuted' : '? Unclear'} — `}
                          <span style={{ color: 'var(--c-text-secondary)' }}>{chk.explanation}</span>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {(v.gaps ?? []).length > 0 && (
            <div>
              <div className="mb-1 font-semibold" style={{ color: 'var(--c-text-secondary)' }}>Gaps &amp; limitations</div>
              <ul className="space-y-1">
                {v.gaps.map((g, i) => (
                  <li key={i} style={{ color: 'var(--c-text-secondary)' }}>• {g}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ContentPanelReport
//
// Renders a research report as a styled markdown document in the right panel.
// The report is displayed using our themed MarkdownRenderer for a polished,
// readable experience. PDF is available as a downloadable export.
// ---------------------------------------------------------------------------

export const ContentPanelReport = React.memo(function ContentPanelReport({
  data,
}: {
  data: ReportContentData;
}) {
  const [copied, setCopied] = useState(false);
  const [pdfReady, setPdfReady] = useState(false);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  // FINISH.md P0-363 — what the server actually says this document IS.
  //
  // The poll below already receives it and used to drop it on the floor. A 200
  // from /research/pdf/{id} means "there is a document", NOT "there is a PDF":
  // when every PDF method fails, handleResearchPDF answers 200 with
  // `Content-Type: text/html` and a page whose first element is a "PDF
  // Generation Unavailable" banner. `pdfReady` was set from the status alone,
  // so the button said "Download PDF" over a response that had already told us
  // it was HTML.
  //
  // Null means the poll has not answered yet, or answered without a type.
  // Absent is absent — it is NOT treated as "application/pdf" (P3-297).
  const [servedType, setServedType] = useState<string | null>(null);
  const [backendUrl, setBackendUrl] = useState(getBackendUrl());
  const verification = useResearchStore((s) => s.verification);
  const sourceCredibility = useResearchStore((s) => s.sourceCredibility);
  const credMix = sourceCredibility.size > 0
    ? summarizeCredibilityMix(Array.from(sourceCredibility.values()))
    : null;
  // P0-470. Read from the store for the same reason `verification` is: it is
  // pipeline-measured state about THIS run, not panel-open arguments, and the
  // hydrate path fills it on a reload exactly as the live stream does.
  const synthesis = useResearchStore((s) => s.synthesis);
  // `noAnalysis` gates every claim this panel makes about the document. It is
  // the ONLY thing derived from the section outcome, so there is one predicate
  // to falsify rather than five.
  const noAnalysis = synthesis?.status === 'none';
  const reportContentRef = useRef<HTMLDivElement>(null);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // M2: inline-highlight flagged claims in the rendered report (amber underline
  // + tooltip) by searching text nodes for each flagged claim's distinctive
  // prefix. Runs after the markdown paints; non-destructive (skips already-wrapped).
  useEffect(() => {
    const root = reportContentRef.current;
    if (!root || !verification) return;
    const flagged = (verification.claims ?? []).filter((c) => c.status === 'flagged');
    if (flagged.length === 0) return;
    const t = setTimeout(() => {
      for (const c of flagged) {
        const key = c.text.replace(/\s+/g, ' ').trim().slice(0, 60);
        const needle = key.toLowerCase().slice(0, 40);
        if (needle.length < 12) continue;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode() as Text | null;
        while (node) {
          if (!node.parentElement?.closest('.rigrun-flagged-claim')) {
            const hay = node.nodeValue?.toLowerCase() ?? '';
            const idx = hay.indexOf(needle);
            if (idx >= 0) {
              const end = Math.min(node.nodeValue!.length, idx + key.length);
              const range = document.createRange();
              range.setStart(node, idx);
              range.setEnd(node, end);
              const span = document.createElement('span');
              span.className = 'rigrun-flagged-claim';
              span.dataset.key = key;
              span.title = c.note ? `Flagged: ${c.note}` : 'Flagged: not directly supported by gathered sources';
              try { range.surroundContents(span); } catch { /* range spans nodes — skip */ }
              break;
            }
          }
          node = walker.nextNode() as Text | null;
        }
      }
    }, 80);
    return () => clearTimeout(t);
  }, [verification, data.markdown]);

  const scrollToClaim = useCallback((text: string) => {
    const root = reportContentRef.current;
    if (!root) return;
    const key = text.replace(/\s+/g, ' ').trim().slice(0, 60);
    let el: HTMLElement | null = null;
    try {
      el = root.querySelector(`.rigrun-flagged-claim[data-key="${CSS.escape(key)}"]`);
    } catch { el = null; }
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('rigrun-flagged-flash');
      setTimeout(() => el?.classList.remove('rigrun-flagged-flash'), 1600);
    }
  }, []);

  // Cleanup copy timeout on unmount
  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  // Resolve backend URL dynamically instead of hardcoding
  useEffect(() => {
    getBackendUrlAsync()
      .then((url) => { if (url) setBackendUrl(url); })
      .catch(() => { /* keep default */ });
  }, []);

  // The direct URL for PDF download
  const pdfDirectUrl = data.pdfUrl ? `${backendUrl}${data.pdfUrl}` : null;
  const [officeUnavailable, setOfficeUnavailable] = useState(false);

  // Probe whether Word/Slides export is configured on this machine (501 = absent).
  useEffect(() => {
    if (!data.pdfUrl) {
      setOfficeUnavailable(false);
      return;
    }
    let cancelled = false;
    setOfficeUnavailable(false);
    const probeUrl = `${backendUrl}${data.pdfUrl.replace('/research/pdf/', '/research/docx/')}`;
    (async () => {
      try {
        const token = await getBearerToken();
        const res = await fetch(probeUrl, {
          method: 'HEAD',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!cancelled && res.status === 501) {
          setOfficeUnavailable(true);
        }
      } catch {
        // Leave enabled on transient network failure; click will report error.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [data.pdfUrl, backendUrl]);

  // Poll for PDF availability (HEAD-style: just check status, don't download bytes)
  useEffect(() => {
    if (!pdfDirectUrl) return;

    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 20;

    const checkPdf = async () => {
      setPdfLoading(true);

      while (!cancelled && attempts < maxAttempts) {
        try {
          // FINISH.md P0-250 (adjacent finding). This was a BARE fetch with no
          // Authorization header. Every RigRun route except the handful named
          // in auth_middleware.go's public list is behind the JWT middleware,
          // so the poll got 401 on the first attempt, fell into the catch
          // below, and retried -- twenty times, three seconds apart, in
          // silence. `pdfReady` therefore never became true and the download
          // button never appeared, for a PDF the server had already produced.
          //
          // It stays a raw fetch rather than apiFetchRaw on purpose: this loop
          // distinguishes 200 from 202 from an error body, and apiFetchRaw
          // collapses every non-ok status into a throw, which would turn a real
          // generation failure back into twenty silent retries.
          const token = await getBearerToken();
          const res = await fetch(pdfDirectUrl, {
            method: 'HEAD',
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          });

          if (res.status === 200) {
            if (!cancelled) {
              // P0-363. Carry the measurement to the screen. `Content-Type` is
              // the only header available here: the packaged renderer is on
              // `app://` and the backend on `http://localhost:8787`, so this is
              // a cross-origin response and only CORS-safelisted headers are
              // readable. The server ALSO sets `X-PDF-Fallback: html` and
              // `X-PDF-Method` on exactly this response, and go-server sets no
              // `Access-Control-Expose-Headers` anywhere, so both are invisible
              // to us. Content-Type is safelisted and says enough.
              setServedType(res.headers.get('content-type'));
              setPdfReady(true);
              setPdfLoading(false);
            }
            return;
          }

          if (res.status === 202) {
            attempts++;
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }

          // Error — stop polling and capture error message
          if (!cancelled) {
            try {
              const errBody = await res.text();
              const parsed = JSON.parse(errBody);
              setPdfError(parsed?.error || `PDF failed (${res.status})`);
            } catch {
              setPdfError(`PDF failed (${res.status})`);
            }
            setPdfLoading(false);
          }
          return;
        } catch {
          attempts++;
          if (attempts >= maxAttempts) {
            if (!cancelled) setPdfLoading(false);
            return;
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
      }

      if (!cancelled) setPdfLoading(false);
    };

    checkPdf();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfDirectUrl]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(data.markdown);
      setCopied(true);
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback for non-secure contexts
    }
  }, [data.markdown]);

  // ---------------------------------------------------------------------
  // P0-167 — the two report exports, and the fallback that hid them
  // ---------------------------------------------------------------------
  //
  // Both handlers below fetched bytes, built a blob URL and clicked an
  // `<a download>`. This file is the one that DOCUMENTED that pattern for the
  // rest of the repo ("Blob URLs are always same-origin so the download
  // attribute is respected"), and lib/download-file.ts cites it by name. It is
  // true on `http(s)`. The packaged renderer is on `app://`, where the download
  // never starts, `will-download` never fires and nothing is written.
  //
  // Worse than either was the `catch`. `window.open(url, '_blank')` is not a
  // fallback here: the URL is `http://localhost:8787/...`, which
  // `setWindowOpenHandler`/`will-navigate` in the shell deny, so the failure
  // path ALSO did nothing — and it did it inside a `catch` with no message, so
  // a genuine HTTP error was converted into silence. Two ways to write nothing,
  // no way to find out. Both are gone: there is one writer and every outcome
  // is stated.
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const shortName = useCallback(
    (ext: string) => {
      // Short filename: first 5 words of title.
      const words = data.title.replace(/[^a-zA-Z0-9 ]/g, '').trim().split(/\s+/);
      return `${words.slice(0, 5).join('-')}-report.${ext}`;
    },
    [data.title],
  );

  // -------------------------------------------------------------------------
  // FINISH.md P0-363 — the button now writes what the server actually sent
  // -------------------------------------------------------------------------
  //
  // MEASURED: this handler wrote 48,326 bytes of HTML into a file named `.pdf`
  // and reported "Saved.". The line that did it was
  //
  //     new Blob([await res.arrayBuffer()], { type: 'application/pdf' })
  //
  // — a literal, with no reader of `res.headers`. The server had already told
  // the truth (200 + `text/html` + a "PDF Generation Unavailable" banner) and
  // the renderer threw that answer away one line before writing the file.
  //
  // TWO CHANGES, and the second is the one that makes this GRACEFUL rather than
  // merely honest:
  //
  //   1. `saveFromResponse` refuses when the served type contradicts the
  //      extension. That is the backstop: if the poll's reading and this GET
  //      ever disagree, nothing is written and the reason names both sides.
  //      It never renames the file to fit the bytes — a silent `.html` is the
  //      same defect wearing a different extension.
  //
  //   2. `htmlFallback` is derived from what the poll measured, so the file
  //      that gets written is `.html` and THE BUTTON SAID SO BEFORE IT WAS
  //      PRESSED. A PDF backend that is genuinely unavailable is a legitimate
  //      degradation; the product's job is to say so and hand over the format
  //      that did work, which is the HTML the server built. Nothing here tries
  //      to make PDFs work, and nothing here tells the user to go and install
  //      a LaTeX engine.
  // T3: When the research backend cannot compile a LaTeX PDF (no Docker,
  // pandoc, or wkhtmltopdf) it answers with text/html or fails. Fall back to
  // the same dependency-free local PDF 1.4 writer chat export uses so every
  // user still receives a real `.pdf` file without requiring Docker.
  const htmlFallback = servedType !== null && /^text\/html\b/i.test(servedType);
  const serverHasRealPdf = pdfReady && !htmlFallback && Boolean(pdfDirectUrl);
  const hasReportBody = data.markdown.trim().length > 0;
  const useLocalPdfFallback = !serverHasRealPdf && !pdfLoading && hasReportBody;
  const canDownloadPdf = !noAnalysis && (serverHasRealPdf || useLocalPdfFallback);

  const handleDownload = useCallback(async () => {
    if (!canDownloadPdf) return;
    setSaveNotice(null);
    setSaveError(null);
    try {
      if (serverHasRealPdf && pdfDirectUrl) {
        const res = await authedFetch(pdfDirectUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ct = res.headers.get('content-type') || '';
        if (/^text\/html\b/i.test(ct)) {
          setSaveNotice(
            saveOutcomeNotice(await saveResearchReportPdf(data, shortName('pdf'))),
          );
          return;
        }
        setSaveNotice(
          saveOutcomeNotice(
            await saveFromResponse(res, shortName('pdf'), {
              fallbackType: 'application/pdf',
              detail:
                'The research backend could not produce a PDF for this report and ' +
                'returned the HTML version instead.',
            }),
          ),
        );
        return;
      }
      setSaveNotice(
        saveOutcomeNotice(await saveResearchReportPdf(data, shortName('pdf'))),
      );
    } catch (err) {
      setSaveError(saveFailureReason(err));
    }
  }, [canDownloadPdf, serverHasRealPdf, pdfDirectUrl, data, shortName]);

  // Office exports (Word / PowerPoint). The endpoints compile synchronously
  // (pandoc, ~1-2s), so we fetch on click and hand the bytes to the writer.
  const handleOfficeDownload = useCallback(async (format: 'docx' | 'pptx') => {
    if (!data.pdfUrl) return;
    setSaveNotice(null);
    setSaveError(null);
    const officeUrl = `${backendUrl}${data.pdfUrl.replace('/research/pdf/', `/research/${format}/`)}`;
    const mime =
      format === 'docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    try {
      const res = await authedFetch(officeUrl);
      // FINISH.md P0-363, the sibling measured in the same run. This was
      // `throw new Error(\`HTTP ${res.status}\`)`, so the user read the bare
      // string "HTTP 500" — and the server had sent a JSON body naming the
      // exact cause. On this machine that body is
      //
      //   {"error":"docx_export_failed",
      //    "message":"pandoc not found in PATH: exec: \"pandoc\": executable
      //               file not found in %PATH%"}
      //
      // Verified by hand: `pandoc` is genuinely absent here, so the 500 is a
      // real failure honestly reported — and the renderer discarded the report.
      // Same class as the PDF above: the server degraded honestly, the renderer
      // threw the truth away.
      if (!res.ok) throw new Error(await officeFailureReason(res, format));
      setSaveNotice(
        saveOutcomeNotice(
          await saveFromResponse(res, shortName(format), { fallbackType: mime }),
        ),
      );
    } catch (err) {
      setSaveError(saveFailureReason(err));
    }
  }, [backendUrl, data.pdfUrl, shortName]);

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div
        className="flex items-center gap-2 border-b px-4 py-2"
        style={{ borderColor: 'var(--c-border)' }}
      >
        {/* Download PDF button */}
        <button
          type="button"
          onClick={handleDownload}
          data-testid="report-export-pdf"
          // P0-470. 52G's rule from P0-363, one layer up: state the reason
          // BEFORE the press, not after. There is no report to export when no
          // section was summarised, and offering the button would hand the user
          // a .docx of a refusal to forward to someone else.
          disabled={!canDownloadPdf}
          title={
            noAnalysis
              ? NO_ANALYSIS_EXPORT_REASON
              : undefined
          }
          aria-label={
            noAnalysis
              ? NO_ANALYSIS_EXPORT_REASON
              : !canDownloadPdf
                ? pdfError || 'PDF not available'
                : 'Download research report as PDF'
          }
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors"
          style={{
            backgroundColor: canDownloadPdf
              ? 'rgba(77, 172, 176, 0.12)'
              : 'rgba(255, 255, 255, 0.03)',
            color: canDownloadPdf ? 'var(--c-accent)' : 'var(--c-text-tertiary)',
            cursor: canDownloadPdf ? 'pointer' : 'default',
          }}
        >
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
          {pdfLoading
            ? 'Generating PDF...'
            : canDownloadPdf
              ? 'Download PDF'
              : pdfError
                ? 'PDF failed'
                : 'PDF not available'}
        </button>

        {/* Copy markdown button */}
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? 'Copied to clipboard' : 'Copy report as markdown'}
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors"
          style={{
            backgroundColor: copied ? 'rgba(77, 172, 176, 0.15)' : 'rgba(255, 255, 255, 0.04)',
            color: copied ? 'var(--c-accent)' : 'var(--c-text-secondary)',
          }}
        >
          {copied ? (
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          )}
          {copied ? 'Copied' : 'Copy text'}
        </button>

        {/* Word / PowerPoint exports */}
        {data.pdfUrl && (
          <>
            <button
              type="button"
              onClick={() => handleOfficeDownload('docx')}
              data-testid="report-export-docx"
              disabled={noAnalysis || officeUnavailable}
              aria-label={
                noAnalysis
                  ? NO_ANALYSIS_EXPORT_REASON
                  : officeUnavailable
                    ? wordUnavailableReason()
                    : 'Download research report as Word document'
              }
              title={
                noAnalysis
                  ? NO_ANALYSIS_EXPORT_REASON
                  : officeUnavailable
                    ? wordUnavailableReason()
                    : 'Download as Word (.docx)'
              }
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors"
              style={{ backgroundColor: 'rgba(255, 255, 255, 0.04)', color: 'var(--c-text-secondary)' }}
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
              </svg>
              Word
            </button>
            <button
              type="button"
              onClick={() => handleOfficeDownload('pptx')}
              data-testid="report-export-pptx"
              disabled={noAnalysis || officeUnavailable}
              aria-label={
                noAnalysis
                  ? NO_ANALYSIS_EXPORT_REASON
                  : officeUnavailable
                    ? slidesUnavailableReason()
                    : 'Download research report as PowerPoint deck'
              }
              title={
                noAnalysis
                  ? NO_ANALYSIS_EXPORT_REASON
                  : officeUnavailable
                    ? slidesUnavailableReason()
                    : 'Download as PowerPoint (.pptx)'
              }
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors"
              style={{ backgroundColor: 'rgba(255, 255, 255, 0.04)', color: 'var(--c-text-secondary)' }}
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="4" width="18" height="14" rx="2" />
                <line x1="12" y1="18" x2="12" y2="22" />
                <line x1="8" y1="22" x2="16" y2="22" />
              </svg>
              Slides
            </button>
          </>
        )}

        <span className="flex-1" />

        {data.sources.length > 0 && (() => {
          const citedCount = countCitedSources(data.markdown, data.sources);
          return (
            <span
              className="text-[10px] tabular-nums"
              data-testid="report-source-count"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              {/* P0-470 / B18. Count distinct [^cite:N] markers resolving to
                  gathered sources rather than calling every collected source
                  "cited". */}
              {noAnalysis || citedCount === 0
                ? `${data.sources.length} sources collected, none cited`
                : `${citedCount} of ${data.sources.length} sources cited`}
            </span>
          );
        })()}
      </div>

      {/* What the last export did. P0-167: never nothing. */}
      {(saveError || saveNotice) && (
        <div
          className="border-b px-4 py-1.5 text-[10px]"
          style={{ borderColor: 'var(--c-border)' }}
        >
          {saveError && (
            <span role="alert" style={{ color: 'var(--c-danger)' }}>
              {saveError}
            </span>
          )}
          {saveNotice && (
            <span role="status" style={{ color: 'var(--c-text-secondary)' }}>
              {saveNotice}
            </span>
          )}
        </div>
      )}

      {/* Report content — rendered markdown */}
      <div
        className="flex-1 overflow-auto"
        style={{ backgroundColor: 'var(--c-bg-primary)' }}
      >
        <style>{reportStyles}</style>
        <div className="rigrun-report-panel mx-auto px-6 py-6" style={{ maxWidth: '100%' }}>
          {/* P0-470: above everything, including the trust card — a confidence
              ring over a document built from no findings is itself a claim. */}
          {synthesis && <SynthesisNotice synthesis={synthesis} />}
          {/* Trust Layer: confidence ring + audit summary.
              R4: suppressed when most sections failed to summarise so a partial
              report missing the majority of its sections does not display a
              confidence ring over the surviving fragment. */}
          {verification &&
            (verification.claims?.length ?? 0) > 0 &&
            !(synthesis && synthesis.total > 0 && synthesis.failed * 2 > synthesis.total) && (
            <TrustCard v={verification} credMix={credMix} onClaimClick={scrollToClaim} backendUrl={backendUrl} topic={data.title} />
          )}
          {/* Rendered markdown content (title comes from the markdown itself).

              P0-470: when NO section was summarised, the text below is whatever
              the report model said when it was handed nothing — on the run that
              produced this row, a refusal. It is still SHOWN, because deleting
              it would destroy evidence the user may want and would leave an
              empty panel that says less than the truth. What changes is the
              FRAME: it is behind a disclosure that names it for what it is,
              rather than laid out as the document the heading promises. */}
          {noAnalysis ? (
            <details data-testid="report-unsynthesized-body">
              <summary
                className="cursor-pointer text-xs font-medium"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                Show what the report model returned when it was given no summaries
              </summary>
              <div
                ref={reportContentRef}
                className="rigrun-report-content mt-3 text-sm leading-relaxed"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                <MarkdownRenderer
                  content={data.markdown}
                  isStreaming={false}
                  renderBudgetMs={32}
                  citationSources={data.sources}
                  citationDisplayMode="chip"
                />
              </div>
            </details>
          ) : (
            <div ref={reportContentRef} className="rigrun-report-content text-sm leading-relaxed" style={{ color: 'var(--c-text-primary)' }}>
              <MarkdownRenderer
                content={data.markdown}
                isStreaming={false}
                renderBudgetMs={32}
                citationSources={data.sources}
                citationDisplayMode="chip"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Report-specific styles (optimized for reading long documents)
// ---------------------------------------------------------------------------

const reportStyles = `
.rigrun-flagged-claim {
  text-decoration: underline wavy #E0A23C;
  text-underline-offset: 3px;
  cursor: help;
  background: rgba(224, 162, 60, 0.10);
  border-radius: 2px;
}
.rigrun-flagged-flash {
  animation: rigrun-flag-flash 1.4s ease-out;
}
@keyframes rigrun-flag-flash {
  0%, 30% { background: rgba(224, 162, 60, 0.45); }
  100% { background: rgba(224, 162, 60, 0.10); }
}
.rigrun-report-panel .rigrun-report-content .rigrun-markdown-renderer {
  /* Paragraphs — more spacing for readability */
  & p { margin: 0.6em 0; line-height: 1.7; }
  & p:first-child { margin-top: 0; }
  & p:last-child { margin-bottom: 0; }

  /* Headings — clear hierarchy */
  & h1, & h2, & h3, & h4, & h5, & h6 {
    font-weight: 600;
    color: var(--c-text-primary);
    line-height: 1.3;
  }
  & h1 {
    font-size: 1.35em;
    margin: 1.5em 0 0.5em;
    padding-bottom: 0.3em;
    border-bottom: 1px solid var(--c-border);
  }
  & h1:first-child {
    margin-top: 0;
  }
  & h2 {
    font-size: 1.15em;
    margin: 1.2em 0 0.4em;
    color: var(--c-accent);
  }
  & h3 {
    font-size: 1em;
    margin: 1em 0 0.3em;
  }
  & h4 { font-size: 0.95em; margin: 0.8em 0 0.25em; color: var(--c-text-secondary); }

  /* Links */
  & a {
    color: var(--c-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  & a:hover { color: var(--c-accent-hover); }

  /* Inline code */
  & code:not(pre code) {
    background-color: var(--c-bg-secondary);
    border: 1px solid var(--c-bg-hover);
    border-radius: 4px;
    padding: 0.1em 0.35em;
    font-size: 0.85em;
    font-family: 'JetBrains Mono', 'Fira Code', monospace;
    color: var(--c-text-secondary);
  }

  /* Code blocks */
  & pre {
    margin: 0.75em 0;
    border-radius: 8px;
    overflow: hidden;
  }

  /* Lists — better spacing for report reading */
  & ul, & ol {
    margin: 0.5em 0;
    padding-left: 1.5em;
  }
  & ul { list-style-type: disc; }
  & ol { list-style-type: decimal; }
  & li { margin: 0.3em 0; line-height: 1.6; }
  & li > ul, & li > ol { margin: 0.15em 0; }

  /* Blockquotes */
  & blockquote {
    border-left: 3px solid var(--c-accent);
    padding: 0.4em 0 0.4em 1em;
    margin: 0.75em 0;
    color: var(--c-text-secondary);
    background-color: rgba(77, 172, 176, 0.04);
    border-radius: 0 6px 6px 0;
  }

  /* Tables (BB9: keep headers and inline code spans intact; scroll wide tables) */
  & table {
    border-collapse: collapse;
    margin: 0.75em 0;
    width: 100%;
    font-size: 0.875em;
  }
  & th, & td {
    border: 1px solid var(--c-border);
    padding: 0.5em 0.75em;
    text-align: left;
    word-break: normal;
    overflow-wrap: break-word;
  }
  & th {
    background-color: var(--c-bg-secondary);
    font-weight: 600;
    color: var(--c-text-secondary);
    white-space: nowrap;
    overflow-wrap: normal;
  }
  & th code, & td code {
    white-space: nowrap;
  }
  & tr:nth-child(even) td {
    background-color: var(--c-bg-hover);
  }

  /* Horizontal rule — section separator */
  & hr {
    border: none;
    border-top: 1px solid var(--c-border);
    margin: 1.5em 0;
  }

  /* Strong / emphasis */
  & strong { font-weight: 600; color: var(--c-text-primary); }
  & em { font-style: italic; }

  /* Strikethrough */
  & del { text-decoration: line-through; color: var(--c-text-secondary); }

  /* Math blocks */
  & .katex-display {
    margin: 0.75em 0;
    padding: 0.5em;
    background-color: var(--c-bg-hover);
    border-radius: 6px;
    overflow-x: auto;
  }
}
`;
