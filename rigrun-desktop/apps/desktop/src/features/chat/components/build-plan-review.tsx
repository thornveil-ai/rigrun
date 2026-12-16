// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBuildRunStore } from '@/stores/buildRunStore';
import type { Plan, Task } from '@/features/orchestrator/api';

/**
 * The review gate: the architect's plan, before anything runs.
 *
 * This exists because the plan is the cheapest thing in the system to change
 * and the most expensive thing to get wrong. Fixing it costs twenty seconds of
 * reading; discovering it was wrong after the fact costs the whole run.
 *
 * Two ways to change it, because they suit different problems:
 *
 *   - **Direct edit** when you know exactly what the criterion should say.
 *     Faster than explaining it to a model.
 *   - **Ask the architect** when the change is structural ("merge these", "this
 *     is too broad", "drop the tests, I'll write them"). Rewriting five tasks
 *     by hand is worse than one sentence.
 *
 * The knobs sit here rather than in Settings because they are per-run cost
 * decisions, and the moment you can see the plan is the moment you can judge
 * how much it is worth spending on it.
 */

function editTask(plan: Plan, index: number, patch: Partial<Task>): Plan {
  const tasks = [...plan.tasks];
  tasks[index] = { ...tasks[index], ...patch };
  return { ...plan, tasks };
}

