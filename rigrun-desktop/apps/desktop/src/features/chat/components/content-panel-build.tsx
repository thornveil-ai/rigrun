// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { BuildActivity } from './build-activity';
import { BuildWorkbench } from './build-workbench';
import { BuildPlanReview } from './build-plan-review';
import {
  getBuild,
  formatDuration,
  type GeneratedFile,
  type Plan,
  type Acceptance,
  type QAPass,
  type StoredBuild,
  type SuiteState,
  type TaskResult,
  continueBuild,
} from '@/features/orchestrator/api';
import { useContentPanelStore } from '@/stores/contentPanelStore';

/**
 * The id the panel carries while the architect's plan is still a draft.
 *
 * A plan under review has no run behind it — `approveAndRun` is what mints the
 * id — so there is nothing to fetch and nothing to link a message to. Rather
 * than give the review its own surface (which is what made planning look like
 * a different feature from running), the panel takes this sentinel and renders
 * the editable plan in the same place the finished one will appear.
 */
export const DRAFT_BUILD_ID = 'draft';

// ---------------------------------------------------------------------------
// ContentPanelBuild
//
// Everything is a closed row until asked for. A finished build holds more than
// anyone reads at once — per-criterion reasoning, whole files, every exchange
// between the models — and showing it all at once is how the panel turned into
// a wall. Closed rows make the shape of the run readable in one glance, and the
// detail is one click deep.
//
// Labels stay short. A row that says "Activity" needs no sentence explaining
// that activity is what is inside it.
// ---------------------------------------------------------------------------

const ACCENT = 'var(--c-accent, #4DACB0)';
const WARN = '#D9A441';
const DANGER = '#C85050';

function Chevron({ open }: { open: boolean }) {
  return (
    <span
      className="shrink-0 text-[9px] transition-transform"
      style={{
        color: 'var(--c-text-tertiary, #5A6E72)',
        transform: open ? 'rotate(90deg)' : 'none',
      }}
      aria-hidden
    >
      ▶
    </span>
  );
}

