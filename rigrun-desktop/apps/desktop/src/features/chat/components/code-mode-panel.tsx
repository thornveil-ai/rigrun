// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect } from 'react';
import { useCodeModeStore, type PlanStep } from '@/stores/codeModeStore';
import { useTranslation } from '@/lib/use-translation';
import { useBackendStatus } from '@/hooks/use-backend-status';
import { sandboxTone, sandboxReason } from '@/lib/sandbox-posture';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// CodeModePanel
//
// Renders in the content panel (right side) when code mode is active. Shows:
//   - Current state indicator
//   - Plan steps with status markers
//   - Action buttons (approve/reject/pause/resume/cancel)
//   - Task input when idle
// ---------------------------------------------------------------------------

const STATE_COLORS: Record<string, { bg: string; text: string; label: string }> = {
  // FINISH.md P3-66. 'Unknown' is a real value the backend sends -- see
  // plan.CodeModeState.String()'s default arm. Before this entry existed the
  // lookup below fell through `?? STATE_COLORS.Off` and drew it as "Off",
  // turning "I cannot tell you the state" into "code mode is not running".
  Unknown: { bg: 'rgba(245, 158, 11, 0.1)', text: '#f59e0b', label: 'State unknown' },
  Off: { bg: 'rgba(107, 114, 128, 0.1)', text: 'var(--c-text-tertiary)', label: 'Off' },
  // FINISH.md P0-1650. THIS SAID "Ready", IN ACCENT TEAL, AND IT WAS FALSE ON
  // EVERY MACHINE ON EARTH.
  //
  // `Idle` is a value of the PLAN state machine (plan.CodeModeState). It means
  // no plan is running. It carries no information about whether a model server
  // exists or whether a container can start, and the panel was driven four ways
  // — no engine, no models, no container engine, happy path — and read "Ready"
  // in all four; in the no-engine run it sat three inches from "RigRun is still
  // looking for a model server (42s so far)". Given P0-1631 it was also false
  // in the happy case, because no machine had the image.
  //
  // The label now says what the datum says. The capability question is answered
  // separately and from an OBSERVATION, by the line below the header —
  // /health's sandbox.code_execution block, which reports whether a container
  // has actually run code rather than whether `docker version` answered.
  Idle: { bg: 'rgba(107, 114, 128, 0.1)', text: 'var(--c-text-secondary)', label: 'No plan running' },
  Planning: { bg: 'rgba(245, 158, 11, 0.1)', text: '#f59e0b', label: 'Planning...' },
  Review: { bg: 'rgba(59, 130, 246, 0.1)', text: '#3b82f6', label: 'Review Plan' },
  Executing: { bg: 'rgba(16, 185, 129, 0.1)', text: '#10b981', label: 'Executing' },
  Paused: { bg: 'rgba(245, 158, 11, 0.1)', text: '#f59e0b', label: 'Paused' },
};

const STEP_ICONS: Record<string, { icon: string; color: string }> = {
  Pending: { icon: '[ ]', color: 'var(--c-text-tertiary)' },
  Running: { icon: '[>]', color: '#3b82f6' },
  Complete: { icon: '[x]', color: '#10b981' },
  Failed: { icon: '[!]', color: 'var(--c-danger)' },
  Skipped: { icon: '[-]', color: 'var(--c-text-tertiary)' },
};

