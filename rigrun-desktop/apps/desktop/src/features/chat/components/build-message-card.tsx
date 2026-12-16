// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { getBuild, formatDuration, type StoredBuild } from '@/features/orchestrator/api';

// ---------------------------------------------------------------------------
// BuildMessageCard
//
// Inline card in the assistant message bubble for an agentic build. Follows the
// ResearchCard shape deliberately:
//
//   Active:   shimmer border, phase text, live elapsed
//   Complete: compact row — status + goal + counts + chevron
//   Click:    opens the right-side detail panel
//
// The build used to be a region pinned above the chat with its own lifecycle.
// It read as a vestigial organ because it was one: parallel to the
// conversation rather than part of it, invisible until you enabled a hidden
// toggle, and gone again the moment you looked away. As a message it is
// permanent, scrolls with its own context, and needs no chrome of its own.
// ---------------------------------------------------------------------------

const ACCENT = 'var(--c-accent, #4DACB0)';
const WARN = '#D9A441';
const DANGER = '#C85050';

// P0-982: `ended_at` is null while the build runs, and this reads it that
// way. It used to arrive as "0001-01-01T00:00:00Z" -- truthy, parseable, and
// about 2022 years before `started_at` -- so a running build computed a
// NEGATIVE elapsed time on every tick, which formatDuration renders as the
// empty string (it returns '' for anything <= 0). That is why the card showed
// no timer at all rather than an absurd one, and why the defect had to be
// fixed on the WIRE: there is no value this function could have returned that
// would have made the bad input visible.
function elapsedOf(build: StoredBuild | null): string {
  if (!build) return '';
  const start = new Date(build.started_at).getTime();
  const end = build.ended_at ? new Date(build.ended_at).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
  return formatDuration((end - start) * 1e6);
}

export const BuildMessageCard = React.memo(function BuildMessageCard({
  buildId,
  goal,
}: {
  buildId: string;
  goal?: string;
}) {
  const openPanel = useContentPanelStore((s) => s.open);

  // Live state when this is the build in flight; otherwise the stored record.
  const liveId = useBuildRunStore((s) => s.buildId);
  const livePhase = useBuildRunStore((s) => s.phase);
  const liveTasks = useBuildRunStore((s) => s.tasks);
  const isLive = liveId === buildId && livePhase === 'running';

  const [stored, setStored] = useState<StoredBuild | null>(null);
  const [tick, setTick] = useState(0);

  // Fetch the record for a build this session did not start — reopening a
  // conversation months later must still render the card.
  useEffect(() => {
    let cancelled = false;
    getBuild(buildId)
      .then((b) => !cancelled && setStored(b))
      .catch(() => {
        // Deleted builds leave their message behind; the card says so below
        // rather than rendering an empty box.
      });
    return () => {
      cancelled = true;
    };
  }, [buildId, livePhase]);

  // Drive the elapsed counter only while something is actually running.
  useEffect(() => {
    if (!isLive) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [isLive]);
  void tick;

  const state = isLive ? 'running' : stored?.state;
  const verified = (stored?.results ?? []).filter((r) => r.status === 'verified').length;
  const total = stored?.plan?.tasks?.length ?? 0;
  const files = (stored?.results ?? []).reduce((n, r) => n + (r.files?.length ?? 0), 0);

  // What the stack is doing right now, in words.
  const phase = (() => {
    if (!isLive) return '';
    const working = liveTasks.find((t) => t.status === 'running');
    if (working) {
      if (working.stage === 'compiling') return `${working.id} · compiling`;
      if (working.stage === 'escalated') return `${working.id} · asking the architect`;
      if (working.activeRole) return `${working.id} · ${working.activeRole}`;
      return working.id;
    }
    // No task is running, and that is not the same as "nothing has started".
    //
    // Two run-level phases have no task attached: the whole-project suite
    // between waves, and the acceptance gate at the very end. Both used to
    // report "Starting build" — so the card said the run was beginning at the
    // exact moment it was finishing, which is the most misleading thing it
    // could have said.
    // A LiveTask only exists once its task has started, so anything not
    // 'running' has finished.
    const finished = liveTasks.filter((t) => t.status !== 'running').length;
    if (finished === 0) return 'planning the work';
    return finished >= liveTasks.length
      ? 'checking the result against your request'
      : 'testing the whole project';
  })();

  const color = state === 'running' ? ACCENT
    : state === 'completed' ? (verified === total && total > 0 ? ACCENT : WARN)
    : DANGER;

  const label = state === 'running' ? 'Building'
    : state === 'completed' ? `${verified}/${total} verified`
    : state === 'cancelled' ? 'Build stopped'
    : state === 'failed' ? 'Build failed'
    : 'Build';

  return (
    <>
      {isLive && <style>{shimmerCSS}</style>}
      <button
        onClick={() => openPanel('build', { buildId })}
        className="relative mt-2 flex w-full items-center gap-2.5 overflow-hidden rounded-xl px-3 py-2 text-left transition-colors"
        style={{
          border: `1px solid ${isLive ? 'transparent' : 'var(--c-border)'}`,
          backgroundColor: 'var(--c-bg-surface)',
        }}
        aria-label={`Open build details: ${goal ?? buildId}`}
      >
        {isLive && <span className="build-shimmer pointer-events-none absolute inset-0 rounded-xl" />}

        <svg
          className={`h-4 w-4 shrink-0 ${isLive ? 'animate-pulse' : ''}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke={color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M12 2v4M12 18v4M4.9 4.9l2.9 2.9M16.2 16.2l2.9 2.9M2 12h4M18 12h4M4.9 19.1l2.9-2.9M16.2 7.8l2.9-2.9" />
        </svg>

        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="text-xs font-medium" style={{ color }}>
              {label}
            </span>
            {isLive && phase && (
              <span className="truncate text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
                {phase}
              </span>
            )}
            {!isLive && files > 0 && (
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {files} file{files === 1 ? '' : 's'}
              </span>
            )}
          </span>
          {(goal || stored?.goal) && (
            <span
              className="mt-0.5 block truncate text-[11px]"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              {goal ?? stored?.goal}
            </span>
          )}
        </span>

        <span className="shrink-0 font-mono text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
          {elapsedOf(stored)}
        </span>

        <svg
          className="h-3.5 w-3.5 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          style={{ color: 'var(--c-text-secondary)' }}
          aria-hidden
        >
          <path d="M9 18l6-6-6-6" />
        </svg>
      </button>
    </>
  );
});

const shimmerCSS = `
@keyframes build-shimmer {
  0% { background-position: -200% 0; }
  100% { background-position: 200% 0; }
}
.build-shimmer {
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(77, 172, 176, 0.10) 50%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: build-shimmer 3s ease-in-out infinite;
}
`;
