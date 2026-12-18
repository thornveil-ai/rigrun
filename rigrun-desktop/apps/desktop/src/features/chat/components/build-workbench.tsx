// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { testBuild, formatDuration, type TestReport } from '@/features/orchestrator/api';

/**
 * The workbench: prove the build works, then talk it through.
 *
 * Everything above this component is a model reading code. This is the only
 * part that runs it — and running it is what caught the two defects static
 * review missed: a package that did not compile despite every criterion
 * passing, and an implementation whose own generated test failed.
 *
 * So the compiler output is the loudest thing here, the review companion is
 * grounded in it, and the pass/fail state is never inferred from a verdict.
 */

const ACCENT = 'var(--c-accent, #4DACB0)';
const DANGER = '#C85050';
const WARN = '#D9A441';

/** A thin status rail — the state of the build at a glance. */
function StatusRail({ report, running }: { report: TestReport | null; running: boolean }) {
  let label = 'not run';
  let color = 'var(--c-text-secondary)';

  if (running) {
    label = 'running…';
    color = WARN;
  } else if (report?.skipped) {
    label = 'not executable';
    color = WARN;
  } else if (report) {
    const failed = report.runs.find((r) => r.exit_code !== 0 || r.timed_out);
    label = failed ? 'FAILING' : 'PASSING';
    color = failed ? DANGER : ACCENT;
  }

  return (
    <span className="inline-flex items-center gap-1.5 shrink-0">
      <span
        className="inline-block w-1.5 h-1.5 rounded-full"
        style={{ backgroundColor: color, boxShadow: `0 0 6px ${color}` }}
        aria-hidden
      />
      <span className="text-[10px] font-semibold tracking-wider uppercase" style={{ color }}>
        {label}
      </span>
    </span>
  );
}

export const BuildWorkbench = React.memo(function BuildWorkbench({ buildId }: { buildId: string }) {
  const [report, setReport] = useState<TestReport | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const asking = useBuildRunStore((s2) => s2.reviewPending);

  const run = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      setReport(await testBuild(buildId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }, [buildId]);

  return (
    <div
      className="rounded-lg overflow-hidden"
      style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-base)' }}
    >
      {/* Header rail */}
      <div
        className="flex items-center gap-3 px-3 py-2"
        style={{
          borderBottom: '1px solid var(--c-border)',
          background: 'linear-gradient(90deg, rgba(77,172,176,0.06), transparent)',
        }}
      >
        {/* No title here — the row this opens from is already called
            Workbench, and saying it twice is the kind of over-explaining that
            makes a panel feel like documentation. */}
        <StatusRail report={report} running={running} />
        <div className="flex-1" />
        <button
          onClick={run}
          disabled={running}
          className="px-2.5 py-1 rounded text-[11px] font-medium disabled:opacity-40"
          style={{ backgroundColor: ACCENT, color: 'var(--c-bg-base)' }}
          title="Compiles and tests the generated code on this machine"
        >
          {running ? 'Running…' : report ? 'Re-run' : 'Build & test'}
        </button>
      </div>

      <div className="p-3 space-y-3">
        {error && (
          <p className="text-[11px]" style={{ color: DANGER }}>
            {error}
          </p>
        )}

        {/* The "nothing has run yet" state is already carried by the rail
            reading NOT RUN next to a Build & test button. A paragraph
            explaining it is true once and clutter every time after. */}

        {report?.skipped && (
          <p className="text-[11px]" style={{ color: WARN }}>
            {report.skipped}
          </p>
        )}

        {report && report.runs.length > 0 && (
          <div className="space-y-2">
            {report.runs.map((r, i) => (
              <div key={i}>
                <div className="flex items-center gap-2 text-[11px]">
                  <span
                    className="font-mono"
                    style={{ color: r.exit_code === 0 && !r.timed_out ? ACCENT : DANGER }}
                  >
                    {r.exit_code === 0 && !r.timed_out ? '✓' : '✗'} $ {r.command}
                  </span>
                  <span style={{ color: 'var(--c-text-secondary)' }}>
                    {r.timed_out ? 'timed out' : `exit ${r.exit_code}`} · {formatDuration(r.duration_ns)}
                  </span>
                </div>
                {r.output && (
                  <pre
                    className="mt-1 p-2 rounded text-[11px] font-mono overflow-auto max-h-56"
                    style={{
                      backgroundColor: 'var(--c-bg-surface)',
                      color: r.exit_code === 0 ? 'var(--c-text-secondary)' : 'var(--c-text-primary)',
                      borderLeft: `2px solid ${r.exit_code === 0 ? ACCENT : DANGER}`,
                    }}
                  >
                    {r.output}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}

        {/* No conversation lives here — not an input, not a transcript, not
            question chips that inject one.

            Asking about a build IS a conversation, so it happens in the app's
            conversation: you type in the composer (which scopes itself to this
            build) and the reviewer answers in the chat, where it scrolls,
            persists and can be scrolled back to like anything else. A second
            log inside this card would be the redundancy over again. */}
        {/* Only while the reviewer is actually working.
            The composer's own chip already says where your words are going, so
            repeating it here was a second label for the same fact — and the
            architect toggle is a preference, not something to re-decide on
            every card. It lives in Settings → Agentic. */}
        {asking && (
          <p
            style={{ borderTop: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
            className="pt-3 text-[11px]"
          >
            Reviewer is reading the code{report ? ' and the test output' : ''}…
          </p>
        )}
      </div>
    </div>
  );
});