const StepItem = React.memo(function StepItem({ step, index }: { step: PlanStep; index: number }) {
  const si = STEP_ICONS[step.status] ?? STEP_ICONS.Pending;
  return (
    <div
      className="rounded-lg px-3 py-2 text-sm"
      style={{
        backgroundColor: step.status === 'Running' ? 'rgba(59, 130, 246, 0.05)' : 'transparent',
        borderLeft: `2px solid ${si.color}`,
      }}
    >
      <div className="flex items-start gap-2">
        <span className="font-mono text-xs shrink-0 mt-0.5" style={{ color: si.color }}>
          {si.icon}
        </span>
        <div className="flex-1 min-w-0">
          <span style={{ color: 'var(--c-text-primary)' }}>
            Step {index + 1}: {step.description}
          </span>
          {step.result && (
            <p className="mt-1 text-xs font-mono break-all" style={{ color: 'var(--c-text-secondary)' }}>
              {step.result.length > 200 ? step.result.slice(0, 200) + '...' : step.result}
            </p>
          )}
          {step.error && (
            <p className="mt-1 text-xs" style={{ color: 'var(--c-danger)' }}>
              {step.error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
});

export const CodeModePanel = React.memo(function CodeModePanel() {
  const state = useCodeModeStore((s) => s.state);
  const summary = useCodeModeStore((s) => s.summary);
  const plan = useCodeModeStore((s) => s.plan);
  const loading = useCodeModeStore((s) => s.loading);
  const error = useCodeModeStore((s) => s.error);

  const approve = useCodeModeStore((s) => s.approve);
  const reject = useCodeModeStore((s) => s.reject);
  const pause = useCodeModeStore((s) => s.pause);
  const resume = useCodeModeStore((s) => s.resume);
  const cancel = useCodeModeStore((s) => s.cancel);
  // `submitTask` is deliberately NOT read here any more. Its one caller is the
  // main composer — see the P0-1080 note where the textarea used to be.

  const { t } = useTranslation('chat');

  // P0-1631/P0-1650. The capability, read from the same /health block every
  // other surface reads, so the three cannot drift (the argument in
  // sandbox-posture.ts's header).
  const { sandbox } = useBackendStatus();

  // -------------------------------------------------------------------------
  // FINISH.md P3-66. `fetchStatus` existed with ZERO production callers: the
  // store's `state` only ever moved when the user pressed a button in this
  // very panel, so opening the panel while the backend was mid-Executing --
  // after a reload, a second window, or a run started before the panel was
  // opened -- showed "Off" over a server that was actively running a plan.
  //
  // This is the panel's mount, which is the moment the question "what is the
  // backend doing?" first has an audience. If the answer comes back
  // Executing, polling picks up from there exactly as it does after Approve.
  // -------------------------------------------------------------------------
  const fetchStatus = useCodeModeStore((s) => s.fetchStatus);
  const startPolling = useCodeModeStore((s) => s.startPolling);
  useEffect(() => {
    let alive = true;
    void fetchStatus().then(() => {
      if (!alive) return;
      if (useCodeModeStore.getState().state === 'Executing') startPolling();
    });
    return () => { alive = false; };
  }, [fetchStatus, startPolling]);

  // Fall through to Unknown, not to Off. A state this component cannot name
  // is not evidence that code mode is off.
  // P3-1833. `loading` leads `state` by a full planning round trip -- the
  // submit is in flight before the server's answer moves the plan state
  // machine. The spinner below and the Idle hint were both taught that; this
  // badge, the THIRD reader of the same signal, was not, so it asserted the
  // plan state while the spinner sixty pixels below asserted the opposite.
  //
  // Only the pre-planning states are overridden. `loading` is also true during
  // Approve and Pause, and mapping those to "Planning" would be this same
  // defect pointed the other way.
  const badgeState =
    loading && (state === 'Idle' || state === 'Off' || state === 'Unknown')
      ? 'Planning'
      : state;
  const stateInfo = STATE_COLORS[badgeState] ?? STATE_COLORS.Unknown;

  return (
    <div className="flex h-full flex-col" style={{ color: 'var(--c-text-primary)' }}>
      {/* Header */}
      <div
        className="flex items-center justify-between border-b px-4 py-3"
        style={{ borderColor: 'var(--c-border)' }}
      >
        <div className="flex items-center gap-2">
          <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" style={{ color: 'var(--c-accent)' }}>
            <path fillRule="evenodd" d="M6.28 5.22a.75.75 0 010 1.06L2.56 10l3.72 3.72a.75.75 0 01-1.06 1.06L.97 10.53a.75.75 0 010-1.06l4.25-4.25a.75.75 0 011.06 0zm7.44 0a.75.75 0 011.06 0l4.25 4.25a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06-1.06L17.44 10l-3.72-3.72a.75.75 0 010-1.06zM11.377 2.011a.75.75 0 01.612.867l-2.5 14.5a.75.75 0 01-1.478-.255l2.5-14.5a.75.75 0 01.866-.612z" clipRule="evenodd" />
          </svg>
          <FeatureTierTag featureId="code-mode" />
          {/*
            P3-1836. The word used to be here too. `CodeModePanel` has exactly
            one render site -- content-panel.tsx -- whose chrome prints
            "Code Mode" 49 px above this row, so two leaf elements read the
            same three syllables. The icon and the status badge carry the
            header on their own; the duplicate word does not.
          */}
        </div>
        <span
          className="rounded-full px-2.5 py-0.5 text-xs font-medium"
          style={{ backgroundColor: stateInfo.bg, color: stateInfo.text }}
        >
          {stateInfo.label}
        </span>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
        {/* Summary.
            P3-1015..1017 counted five simultaneous statements of one state in
            this 380 px panel. One of them goes here: the server's Idle summary
            is the fixed literal "Code mode active. Describe a task to get
            started." (plan/codemode.go:782) — not a measurement, and after
            P0-1080 it is incomplete in the exact place that matters, because
            "get started" names no box and which box is the whole finding. It
            is replaced for Idle only by the line below, which names one. Every
            other state's summary, and `last_error`, still render unchanged. */}
        {state !== 'Idle' && (
          <p className="text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            {summary || 'Code mode is off. Enable it to describe coding tasks.'}
          </p>
        )}

        {/* Error */}
        {error && (
          <div
            className="rounded-lg px-3 py-2 text-xs"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
              color: 'var(--c-danger)',
            }}
          >
            {error}
          </div>
        )}

        {/* ---------------------------------------------------------------
            FINISH.md P0-1080 — THE SECOND COMPOSER USED TO BE HERE.

            A 367 px textarea and a Generate Plan button, 450 px from the 366 px
            main composer. The 2026-09-15 audit's measurement is worth keeping
            attached to the deletion: the disambiguating signals all pointed at
            the OTHER box — it held focus, it had the send arrow the user had
            already used, and it wore the lit `</> Code` badge — while this one
            was "announced only by a 12 px grey label". The auditor typed this
            panel's own suggested example into the badged box; it went to the
            chat, and this panel kept asking for the task it had just been given.

            It is deleted rather than relabelled. Labelling two boxes better
            leaves two boxes. The main composer now calls `submitTask` directly
            (`rich-input-container.tsx`, the P0-1080 block in `handleSend`),
            which is what Build and Research already do, and the placeholder
            that used to live on this textarea moved with the job.

            What stays is what a panel is good at and a composer is not: the
            plan, the steps, and the approve / pause / cancel decisions below.
            -------------------------------------------------------------- */}
        {state === 'Idle' && !loading && (
          <p className="text-sm" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('codeMode.describeInComposer')}
          </p>
        )}

        {/* ---------------------------------------------------------------
            FINISH.md P0-1650 / P0-1631 — WHERE THE CAPABILITY CLAIM MOVED TO.
            The badge above states the PLAN state and nothing else. This states
            whether code can actually run, and it is the server's own sentence,
            rendered verbatim: /health's sandbox.code_execution.reason is
            written to state a fact, to name no terminal and no website
            (P0-194), and to distinguish "this machine cannot run containers"
            from "RigRun is preparing the container" — which is true for about
            91 seconds, exactly once per machine.

            Nothing renders when the capability has been observed working. A
            line that is present in every state is a line people stop reading
            (P3-215), and there is no useful sentence for "it works".
            -------------------------------------------------------------- */}
        {sandboxTone(sandbox) !== 'isolated' && sandboxReason(sandbox) && (
          <p
            className="text-xs"
            data-testid="code-mode-execution-posture"
            data-code-execution={sandbox?.codeExecution?.status ?? 'not-reported'}
            style={{ color: 'var(--c-text-tertiary)' }}
          >
            {sandboxReason(sandbox)}
          </p>
        )}

        {/* Planning spinner. `loading` is in the condition because the submit
            is in flight for a whole planning round trip before the server's
            answer moves `state` to Planning — without it this panel sits on
            "Ready" for up to the full planning budget with nothing moving,
            which is the contradictory-state class P3-1015..1017 filed. */}
        {(state === 'Planning' || loading) && (
          <div className="flex items-center gap-2 py-4 justify-center">
            <div
              className="h-5 w-5 rounded-full border-2 border-t-transparent animate-spin"
              style={{ borderColor: 'var(--c-accent)', borderTopColor: 'transparent' }}
            />
            <span className="text-sm" style={{ color: 'var(--c-text-secondary)' }}>
              Generating plan...
            </span>
          </div>
        )}

        {/* Plan display (Review, Executing, Paused states) */}
        {plan && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
                Plan: {plan.description}
              </span>
              <span className="text-xs font-mono" style={{ color: 'var(--c-text-tertiary)' }}>
                {plan.progress}{plan.duration ? ` (${plan.duration})` : ''}
              </span>
            </div>
            <div className="space-y-1">
              {plan.steps.map((step, i) => (
                <StepItem key={step.id} step={step} index={i} />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Action buttons */}
      <div
        className="flex items-center gap-2 border-t px-4 py-3"
        style={{ borderColor: 'var(--c-border)' }}
      >
        {state === 'Review' && (
          <>
            <button
              type="button"
              className="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-success)', color: 'var(--c-bg-primary)' }}
              onClick={approve}
              disabled={loading}
            >
              Approve
            </button>
            <button
              type="button"
              className="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
              onClick={reject}
              disabled={loading}
            >
              Reject
            </button>
          </>
        )}
        {state === 'Executing' && (
          <>
            <button
              type="button"
              className="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-warning)', color: 'var(--c-bg-primary)' }}
              onClick={pause}
              disabled={loading}
            >
              Pause
            </button>
            <button
              type="button"
              className="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-danger)', color: 'var(--c-bg-primary)' }}
              onClick={cancel}
              disabled={loading}
            >
              Cancel
            </button>
          </>
        )}
        {state === 'Paused' && (
          <>
            <button
              type="button"
              className="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-success)', color: 'var(--c-bg-primary)' }}
              onClick={resume}
              disabled={loading}
            >
              Resume
            </button>
            <button
              type="button"
              className="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-danger)', color: 'var(--c-bg-primary)' }}
              onClick={cancel}
              disabled={loading}
            >
              Cancel
            </button>
          </>
        )}
        {/* P3-1017. The Idle arm used to read "Enter a task above." from the
            bottom of the panel, 550 px below the textarea it referred to. That
            textarea is gone and the box it now refers to is BELOW, not above,
            so the sentence is said once, in the body, where the eye already is
            — not twice, in two directions. */}
        {(state === 'Off' || state === 'Planning') && plan === null && (
          <p className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
            {state === 'Off' ? 'Enable code mode to get started.' : 'Waiting for plan...'}
          </p>
        )}
      </div>
    </div>
  );
});
