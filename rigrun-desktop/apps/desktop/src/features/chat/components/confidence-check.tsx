// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo, useState } from 'react';

import { apiFetch, getBackendUrl } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import { useConversationStore } from '@/stores/conversationStore';
import { useModelStore } from '@/stores/modelStore';

// ---------------------------------------------------------------------------
// ConfidenceCheck — P1-5.
//
// The go-server package internal/confidence runs an eight-signal hallucination
// analysis. Until now nothing called it outside an offline benchmark binary.
// This is the surface: a per-answer "Check answer" action that drives
// POST /v1/chat/confidence and shows the verdict.
//
// WHY A BUTTON AND NOT AN AUTOMATIC BADGE.
//
// One analysis costs four to five extra model round trips and measured 15-90
// seconds against a local gemma4:e4b. Running it on every reply would make
// chat unusable. The user asks for it on the answer they doubt.
//
// WHAT THE VERDICT MEANS, AND WHAT IT DOES NOT.
//
// Measured on 40 labelled cases with no ground-truth reference (the production
// condition): AUROC 0.954, and the pass/flag verdict is right 90% of the time
// (18/20 correct answers passed, 18/20 hallucinations flagged, 2 hallucinations
// wrongly passed). So the VERDICT is worth showing.
//
// The raw percentage is NOT calibrated as a probability of correctness --
// hallucinations average 0.53 and correct answers 0.89, so a bare "53%" reads
// as "even odds" when it actually means "probably wrong". That is why the
// verdict is the headline and the number is tucked into the detail panel, and
// why the passing state says "No issues found" rather than anything that
// sounds like a guarantee.
// ---------------------------------------------------------------------------

interface ConfidenceSignal {
  name: string;
  value: number;
  weight: number;
}

/**
 * Which of the fusion's mechanisms moved the score, as reported by the
 * function that applied them.
 *
 * PARITY 9.2. "Why?" used to list every signal's value and weight and leave
 * the reader to work out which one mattered. They cannot: the fusion is not a
 * weighted average. The lowest signal heavy enough to count is blended in at a
 * fixed share, and one below the veto threshold caps the result outright --
 * neither is visible in a column of percentages, and a reader doing the
 * weighted average by hand gets a different number from the one on screen.
 *
 * Every threshold arrives with the verdict rather than being restated here,
 * because a second copy of 0.15 / 0.25 / 0.40 in this file is the
 * two-spellings-of-one-contract defect this codebase keeps filing.
 */
interface ScoreShaping {
  weighted_average: number;
  /** The lowest signal heavy enough to pull the score down. */
  limiting_signal?: string;
  limiting_value?: number;
  /** A signal so low it capped the verdict outright. */
  veto_signal?: string;
  /** The ensemble disagreed with itself and the score was penalised. */
  disagreement: boolean;
  min_significant_weight: number;
  veto_threshold: number;
  veto_ceiling: number;
  min_pull_share: number;
}

interface ConfidenceResponse {
  overall: number;
  action: string;
  explanation: string;
  signals: ConfidenceSignal[];
  signals_used: number;
  /** How many signals this configuration asked for. P3-103. */
  signals_attempted?: number;
  domain?: string;
  model?: string;
  duration_ms: number;
  /** PARITY 9.2. Absent from a backend older than this field. */
  shaping?: ScoreShaping;
}

type Verdict = {
  label: string;
  hint: string;
  color: string;
};

/**
 * Map the module's ActionDecision onto user-facing wording.
 *
 * "pass" deliberately reads as "No issues found", not "Verified" or "High
 * confidence": the checker missed 2 of 20 hallucinations in benchmarking, so
 * the absence of a finding is not a correctness guarantee.
 */
const VERDICTS: Record<string, Verdict> = {
  pass: {
    label: 'No issues',
    hint: 'The checker did not find a problem. That is not a guarantee of correctness.',
    color: 'var(--c-tier-local, #4DACB0)',
  },
  caveat: {
    label: 'Some uncertainty',
    hint: 'The checker found weak or conflicting support for parts of this answer.',
    color: 'var(--c-security-consentAmber, #d69e2e)',
  },
  verify: {
    label: 'Worth verifying',
    hint: 'The checker found enough doubt that you should confirm this independently.',
    color: 'var(--c-security-consentAmber, #d69e2e)',
  },
  refuse: {
    label: 'Likely unreliable',
    hint: 'The checker found strong signs this answer is wrong.',
    color: 'var(--c-danger, #ef4444)',
  },
};