/** A closed row that opens. The only structural element in this panel. */
function Row({
  label,
  meta,
  badge,
  defaultOpen = false,
  children,
}: {
  label: React.ReactNode;
  meta?: React.ReactNode;
  badge?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{ borderTop: '1px solid var(--c-border)' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 py-2 text-left"
      >
        <Chevron open={open} />
        {badge}
        <span className="min-w-0 flex-1 truncate text-xs" style={{ color: 'var(--c-text-primary)' }}>
          {label}
        </span>
        {meta && (
          <span className="shrink-0 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {meta}
          </span>
        )}
      </button>
      {open && <div className="pb-3 pl-4">{children}</div>}
    </div>
  );
}

// The badge is the whole claim, so it distinguishes the three gates that can
// have judged a task: a compiler, independently written tests, and the models.
// TESTED is the strong one — those tests were written by something that never
// saw this code — and it is also the one that most often did not run, because
// the spec file itself failed to build. Collapsing that into the same green as
// a genuinely executed task is how weak evidence gets read as strong.
function StatusBadge({
  status,
  compiled,
  specTested,
}: {
  status: string;
  compiled?: boolean;
  specTested?: boolean;
}) {
  const [label, color] =
    status === 'verified' && compiled === true && specTested === true
      ? ['BUILDS + TESTED + REVIEWED', ACCENT]
      : status === 'verified' && compiled === true
        ? ['BUILDS + REVIEWED', WARN]
        : status === 'verified'
          ? ['REVIEWED ONLY', 'var(--c-text-secondary)']
          : status === 'unverified'
            ? ['UNVERIFIED', WARN]
            : ['FAILED', DANGER];
  return (
    <span
      className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wide"
      style={{ backgroundColor: 'var(--c-bg-hover)', color }}
    >
      {label}
    </span>
  );
}

/**
 * The assembled project's own verdict.
 *
 * Deliberately not a task badge. Every task badge is a claim about that task
 * against the project as it stood when it ran, and the failure this catches is
 * the one none of them can see: a later task breaking an earlier one, after the
 * earlier one's badge is already green. So it is reported once, at run level,
 * next to the counts it qualifies.
 */
function SuiteRow({ suite }: { suite: SuiteState }) {
  const regressed = suite.regressions ?? [];
  const [label, color] = !suite.ran
    ? ['PROJECT SUITE NOT RUN', 'var(--c-text-secondary)']
    : suite.ok
      ? ['PROJECT SUITE GREEN', ACCENT]
      : regressed.length > 0
        ? [`REGRESSION IN ${regressed.join(', ')}`, DANGER]
        : ['PROJECT SUITE RED', DANGER];

  return (
    <Row
      badge={
        <span
          className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wide"
          style={{ backgroundColor: 'var(--c-bg-hover)', color }}
        >
          {label}
        </span>
      }
      label="Whole project"
      meta={suite.command}
    >
      <p className="mb-2 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
        {suite.ran
          ? 'Every task above was reviewed against the project as it stood when that task ran. This is the only check that ran against all of it at once.'
          : "No toolchain could run the project's tests, so nothing judged the assembled result. This is unknown, not passing."}
      </p>
      {suite.output && (
        <pre
          className="max-h-96 overflow-auto rounded p-2 font-mono text-[11px]"
          style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
        >
          {suite.output}
        </pre>
      )}
    </Row>
  );
}

/** Whether the build is still going to produce a QA answer. */
function qaStillOwed(state?: QAPass['state']): boolean {
  return state === 'pending' || state === 'running';
}

/**
 * Did anybody look at the screens.
 *
 * FINISH.md P4-1. The last gate, and the only one that judges what a user
 * touches — a build can compile, pass its suite and meet every acceptance
 * criterion while shipping a control that renders perfectly and does nothing.
 *
 * Rendered for every finished build, including when the answer is "it could
 * not run". A row that appears only on success would make the two situations
 * that need distinguishing — reviewed and clean, versus never reviewed — look
 * identical, which is the same defect the QA pass itself exists to stop
 * producing.
 */
function QAPassRow({ qa }: { qa: QAPass }) {
  const [label, color] =
    qa.state === 'ran'
      ? ['INTERFACE REVIEWED', ACCENT]
      : qa.state === 'running'
        ? ['INTERFACE REVIEW RUNNING', WARN]
        : qa.state === 'pending'
          ? ['INTERFACE REVIEW QUEUED', WARN]
          : qa.state === 'failed'
            ? ['INTERFACE REVIEW FAILED', DANGER]
            : ['INTERFACE NOT REVIEWED', 'var(--c-text-secondary)'];

  const failedPhase = (qa.phases ?? []).find((p) => p.done && !p.ok);

  return (
    <Row
      badge={
        <span
          className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wide"
          style={{ backgroundColor: 'var(--c-bg-hover)', color }}
        >
          {label}
        </span>
      }
      label="Interface"
      meta={qa.run_id}
      defaultOpen={qa.state === 'failed'}
    >
      <p className="mb-2 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
        {qa.ran
          ? 'Every screen was photographed in both themes at two widths, every control was clicked, and the local models read the result. This is the only check here that judged what a person sees.'
          : (qa.skipped ??
            'No reason was recorded, which should not be possible — treat this as unreviewed.')}
      </p>
      {failedPhase?.output && (
        <pre
          className="mb-2 max-h-64 overflow-auto rounded p-2 font-mono text-[11px]"
          style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
        >
          {failedPhase.output}
        </pre>
      )}
      {qa.report && (
        <pre
          className="max-h-96 overflow-auto whitespace-pre-wrap rounded p-2 text-[11px]"
          style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
        >
          {qa.report}
        </pre>
      )}
    </Row>
  );
}

/**
 * Did the finished thing do what was asked.
 *
 * Rendered above the tasks, not below them, because it is the only answer here
 * that is not downstream of the plan — every badge underneath grades work
 * against criteria the architect wrote, and this grades the result against the
 * request. A run can be entirely green below and wrong here.
 */
function AcceptanceRow({ acceptance }: { acceptance: Acceptance }) {
  // A failure where nothing else failed stays RED. It is not softened to a
  // warning and it is not collapsed into the pass state: this gate exists to put
  // a red badge over software nobody asked for, and a run that quietly downgrades
  // its only dissenting check has no dissenting check.
  //
  // What it gets instead is the reason, at the top, where it is read. Measured
  // across the run series: every time acceptance failed alone, the acceptance
  // test had misused the API and the project was correct. Four times, and each
  // one cost a manual read of the test to find out.
  const failedAlone = acceptance.ran && !acceptance.ok && acceptance.only_gate_failed === true;

  const [label, color] = !acceptance.ran
    ? ['GOAL NOT CHECKED', 'var(--c-text-secondary)']
    : acceptance.ok
      ? ['DOES WHAT WAS ASKED', ACCENT]
      : ['DOES NOT DO WHAT WAS ASKED', DANGER];

  return (
    <Row
      badge={
        <span
          className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold tracking-wide"
          style={{ backgroundColor: 'var(--c-bg-hover)', color }}
        >
          {label}
        </span>
      }
      label="Against the original request"
      meta={acceptance.command}
      defaultOpen={acceptance.ran && !acceptance.ok}
    >
      {failedAlone && (
        <div
          className="mb-2 rounded border-l-2 p-2 text-[11px]"
          style={{
            borderColor: WARN,
            backgroundColor: 'var(--c-bg-hover)',
            color: 'var(--c-text-primary)',
          }}
        >
          <span className="font-semibold" style={{ color: WARN }}>
            This is the only check that failed.
          </span>{' '}
          Every task verified, the blind specification tests passed, and the assembled
          project&rsquo;s own suite is green. When that has happened before, the acceptance
          test was calling the API wrongly rather than the project being wrong &mdash; read the
          test below before treating this as a defect.
        </div>
      )}
      <p className="mb-2 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
        {acceptance.ran
          ? 'One end-to-end test, written from your words rather than from the plan, run against the finished project. Every other check on this page grades the work against criteria the architect wrote.'
          : acceptance.skipped}
      </p>
      {acceptance.test && (
        <Row label="The test it wrote" meta="read this if the result surprises you">
          <pre
            className="max-h-96 overflow-auto rounded p-2 font-mono text-[11px]"
            style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
          >
            {acceptance.test}
          </pre>
        </Row>
      )}
      {acceptance.output && (
        <pre
          className="mt-2 max-h-96 overflow-auto rounded p-2 font-mono text-[11px]"
          style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
        >
          {acceptance.output}
        </pre>
      )}
    </Row>
  );
}

function FileRow({ file }: { file: GeneratedFile }) {
  return (
    <Row label={<span className="font-mono">{file.path}</span>} meta={`${file.lines} lines`}>
      <pre
        className="max-h-96 overflow-auto rounded p-2 font-mono text-[11px]"
        style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
      >
        {file.content}
      </pre>
    </Row>
  );
}

function TaskSection({ result }: { result: TaskResult }) {
  const last = result.attempts[result.attempts.length - 1];
  // Every list here is defended, because Go marshals a nil slice as null
  // rather than [].
  //
  // A task whose findings were all refuted produced "attacks": null, and
  // `last.attacks.attacks.length` took the whole panel down mid-run with
  // "Cannot read properties of null". The server should not send null for a
  // list and no longer does — but a viewer that a backend can crash by omitting
  // a field is the wrong shape regardless of who is at fault.
  const criteria = last?.verdict?.criteria ?? [];
  const attacks = last?.attacks?.attacks ?? [];
  const met = criteria.filter((c) => c.met).length;
  const total = criteria.length;

  return (
    <Row
      badge={
        <StatusBadge
          status={result.status}
          compiled={result.compiled}
          specTested={result.spec_tested}
        />
      }
      label={`${result.task.id} · ${result.task.title}`}
      meta={total > 0 ? `${met}/${total}` : undefined}
    >
      {result.error && (
        <p className="mb-2 text-[11px]" style={{ color: DANGER }}>
          {result.error}
        </p>
      )}

      {criteria.length > 0 && (
        <ul className="mb-2 space-y-1">
          {criteria.map((c) => (
            <li key={c.id} className="flex gap-1.5 text-[11px]">
              <span style={{ color: c.met ? ACCENT : DANGER }}>{c.met ? '✓' : '✗'}</span>
              <span style={{ color: 'var(--c-text-secondary)' }}>{c.why}</span>
            </li>
          ))}
        </ul>
      )}

      {attacks.length > 0 && (
        <ul className="mb-2 space-y-0.5">
          {/* A finding carrying evidence was turned into a test, run, and
              failed — a fact. One without was asserted and never executed.
              Rendering them alike would let the reader take an allegation for a
              defect, which is exactly the mistake the confirmation step exists
              to stop the system itself from making. */}
          {attacks.map((a, i) => (
            <li key={i} className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
              <span style={{ color: a.evidence ? DANGER : WARN }}>
                {a.evidence ? 'reproduced' : `${a.severity} · claim`}
              </span>{' '}
              <span className="font-mono">{a.input}</span> → {a.actual}
              {a.evidence && (
                <pre
                  className="mt-1 max-h-40 overflow-auto rounded p-1.5 font-mono text-[10px]"
                  style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
                >
                  {a.evidence}
                </pre>
              )}
            </li>
          ))}
        </ul>
      )}

      {result.files?.map((f) => <FileRow key={f.path} file={f} />)}
    </Row>
  );
}

/** The architect's plan as written, before any verdict touched it. */
function PlanSection({ plan }: { plan: Plan }) {
  const criteria = (plan.tasks ?? []).reduce((n, t) => n + (t.criteria?.length ?? 0), 0);
  return (
    <Row label="Plan" meta={`${plan.tasks?.length ?? 0} tasks · ${criteria} criteria`}>
      {plan.notes && (
        <p className="mb-2 text-[11px] italic" style={{ color: 'var(--c-text-secondary)' }}>
          {plan.notes}
        </p>
      )}
      {plan.tasks.map((t) => (
        <div key={t.id} className="mb-2">
          <div className="text-[11px]" style={{ color: 'var(--c-text-primary)' }}>
            <span className="font-mono" style={{ color: 'var(--c-text-secondary)' }}>
              {t.id}
            </span>{' '}
            {t.title}
          </div>
          <ul className="ml-2 mt-0.5 space-y-0.5">
            {(t.criteria ?? []).map((c) => (
              <li key={c.id} className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
                · {c.text}
              </li>
            ))}
          </ul>
          {t.files && t.files.length > 0 && (
            <div className="ml-2 mt-0.5 font-mono text-[10px]" style={{ color: 'var(--c-text-tertiary, #5A6E72)' }}>
              {t.files.join(' · ')}
            </div>
          )}
        </div>
      ))}
    </Row>
  );
}

export const ContentPanelBuild = React.memo(function ContentPanelBuild({
  buildId,
}: {
  buildId: string;
}) {
  const liveId = useBuildRunStore((s) => s.buildId);
  const livePhase = useBuildRunStore((s) => s.phase);
  const liveEvents = useBuildRunStore((s) => s.events);
  const stack = useBuildRunStore((s) => s.stack);
  const liveStreaming = useBuildRunStore((s) => s.streaming);
  const cancelRun = useBuildRunStore((s) => s.cancelRun);
  const isLive = liveId === buildId && livePhase === 'running';

  const [build, setBuild] = useState<StoredBuild | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [continuing, setContinuing] = React.useState(false);
  const [continueError, setContinueError] = React.useState<string | null>(null);

  // Declared with the other hooks, above every early return.
  //
  // This sat below `if (isDraft) return`, so it ran on some renders and not
  // others and React threw "Rendered more hooks than during the previous
  // render" — which does not fail politely: the whole app hit its error
  // boundary and the panel disappeared while it was being used.
  // Continuing is offered only when it would actually help: the run is over,
  // some work passed, and some did not. Offering it on a finished build invites
  // a pointless second run; offering it on a build where nothing passed is a
  // rerun wearing the wrong label, and the user deserves to be told which one
  // they are getting.

  const continueRun = React.useCallback(async () => {
    if (!build) return;
    setContinuing(true);
    try {
      const id = await continueBuild(build.id);
      useContentPanelStore.getState().open('build', { buildId: id });
    } catch (e) {
      setContinueError(e instanceof Error ? e.message : String(e));
    } finally {
      setContinuing(false);
    }
  }, [build]);
  const isDraft = buildId === DRAFT_BUILD_ID;

  // The clock, as state rather than as a read during render.
  //
  // A live run's elapsed time has to come from somewhere that changes on a
  // timer; taking it from Date.now() inside the render made the number move
  // whenever React happened to re-render instead of when time passed. It ticks
  // only while the run is live — a finished build has a fixed duration and does
  // not need a heartbeat.
  // Read out of `build` here rather than inside the poll effect below, so that
  // effect depends on the one thing it reacts to. Depending on `build` itself
  // would restart the poll on every fetch, which is a loop.
  const qaState = build?.qa?.state;

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isLive) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isLive]);

  useEffect(() => {
    if (isDraft) return;
    let cancelled = false;
    const load = () =>
      getBuild(buildId)
        .then((b) => {
          if (!cancelled) setBuild(b);
        })
        .catch((e) => {
          if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        });

    void load();
    // A finished build can still owe an answer.
    //
    // FINISH.md P4-1: the QA pass starts when the build ends and takes minutes,
    // so the record changes after the run is over. Loading once and stopping
    // would leave the panel reading "QA pending" until somebody closed and
    // reopened the build — the report would exist, and having to ask for it is
    // exactly what this stopped being necessary.
    //
    // Slower than the live poll, because nothing here moves per second: this is
    // waiting on a browser crawl and a vision call per screenshot, not tokens.
    const owesQA = qaStillOwed(qaState);
    if (!isLive && !owesQA) {
      return () => {
        cancelled = true;
      };
    }
    const t = setInterval(load, isLive ? 4000 : 15000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [buildId, isDraft, isLive, livePhase, qaState]);

  // Planning and review happen here too, so the plan is never somewhere else.
  if (isDraft) {
    return (
      <div className="flex h-full flex-col overflow-y-auto">
        <BuildPlanReview />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 text-[11px]" style={{ color: DANGER }}>
        {error}
      </div>
    );
  }
  if (!build) {
    return (
      <div className="p-4 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
        Loading build…
      </div>
    );
  }

  const results = build.results ?? [];
  const verified = results.filter((r) => r.status === 'verified').length;
  // Of the verified tasks, how many were actually executed against tests their
  // author never saw. Reported next to the headline because that number, not
  // the verified count, is what says how much of the run rests on execution
  // rather than on two models agreeing — and it is routinely much smaller.
  const tested = results.filter(
    (r) => r.status === 'verified' && r.spec_tested === true,
  ).length;
  const events = isLive ? liveEvents : (build.events ?? []);
  // A finished run has a fixed duration; a live one has a moving one, and
  // reading the clock during render makes the component impure — the elapsed
  // time then changes whenever React happens to re-render rather than when
  // time passes, which is both a lint error and visibly wrong on a long run.
  const elapsedNs =
    (new Date(build.ended_at ?? now).getTime() - new Date(build.started_at).getTime()) * 1e6;

  const totalTasks = build?.plan?.tasks?.length ?? 0;
  const canContinue = !!build && !isLive && verified > 0 && verified < totalTasks;

  return (
    <div className="flex h-full flex-col overflow-y-auto p-4">
      <div className="mb-2">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {build.state} · {verified}/{build.plan?.tasks?.length ?? 0} verified ·{' '}
            {tested}/{verified} tested · {formatDuration(elapsedNs)}
          </span>
          <div className="flex-1" />
          {isLive && (
            <button
              onClick={cancelRun}
              className="rounded px-2 py-0.5 text-[10px]"
              style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
            >
              Stop
            </button>
          )}
          {canContinue && (
            <button
              onClick={continueRun}
              disabled={continuing}
              className="rounded px-2 py-0.5 text-[10px] font-medium"
              style={{
                border: `1px solid ${ACCENT}`,
                color: continuing ? 'var(--c-text-secondary)' : ACCENT,
              }}
              title={`Keep the ${verified} finished task(s) and attempt the rest`}
            >
              {continuing ? 'Continuing…' : `Continue (keeps ${verified})`}
            </button>
          )}
        </div>
        <p className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
          {build.goal}
        </p>
        {build.error && (
          <p className="mt-1 text-[11px]" style={{ color: DANGER }}>
            {build.error}
          </p>
        )}
        {continueError && (
          <p className="mt-1 text-[11px]" style={{ color: DANGER }}>
            Could not continue: {continueError}
          </p>
        )}
      </div>

      {build.acceptance && <AcceptanceRow acceptance={build.acceptance} />}

      {build.plan && <PlanSection plan={build.plan} />}

      {results.map((r) => (
        <TaskSection key={r.task.id} result={r} />
      ))}

      {build.suite && <SuiteRow suite={build.suite} />}

      {build.qa && <QAPassRow qa={build.qa} />}

      {results.length > 0 && (
        <Row label="Workbench">
          <BuildWorkbench buildId={buildId} />
        </Row>
      )}

      {events.length > 0 && (
        // Open while it runs — watching the models work is the point of a live
        // run, and a closed row during one hides the only moving thing.
        <Row label="Activity" meta={`${events.length}`} defaultOpen={isLive}>
          <BuildActivity
            events={events}
            stackRoles={stack?.roles}
            live={isLive}
            streaming={isLive ? liveStreaming : undefined}
          />
        </Row>
      )}
    </div>
  );
});