export const BuildPlanReview = React.memo(function BuildPlanReview() {
  const {
    phase, plan, refining, error, maxAttempts, skipBreaker, repoRoot,
    refine, setPlan, setKnobs, approveAndRun, clearRun,
  } = useBuildRunStore();
  const { t } = useTranslation('chat');
  const [feedback, setFeedback] = useState('');

  const handleRefine = useCallback(async () => {
    if (!feedback.trim()) return;
    await refine(feedback);
    setFeedback('');
  }, [feedback, refine]);

  if (phase === 'planning') {
    return (
      <div className="w-full p-4">
        <div
          className="rounded-lg p-3 text-xs"
          style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-secondary)' }}
          role="status"
          aria-live="polite"
        >
          Architect is turning your goal into tasks and acceptance criteria…
        </div>
      </div>
    );
  }

  // A plan that could not be produced has to say so.
  //
  // The store recorded the failure and set the phase back to idle, and this
  // component rendered nothing for idle — so a 502 carrying a precise
  // explanation ("tasks T3 and T4 both write parser/parser.go") was captured
  // and thrown away, leaving an empty panel and no reason for it. The server
  // went to the trouble of saying exactly what was wrong; show it.
  if (phase === 'idle' && error) {
    return (
      <div className="w-full p-4">
        <div
          className="rounded-lg p-3"
          style={{ border: '1px solid #C85050', backgroundColor: 'var(--c-bg-surface)' }}
          role="alert"
        >
          <h3 className="mb-1 text-xs font-medium" style={{ color: '#C85050' }}>
            The architect could not produce a usable plan
          </h3>
          <p className="mb-2 text-[11px] leading-snug" style={{ color: 'var(--c-text-secondary)' }}>
            {error}
          </p>
          <button
            onClick={clearRun}
            className="rounded px-2 py-1 text-[11px]"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
          >
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  if (phase !== 'review' || !plan) return null;

  // The plan arrives straight from the architect endpoint rather than through
  // the run store, so it gets the same defence for the same reason.
  const tasks = plan.tasks ?? [];
  const criteriaCount = tasks.reduce((n, t) => n + (t.criteria?.length ?? 0), 0);

  return (
    <div className="w-full p-4">
      <div
        className="rounded-lg p-3"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
        role="region"
        aria-label="Review build plan"
      >
        <div className="flex items-start justify-between gap-3 mb-2">
          <div className="min-w-0">
            <h3 className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              Review plan · {tasks.length} task{tasks.length === 1 ? '' : 's'},{' '}
              {criteriaCount} criteria
            </h3>
            <p className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
              Nothing has run yet. Edit anything below, or tell the architect what to change.
            </p>
            {/* FINISH.md P3-94 -- THE GATE NAMED NO DIRECTORY AT ALL.
                Measured at the moment of approval, `document.body.innerText`
                did not contain the project path the user had typed into the
                composer, and the plan's own per-task `files` array was never
                rendered either. The ONE statement anywhere about that
                directory was a `title` tooltip on a 10px field reading
                "Absolute path to a project this build should CHANGE" -- and
                that is wrong in the frightening direction: orchestrator_api.go
                `stageRepoBaseline` READS the repository and materialises it
                into `buildWorkDir(id)`, a per-run directory, so the build
                never writes back to the project.
                So the genuinely reassuring fact about this feature was stated
                nowhere, and the only place that addressed it said the
                opposite. */}
            <p
              className="mt-1 text-[11px] break-all"
              style={{ color: 'var(--c-text-secondary)' }}
              data-testid="build-plan-target"
            >
              {repoRoot
                ? t('build.targetNamed', { path: repoRoot })
                : t('build.targetNone')}
            </p>
          </div>
          <button
            onClick={clearRun}
            className="px-2 py-1 rounded text-[11px] shrink-0"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
          >
            Discard
          </button>
        </div>

        {plan.notes && (
          <p className="text-[11px] mb-2 italic" style={{ color: 'var(--c-text-secondary)' }}>
            {plan.notes}
          </p>
        )}

        <div className="space-y-2 mb-3">
          {tasks.map((task, ti) => (
            <div
              key={task.id}
              className="rounded p-2"
              style={{ border: '1px solid var(--c-border)' }}
            >
              <div className="flex items-center gap-2 mb-1">
                <span className="font-mono text-[10px] shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
                  {task.id}
                </span>
                <input
                  value={task.title}
                  onChange={(e) => setPlan(editTask(plan, ti, { title: e.target.value }))}
                  aria-label={`Title for task ${task.id}`}
                  className="flex-1 bg-transparent text-xs outline-none"
                  style={{ color: 'var(--c-text-primary)' }}
                />
                <button
                  onClick={() => setPlan({ ...plan, tasks: tasks.filter((_, i) => i !== ti) })}
                  className="text-[10px] shrink-0"
                  style={{ color: '#C85050' }}
                  aria-label={`Remove task ${task.id}`}
                  title="Remove this task"
                >
                  remove
                </button>
              </div>

              <ul className="space-y-0.5 ml-1">
                {(task.criteria ?? []).map((c, ci) => (
                  <li key={c.id} className="flex items-start gap-1.5">
                    <span className="text-[11px] mt-0.5" style={{ color: 'var(--c-text-secondary)' }}>
                      ·
                    </span>
                    <input
                      value={c.text}
                      onChange={(e) => {
                        const criteria = [...task.criteria];
                        criteria[ci] = { ...c, text: e.target.value };
                        setPlan(editTask(plan, ti, { criteria }));
                      }}
                      aria-label={`Criterion ${c.id}`}
                      className="flex-1 bg-transparent text-[11px] outline-none"
                      style={{ color: 'var(--c-text-secondary)' }}
                    />
                    {/* Removing the last criterion would make the task
                        unverifiable, and the server refuses such a plan — so
                        the control disappears rather than offering an action
                        that fails. */}
                    {(task.criteria?.length ?? 0) > 1 && (
                      <button
                        onClick={() =>
                          setPlan(editTask(plan, ti, { criteria: (task.criteria ?? []).filter((_, i) => i !== ci) }))
                        }
                        className="text-[10px] shrink-0"
                        style={{ color: 'var(--c-text-secondary)' }}
                        aria-label={`Remove criterion ${c.id}`}
                      >
                        ×
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {/* Model-guided revision */}
        <div className="flex items-center gap-2 mb-3">
          <input
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleRefine();
              }
            }}
            placeholder="Tell the architect what to change — “merge T2 and T3”, “too broad”, “skip tests”"
            aria-label="Feedback for the architect"
            disabled={refining}
            className="flex-1 rounded px-2 py-1.5 text-[11px] outline-none disabled:opacity-50"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-base)',
              color: 'var(--c-text-primary)',
            }}
          />
          <button
            onClick={handleRefine}
            disabled={!feedback.trim() || refining}
            className="px-2.5 py-1.5 rounded text-[11px] disabled:opacity-40 shrink-0"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
          >
            {refining ? 'Revising…' : 'Revise'}
          </button>
        </div>

        {error && (
          <p className="text-[11px] mb-2" style={{ color: '#C85050' }}>
            {error}
          </p>
        )}

        {/* Cost knobs — visible at the moment the cost becomes judgeable. */}
        <div className="flex flex-wrap items-center gap-4 mb-3">
          <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
            Attempts per task
            <select
              value={maxAttempts}
              onChange={(e) => setKnobs({ maxAttempts: Number(e.target.value) })}
              className="rounded px-1 py-0.5 text-[11px]"
              style={{
                border: '1px solid var(--c-border)',
                backgroundColor: 'var(--c-bg-base)',
                color: 'var(--c-text-primary)',
              }}
            >
              <option value={1}>1 — fastest, no retry</option>
              <option value={2}>2</option>
              <option value={3}>3 — default</option>
              <option value={5}>5 — most thorough</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
            <input
              type="checkbox"
              checked={skipBreaker}
              onChange={(e) => setKnobs({ skipBreaker: e.target.checked })}
            />
            Skip the breaker (faster; no adversarial pass)
          </label>
        </div>

        <button
          onClick={approveAndRun}
          disabled={refining || tasks.length === 0}
          className="w-full px-3 py-2 rounded text-xs font-medium disabled:opacity-40"
          style={{ backgroundColor: 'var(--c-accent, #4DACB0)', color: 'var(--c-bg-base)' }}
        >
          Run {tasks.length} task{tasks.length === 1 ? '' : 's'} on the stack
        </button>
      </div>
    </div>
  );
});