function messageText(content: unknown): string {
  const c = content as { type?: string; text?: string } | null | undefined;
  if (c && c.type === 'text' && typeof c.text === 'string') return c.text;
  return '';
}

/**
 * The text this check must actually judge.
 *
 * FINISH.md P3-104 -- THE MOST DANGEROUS FALSE POSITIVE AVAILABLE IN THIS
 * SURFACE. A completed research turn's VISIBLE text is a navigation stub:
 *
 *     "I completed my research on … and found 28 sources across 56 search
 *      queries in 11m 02s. Click the report panel on the right to read the
 *      full analysis."
 *
 * The 1,982-word report lives in `metadata.research.reportMarkdown` and was
 * never passed. Had the request succeeded it would almost certainly have
 * returned "No issues found" on a sentence containing NO FACTUAL CLAIMS, and a
 * user would reasonably read that badge as "the research checked out". It is
 * offered on exactly the answers most worth checking.
 *
 * `useSendMessage.llmContentForMessage` already does this for the FOLLOW-UP
 * TURN, for the same reason and with the same field -- the knowledge existed
 * one layer away and this component never got it. Same shape, so the checker
 * judges the same bytes the model would be asked to reason over.
 *
 * The stub is kept as a preamble rather than discarded: it carries the source
 * count and the duration, which are claims about the run and are fair game.
 */
function judgeableResponse(message: unknown): string {
  const m = message as
    | { content?: unknown; metadata?: Record<string, unknown> | null }
    | undefined;
  const base = messageText(m?.content);
  const research = m?.metadata?.research as { reportMarkdown?: unknown; title?: unknown } | undefined;
  const report = research?.reportMarkdown;
  if (typeof report !== 'string' || report.trim() === '') return base;
  const title = typeof research?.title === 'string' && research.title ? `: ${research.title}` : '';
  return `${base}\n\n[Full research report${title}]\n\n${report}`;
}

/**
 * Weaken the verdict's wording when most of the ensemble did not run.
 *
 * FINISH.md P3-103. A live run produced "No issues found · 100%" from ONE
 * signal out of eight, at weight 0.10 -- expanding "Why?" said so plainly
 * (`Score 100% from 1 signal`, `logprob entropy: 100% (weight 0.10)`) while
 * the badge said the same words it says for a full eight-signal pass.
 *
 * The warrant printed at the top of this file -- "AUROC 0.954, and the
 * pass/flag verdict is right 90% of the time" -- was measured on the
 * ENSEMBLE. It does not transfer to a run where seven of eight signals
 * failed, and 100% from a single entropy reading is the most overconfident
 * value the surface can display.
 *
 * WHAT THIS DOES AND DOES NOT DO. It does not invent a different verdict:
 * the fusion's decision is the server's to make. It changes what the badge
 * CLAIMS -- from a finding about the answer to a finding about a partial
 * check -- and it moves the coverage out of the collapsed detail panel and
 * onto the line the user actually reads. A `pass` on one signal is not
 * "No issues found"; it is "No issues found in the checks that ran".
 *
 * The threshold is ANY shortfall rather than a tuned fraction: there is no
 * measurement saying which fraction restores the warrant, and inventing one
 * would be the same mistake one level up.
 */
function degradeForMissingSignals(
  verdict: Verdict,
  result: { signals_used: number; signals_attempted?: number },
): Verdict {
  const attempted = result.signals_attempted ?? 0;
  // A backend older than P3-103 sends no denominator. Absent is not the same
  // as complete, but it is also not evidence of a shortfall -- so the wording
  // is left alone rather than weakened on a guess.
  if (attempted <= 0 || result.signals_used >= attempted) return verdict;
  return {
    ...verdict,
    // The LABEL is left alone (owner, 2026-09-23): the chip is a glance, not a
    // sentence. The shortfall is still stated -- as the compact `used/attempted`
    // marker beside the chip, in this hint, in the detail panel, and in the
    // announcement. What P3-103 forbids is a partial pass that is
    // INDISTINGUISHABLE from a full one, and it still is not.
    hint:
      `${verdict.hint} Only ${result.signals_used} of ${attempted} checks produced a result, ` +
      'so this verdict rests on less than the analysis it is named after.',
  };
}

/**
 * The one or two sentences that answer "Why?".
 *
 * Ordered by how much each mechanism moved the number, strongest first, so a
 * reader who stops after one line has read the thing that decided the verdict.
 * A veto outranks a limiting signal, which outranks a disagreement penalty,
 * which outranks "nothing in particular -- this is the weighted average".
 *
 * Percentages are formatted from the values the server sent, including its
 * thresholds, so this text cannot describe a rule the fusion does not apply.
 */
function WhatDecided({ shaping }: { shaping: ScoreShaping }) {
  const { t } = useTranslation('chat');
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const lines: string[] = [];

  // TRANSLATED, although the gate could not have made me.
  //
  // These sentences are built in a local array and rendered through a map, and
  // i18n-gate sees neither: its JSX detector reads literals in markup and its
  // const-into-JSX half follows a `const` into an element. Both counts were
  // unchanged by this component when the strings were plain template literals
  // -- the gate's own notice says as much about the Go half ("a message
  // reached through a helper ... is not counted"), and the same blind spot
  // exists here.
  //
  // A gate that cannot see a defect is not permission to ship it. The rest of
  // this file is recorded debt that predates this row; new English is not.
  if (shaping.veto_signal) {
    lines.push(
      t('confidence.why.veto', {
        signal: formatSignalName(shaping.veto_signal),
        threshold: pct(shaping.veto_threshold),
        ceiling: pct(shaping.veto_ceiling),
      }),
    );
  } else if (shaping.limiting_signal && shaping.limiting_value !== undefined) {
    lines.push(
      t('confidence.why.limiting', {
        signal: formatSignalName(shaping.limiting_signal),
        value: pct(shaping.limiting_value),
        share: pct(shaping.min_pull_share),
        average: pct(shaping.weighted_average),
      }),
    );
  } else {
    lines.push(t('confidence.why.noneDecisive', { average: pct(shaping.weighted_average) }));
  }

  if (shaping.disagreement) {
    lines.push(t('confidence.why.disagreement'));
  }

  return (
    <div className="flex flex-col gap-1" data-testid="confidence-what-decided">
      {lines.map((l) => (
        <span key={l}>{l}</span>
      ))}
    </div>
  );
}

function formatSignalName(name: string): string {
  return name.replace(/_/g, ' ');
}

/**
 * P3-108. The two strings the live region shares with the visible text.
 *
 * They are translation KEYS rather than module constants on purpose. Lifting
 * a JSX literal into a `const` would drop this file's hardcoded-string count
 * without translating anything -- the gate's number improves and the user
 * still gets English. Reading both surfaces from one `t()` call also means
 * the spoken account and the painted account cannot drift, which is the
 * second-implementation defect this component's neighbours keep filing.
 */
const CHECKING_KEY = 'confidence.checking';
const COULD_NOT_CHECK_KEY = 'confidence.couldNotCheck';

interface ConfidenceCheckProps {
  /** The assistant message being checked. */
  messageId: string;
  /** Model that produced the answer; used as the judge model by default. */
  model?: string | null;
  /** Conversation the message belongs to, for multi-turn trajectory. */
  conversationId?: string;
}

export const ConfidenceCheck = React.memo(function ConfidenceCheck({
  messageId,
  model,
  conversationId,
}: ConfidenceCheckProps) {
  const messages = useConversationStore((s) => s.messages);
  const servedModel = useModelStore((s) => s.servedModel);
  // P3-103. Only the coverage line below is translated; the rest of this
  // component's copy is recorded i18n debt that predates this row and is
  // not this lane's to move.
  const { t } = useTranslation('chat');
  const [state, setState] = useState<'idle' | 'checking' | 'done' | 'error'>('idle');
  const [result, setResult] = useState<ConfidenceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  // The analysis needs the question that produced the answer. Walk back from
  // this message to the most recent user turn.
  const { query, response } = useMemo(() => {
    const idx = messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return { query: '', response: '' };
    let q = '';
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        q = messageText(messages[i].content);
        break;
      }
    }
    // P3-104: the REPORT, not the "click the panel on the right" stub.
    return { query: q, response: judgeableResponse(messages[idx]) };
  }, [messages, messageId]);

  /**
   * The model the checker judges with.
   *
   * P3-104, second half. A research assistant message carries no `model`, so
   * this component sent `model: ""`, the handler answered 400, and the user saw
   * "Could not check this answer -- Bad request. Please check your input and
   * try again. · Retry". The user supplied no input, and Retry could never
   * succeed, because nothing about the message would ever change.
   *
   * The app knows a model: the one the backend is serving. Falling back to it
   * is not a guess -- `confidenceJudgeModel` on the server already falls back
   * to RIGRUN_CONFIDENCE_MODEL, so this is the same idea one layer earlier,
   * and it is why the empty string must not be sent as though it were a
   * choice. If BOTH are absent the check genuinely cannot run, and the rule
   * below is that it is not offered.
   */
  const judgeModel = (model ?? '').trim() || (servedModel ?? '').trim();

  const runCheck = useCallback(async () => {
    setState('checking');
    setError(null);
    try {
      const res = await apiFetch<ConfidenceResponse>('/v1/chat/confidence', {
        method: 'POST',
        baseUrl: getBackendUrl(),
        // A full analysis is several sequential model calls; the default
        // request timeout is far too short for it.
        timeoutMs: 180_000,
        body: JSON.stringify({
          conversation_id: conversationId ?? '',
          query,
          response,
          model: judgeModel,
        }),
      });
      // FINISH.md P0-294. apiFetch, called with a type argument, is a cast --
      // spelled without the angle bracket because ratchet-gate counts it and a
      // comment about the class is not an instance of it. The
      // panel maps `result.signals` DURING RENDER -- so a response without
      // that array is a TypeError out of a render pass rather than a failed
      // check. The state this component already has for "it did not run" is
      // the honest destination for a body it cannot read.
      setResult({
        ...res,
        signals: Array.isArray(res?.signals) ? res.signals : [],
        signals_used: typeof res?.signals_used === 'number' ? res.signals_used : 0,
        overall: typeof res?.overall === 'number' ? res.overall : 0,
        action: typeof res?.action === 'string' ? res.action : '',
        explanation: typeof res?.explanation === 'string' ? res.explanation : '',
      });
      setState('done');
    } catch (err) {
      // No fallback score. If the analysis did not run, the user is told that
      // it did not run.
      setError(err instanceof Error ? err.message : String(err));
      setState('error');
    }
  }, [conversationId, query, response, judgeModel]);

  // Nothing to check: no answer text, or no question to check it against.
  if (!response || !query) return null;
  // P3-104: NOT OFFERED WHERE IT CANNOT RUN. With no judge model the handler
  // answers 400 on every attempt, so the button would be a control that is
  // permanently broken behind a Retry that can never succeed -- the user
  // supplied no input and nothing about the message will ever change. A
  // missing control is better than one that always fails: there is nothing
  // for the user to do about it and nothing to misread.
  if (!judgeModel) return null;

  const baseVerdict = result
    ? (VERDICTS[result.action] ?? {
        label: result.action,
        hint: '',
        color: 'var(--c-text-secondary)',
      })
    : null;
  const verdict = result && baseVerdict ? degradeForMissingSignals(baseVerdict, result) : null;
  const attempted = result?.signals_attempted ?? 0;
  const partial = !!result && attempted > result.signals_used;

  // -------------------------------------------------------------------------
  // FINISH.md P3-108 — the verdict is announced, not just painted.
  // -------------------------------------------------------------------------
  //
  // This component had no `aria-live` region and no `role="status"` anywhere.
  // Its states are four structurally different trees, and clicking "Check
  // answer" replaces the button with a coloured span IN PLACE — so a screen
  // reader user pressed the control and, as far as their screen reader was
  // concerned, nothing ever happened, through a check whose own copy says it
  // "can take a minute". The pattern already exists next door in
  // `agentic-progress.tsx` and `streaming-phase-indicator.tsx`; it simply was
  // not applied here.
  //
  // WHY IT IS A SIBLING AND NOT AN ATTRIBUTE ON THE BRANCH. A live region has
  // to be in the document BEFORE its text changes, or an assistive technology
  // has nothing to observe changing. Putting `aria-live` on each branch would
  // insert a NEW region per state, which is the unreliable case. This one is
  // the fragment's first child in every state, so React keeps the same node
  // across all four.
  //
  // THE TEXT IS THE COMPONENT'S OWN. Nothing new is written here: the
  // announcement is assembled from the strings already on screen, so the
  // spoken account and the visible account cannot drift — and the i18n
  // baseline for this file does not move.
  const announcement = (() => {
    if (state === 'checking') return t(CHECKING_KEY);
    if (state === 'error') return `${t(COULD_NOT_CHECK_KEY)}${error ? `: ${error}` : ''}`;
    if (state === 'done' && verdict) {
      // The chip shed its clause; the announcement must not, or the spoken
      // account becomes MORE confident than the painted one -- P3-108 the
      // wrong way round.
      return partial
        ? `${verdict.label} \u2014 ${t('confidence.checksRan', { used: result.signals_used, attempted })}`
        : verdict.label;
    }
    return '';
  })();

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

  if (state === 'idle') {
    return (
      <>
        {live}
        {/* Owner, 2026-09-23: the same 24px square as Copy, the thumbs and
            Regenerate, so the toolbar reads as one row of controls. The
            accessible name stays the full phrase -- the icon is the only
            thing that got shorter. */}
        <button
          type="button"
          onClick={runCheck}
          className="btn-press flex h-6 w-6 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-0 hover:opacity-80"
          style={{ color: 'var(--c-text-secondary)' }}
          aria-label={t('confidence.checkAnswer')}
          title={t('confidence.checkAnswerTitle')}
        >
          {/* shield with a tick */}
          <svg
            className="h-3 w-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </button>
      </>
    );
  }

  if (state === 'checking') {
    return (
      <>
        {live}
        <span
          className="mt-1 inline-flex items-center gap-1 text-[11px]"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {t(CHECKING_KEY)}
        </span>
      </>
    );
  }

  if (state === 'error') {
    return (
      <>
        {live}
        <span
          className="mt-1 inline-flex flex-wrap items-center gap-2 text-[11px]"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          <span style={{ color: 'var(--c-danger, #ef4444)' }}>{t(COULD_NOT_CHECK_KEY)}</span>
          <span title={error ?? undefined}>{error}</span>
          <button
            type="button"
            onClick={runCheck}
            className="underline hover:opacity-80"
          >
            Retry
          </button>
        </span>
      </>
    );
  }

  if (!result || !verdict) return null;

  return (
    <>
    {live}
    <div className="mt-1 flex flex-col gap-1 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="inline-flex rounded-full px-2 py-0.5 font-medium"
          style={{
            backgroundColor: `color-mix(in srgb, ${verdict.color} 15%, transparent)`,
            color: verdict.color,
          }}
          title={verdict.hint}
        >
          {verdict.label}
        </span>
        {partial && (
          <span
            className="tabular-nums"
            style={{ opacity: 0.7 }}
            title={t('confidence.checksRan', { used: result.signals_used, attempted })}
          >
            {result.signals_used}/{attempted}
          </span>
        )}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="underline hover:opacity-80"
          aria-expanded={expanded}
        >
          {expanded ? 'Hide detail' : 'Why?'}
        </button>
      </div>

      {expanded && (
        <div
          className="flex flex-col gap-1 rounded-md p-2"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-text-secondary) 8%, transparent)',
          }}
        >
          <span>{result.explanation}</span>
          {partial && (
            <span>
              {t('confidence.checksRan', { used: result.signals_used, attempted })}
              {' \u2014 '}
              this verdict rests on less than the analysis it is named after.
            </span>
          )}
          <span className="tabular-nums">
            Score {(result.overall * 100).toFixed(0)}% from {result.signals_used}{' '}
            {result.signals_used === 1 ? 'signal' : 'signals'}
            {result.model ? ` · judged by ${result.model}` : ''}
          </span>
          {/* Only signals that were actually computed appear. A signal the
              backend could not measure is omitted rather than shown as a
              neutral value. */}
          <ul className="flex flex-col gap-0.5">
            {result.signals.map((s) => (
              <li key={s.name} className="tabular-nums">
                {formatSignalName(s.name)}: {(s.value * 100).toFixed(0)}%{' '}
                <span style={{ opacity: 0.7 }}>(weight {s.weight.toFixed(2)})</span>
              </li>
            ))}
          </ul>
          {/* The control is labelled "Why?" and, until now, answered a
              different question: it explained the SCORE while the thing the
              user clicked to find out was why some checks did not run.

              The identity of a missing signal is not available here -- the
              backend omits what it could not measure rather than sending it
              with a neutral value, which is the right call and does mean
              this surface cannot name it. Saying so is the answer; leaving
              the question hanging under a button that promises one is not. */}
          {partial && (
            <span style={{ opacity: 0.75 }}>
              {t('chat:confidence.missingChecks', {
                count: attempted - result.signals_used,
              })}
            </span>
          )}
          {/* PARITY 9.2 -- the answer to the question the button asks.
              Rendered from what the SERVER said shaped the score, never
              recomputed here: the fusion is the server's rule, and a client
              that re-derives it is a second implementation that will drift
              (P3-22's reasoning, applied to arithmetic instead of to state).

              Absent on a backend older than this field. Nothing is guessed in
              that case and nothing is claimed -- the panel simply goes back to
              what it showed before. */}
          {result.shaping && <WhatDecided shaping={result.shaping} />}
          <span style={{ opacity: 0.75 }}>
            The score ranks answers well but is not a calibrated probability of
            correctness. Treat the verdict, not the number, as the signal.
          </span>
        </div>
      )}
    </div>
    </>
  );
});
