// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';
import { useBuildRunStore, type LiveTask } from '@/stores/buildRunStore';
import { BuildWorkbench } from './build-workbench';
import { BuildActivity } from './build-activity';
import { formatDuration, type GeneratedFile, type TaskResult } from '@/features/orchestrator/api';

/**
 * The in-chat agentic run.
 *
 * Three commitments shape this component:
 *
 * 1. **Show the work while it happens.** A run takes minutes across four
 *    models. Collapsing that into a spinner and a final answer is what makes
 *    agentic output feel like a black box you have to take on faith.
 *
 * 2. **Name the model doing each step.** "Verified" means nothing if the user
 *    cannot see that a *different* model than the author checked it. The
 *    independence is the product; hiding it throws the product away.
 *
 * 3. **Never dress up an unverified result as a verified one.** Unverified and
 *    failed are as visually loud as verified, not a muted footnote.
 */

const ROLE_LABEL: Record<string, string> = {
  coder: 'Coder',
  verifier: 'Verifier',
  breaker: 'Breaker',
};

function roleModel(stackRoles: { role: string; model: string }[] | undefined, role: string): string {
  return stackRoles?.find((r) => r.role === role)?.model ?? role;
}

/**
 * The badge says what was actually checked — never more.
 *
 * "VERIFIED" used to mean only that three models read the code and agreed. A
 * task shipped under that badge with a syntax error in it. So a passing task
 * now reads BUILDS + REVIEWED only when a compiler actually agreed, and
 * REVIEWED ONLY when nothing could compile it. The weaker claim looks weaker.
 */
function StatusPill({
  status,
  compiled,
}: {
  status: LiveTask['status'];
  compiled?: boolean;
}) {
  let label: string;
  let bg: string;
  let fg: string;
  let title = '';

  switch (status) {
    case 'running':
      label = 'WORKING';
      bg = 'rgba(120,140,150,0.18)';
      fg = 'var(--c-text-secondary)';
      break;
    case 'verified':
      if (compiled === true) {
        label = 'BUILDS + REVIEWED';
        bg = 'rgba(77,172,176,0.18)';
        fg = 'var(--c-accent, #4DACB0)';
        title = 'Compiled successfully, and every acceptance criterion was met by an independent model.';
      } else {
        label = 'REVIEWED ONLY';
        bg = 'rgba(150,170,180,0.18)';
        fg = 'var(--c-text-secondary)';
        title = 'Criteria met by review, but no compiler could judge this code. Weaker than it looks.';
      }
      break;
    case 'unverified':
      label = 'UNVERIFIED';
      bg = 'rgba(217,164,65,0.18)';
      fg = '#D9A441';
      title = 'Did not clear review within the attempt budget. Output kept, but nothing vouches for it.';
      break;
    default:
      label = 'FAILED';
      bg = 'rgba(200,80,80,0.18)';
      fg = '#C85050';
      title = 'The loop could not complete.';
  }

  return (
    <span
      className="px-1.5 py-0.5 rounded text-[9px] font-semibold tracking-wide shrink-0"
      style={{ backgroundColor: bg, color: fg }}
      title={title}
    >
      {label}
    </span>
  );
}

/** The live row for a task still in flight. */
function LiveTaskRow({
  task,
  stackRoles,
}: {
  task: LiveTask;
  stackRoles: { role: string; model: string }[] | undefined;
}) {
  return (
    <div className="flex items-start gap-2 py-1">
      {/* task.compiled matters here too: without it a live row that finished
          always read REVIEWED ONLY, contradicting the compiler line sitting
          directly above it in the feed. */}
      <StatusPill status={task.status} compiled={task.compiled} />
      <div className="min-w-0 flex-1">
        <div className="text-xs truncate" style={{ color: 'var(--c-text-primary)' }}>
          {task.id} · {task.title}
        </div>
        <div className="text-[11px] flex flex-wrap items-center gap-x-2" style={{ color: 'var(--c-text-secondary)' }}>
          {/* The compile gate and an escalation are not roles, but they are the
              most informative thing happening when they happen — a silent gap
              here makes a retry look unmotivated. */}
          {!task.activeRole && task.stage === 'compiling' && (
            <span style={{ color: task.compiled === false ? '#C85050' : 'var(--c-text-secondary)' }}>
              compiler
            </span>
          )}
          {!task.activeRole && task.stage === 'escalated' && (
            <span style={{ color: '#D9A441' }}>asked the architect</span>
          )}
          {task.activeRole && (
            <span>
              <span style={{ color: 'var(--c-accent, #4DACB0)' }}>
                {ROLE_LABEL[task.activeRole]}
              </span>{' '}
              {/* Only print the model when we actually know it. roleModel falls
                  back to the role name, which rendered as "Coder coder". */}
              {stackRoles?.some((r) => r.role === task.activeRole) && (
                <span className="font-mono">{roleModel(stackRoles, task.activeRole)} </span>
              )}
              working{task.attempt > 1 ? ` · attempt ${task.attempt}` : ''}
            </span>
          )}
          {task.note && <span>{task.note}</span>}
          {(['coder', 'verifier', 'breaker'] as const)
            .filter((r) => task.timings[r])
            .map((r) => (
              <span key={r} className="font-mono text-[10px]">
                {ROLE_LABEL[r].toLowerCase()} {formatDuration(task.timings[r])}
              </span>
            ))}
        </div>
      </div>
    </div>
  );
}

/**
 * A task's output as a list of files.
 *
 * Collapsed by default and one line per file. Dumping every generated file
 * inline turns a three-task build into thousands of lines of scrolling before
 * the user can even see what was produced — the file names are the summary,
 * and the contents are opened on demand.
 */
function FileList({ files, fallback }: { files: GeneratedFile[]; fallback?: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const copy = async (f: GeneratedFile) => {
    try {
      await navigator.clipboard.writeText(f.content);
      setCopied(f.path);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // Clipboard denied; the content is still visible when expanded.
    }
  };

  if (files.length === 0) {
    // The coder returned something we could not parse into files. Show it
    // rather than hiding output that exists.
    if (!fallback?.trim()) return null;
    return (
      <details>
        <summary className="text-[11px] cursor-pointer" style={{ color: 'var(--c-text-secondary)' }}>
          Raw output (no files detected)
        </summary>
        <pre
          className="text-[11px] p-2 rounded overflow-x-auto font-mono mt-1 max-h-64"
          style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
        >
          {fallback}
        </pre>
      </details>
    );
  }

  return (
    <div>
      <p className="text-[10px] uppercase tracking-wide mb-1" style={{ color: 'var(--c-text-secondary)' }}>
        {files.length} file{files.length === 1 ? '' : 's'}
      </p>
      <ul className="space-y-0.5">
        {files.map((f) => (
          <li key={f.path}>
            <div className="flex items-center gap-2 text-[11px]">
              <button
                onClick={() => setOpen(open === f.path ? null : f.path)}
                className="flex-1 text-left font-mono truncate hover:underline"
                style={{ color: 'var(--c-text-primary)' }}
                aria-expanded={open === f.path}
              >
                {f.path}
              </button>
              <span className="shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
                {f.lines} lines
              </span>
              <button
                onClick={() => void copy(f)}
                className="shrink-0"
                style={{ color: 'var(--c-text-secondary)' }}
                aria-label={`Copy ${f.path}`}
              >
                {copied === f.path ? 'copied' : 'copy'}
              </button>
            </div>
            {open === f.path && (
              <pre
                className="text-[11px] p-2 rounded overflow-auto font-mono mt-1 max-h-80"
                style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
              >
                {f.content}
              </pre>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The finished task, with the evidence behind its badge. */
function FinishedTask({
  result,
  stackRoles,
}: {
  result: TaskResult;
  stackRoles: { role: string; model: string }[] | undefined;
}) {
  const [open, setOpen] = useState(result.status !== 'verified');
  // Same defence as the panel: Go marshals a nil slice as null, so no array
  // arriving from the server may be dereferenced without one.
  const attempts = result.attempts ?? [];
  const last = attempts[attempts.length - 1];
  const criteria = last?.verdict?.criteria ?? [];
  const attacks = last?.attacks?.attacks ?? [];
  const met = criteria.filter((c) => c.met).length;
  const total = criteria.length;

  return (
    <div className="py-1">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-2 text-left"
      >
        <StatusPill status={result.status} compiled={result.compiled} />
        <span className="text-xs truncate flex-1" style={{ color: 'var(--c-text-primary)' }}>
          {result.task.id} · {result.task.title}
        </span>
        <span className="text-[10px] shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
          {total > 0 ? `${met}/${total} criteria` : ''}
        </span>
      </button>

      {result.error && (
        <p className="text-[11px] mt-1 ml-1" style={{ color: '#C85050' }}>
          {result.error}
        </p>
      )}

      {open && (
        <div className="mt-2 ml-1 space-y-2">
          {last?.verdict && (
            <div>
              <p className="text-[10px] uppercase tracking-wide mb-1" style={{ color: 'var(--c-text-secondary)' }}>
                Checked by {roleModel(stackRoles, 'verifier')}
              </p>
              <ul className="space-y-0.5">
                {criteria.map((c) => (
                  <li key={c.id} className="text-[11px] flex gap-1.5">
                    <span style={{ color: c.met ? 'var(--c-accent, #4DACB0)' : '#C85050' }}>
                      {c.met ? '✓' : '✗'}
                    </span>
                    <span style={{ color: 'var(--c-text-secondary)' }}>{c.why}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {last?.attacks && (
            <div>
              <p className="text-[10px] uppercase tracking-wide mb-1" style={{ color: 'var(--c-text-secondary)' }}>
                Attacked by {roleModel(stackRoles, 'breaker')}
              </p>
              {attacks.length === 0 ? (
                <p className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
                  Nothing landed{last.attacks.notes ? `. Tried: ${last.attacks.notes}` : ''}
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {attacks.map((a, i) => (
                    <li key={i} className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
                      <span style={{ color: a.severity === 'high' ? '#C85050' : '#D9A441' }}>
                        {a.severity}
                      </span>{' '}
                      <span className="font-mono">{a.input}</span> → {a.actual}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <FileList files={result.files ?? []} fallback={result.final} />
        </div>
      )}
    </div>
  );
}

export const BuildRunCard = React.memo(function BuildRunCard({ conversationId }: { conversationId?: string }) {
  const {
    phase, goal, tasks, result, completed, error, stack, events,
    buildId, buildState, conversationId: buildConversationId,
    cancelRun, restoreLastBuild, loadHistory,
  } = useBuildRunStore();
  const [showLog, setShowLog] = useState(false);
  // Finished builds start collapsed. A result you have already read should not
  // occupy a fifth of the screen forever just because it once needed to.
  const [expanded, setExpanded] = useState(false);
  const active = phase === 'running';

  // Reattach on mount. A build started before a refresh is still running on the
  // server; without this the user would see nothing and assume it was lost.
  useEffect(() => {
    void restoreLastBuild();
    void loadHistory();
  }, [restoreLastBuild, loadHistory]);

  // Refresh the history whenever a build finishes, so the list is accurate
  // without the user hunting for a reload button.
  useEffect(() => {
    if (phase === 'done') void loadHistory();
  }, [phase, loadHistory]);

  // A build belongs to the conversation that asked for it and renders nowhere
  // else. Without this check the single store-backed card would follow the user
  // into unrelated chats — which is precisely the global-chrome behaviour this
  // layout exists to remove.
  //
  // `conversationId === undefined` means the caller did not scope it (the
  // empty-state layout), so it renders; a MISMATCH is what gets suppressed.
  if (conversationId !== undefined && buildConversationId && conversationId !== buildConversationId) {
    return null;
  }

  // The planning and review phases belong to BuildPlanReview; this card covers
  // execution onward. Rendering both at once would show two competing states.
  if (phase === 'planning' || phase === 'review') return null;

  // No history control here at all.
  //
  // This began as "Show past builds (78)" — every build ever run, at the foot
  // of every conversation. That was argued down to this conversation's builds
  // only, which was an improvement and still the wrong answer: when a build
  // belongs to this conversation the card below already shows it, so the toggle
  // duplicates what is on screen, and when none does there is nothing to offer.
  // A narrowed bad idea is still the bad idea, just quieter.
  //
  // If browsing every build is wanted, it is a destination with search — not a
  // footer under an unrelated chat.
  const nothingLive = !active && !result && !error && completed.length === 0;
  if (nothingLive) return null;

  const stackRoles = stack?.roles;
  // The durable path fills ; the legacy in-request path filled
  // . Render whichever is populated rather than branching everywhere.
  const shown = result?.results ?? completed;
  const verified = shown.filter((r) => r.status === 'verified').length;
  const fileCount = shown.reduce((n, r) => n + (r.files?.length ?? 0), 0);

  return (
    <div className="mx-auto w-full max-w-[var(--chat-measure)] px-4 py-2">
      <div
        className="rounded-lg px-3 py-2"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
        role="region"
        aria-label="Agentic build run"
      >
        {/* A finished build is a RESULT sitting in a conversation, so it reads
            as one line. A running build is the opposite — it is the thing you
            are watching, and detail is the point.

            There is no Dismiss. It was left over from the card being floating
            chrome; now that the build lives in the transcript, dismissing it
            would mean deleting part of the conversation. Past builds are
            removed from the history list, deliberately. */}
        <button
          onClick={() => !active && setExpanded((v) => !v)}
          className={`w-full flex items-center gap-2 text-left ${active ? 'cursor-default' : ''}`}
          aria-expanded={active || expanded}
          disabled={active}
        >
          {!active && shown.length > 0 && (
            <StatusPill
              status={verified === shown.length ? 'verified' : 'unverified'}
              compiled={shown.every((r) => r.compiled === true)}
            />
          )}
          <span className="text-xs min-w-0 truncate" style={{ color: 'var(--c-text-primary)' }}>
            {active
              ? 'Building…'
              : shown.length > 0
                ? `${verified}/${shown.length}`
                : buildState === 'cancelled'
                  ? 'stopped'
                  : 'failed'}
            {goal ? <span style={{ color: 'var(--c-text-secondary)' }}> · {goal}</span> : null}
          </span>
          <span className="text-[10px] shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
            {!active && fileCount > 0 ? `${fileCount} file${fileCount === 1 ? '' : 's'}` : ''}
          </span>
          <div className="flex-1" />
          {result && (
            <span className="text-[10px] shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
              {formatDuration(result.duration_ns)}
            </span>
          )}
          {active ? (
            <span
              onClick={cancelRun}
              className="px-2 py-1 rounded text-[11px] shrink-0 cursor-pointer"
              style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
              role="button"
            >
              Stop
            </span>
          ) : (
            <svg
              className="h-3 w-3 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              style={{ color: 'var(--c-text-secondary)' }}
              aria-hidden
            >
              <path d={expanded ? 'M18 15l-6-6-6 6' : 'M6 9l6 6 6-6'} />
            </svg>
          )}
        </button>

        {/* Only while running. Once it is done the models are a detail, and
            repeating them on every finished card is noise — the per-task
            "Checked by …" lines still name the verifier where it matters. */}
        {active && stackRoles && stackRoles.length > 0 && (
          <p className="text-[10px] mt-2" style={{ color: 'var(--c-text-secondary)' }}>
            {stackRoles.map((r) => `${ROLE_LABEL[r.role] ?? r.role}: ${r.model}`).join('  ·  ')}
          </p>
        )}

        {error && (
          <p className="text-[11px] mb-2" style={{ color: '#C85050' }}>
            {error}
          </p>
        )}

        {/* Only an actually-abandoned build reports as ended early. Keying this
            off the absence of a client-side result made a fully successful
            build claim it had been cut short. */}
        {!active && (buildState === 'failed' || buildState === 'cancelled') && completed.length > 0 && (
          <p className="text-[11px] mb-1" style={{ color: '#D9A441' }}>
            The build {buildState === 'cancelled' ? 'was stopped' : 'did not finish'}, but{' '}
            {completed.length} task{completed.length === 1 ? '' : 's'} completed — kept below.
          </p>
        )}

        {(active || expanded) && (
          <div className="divide-y mt-2" style={{ borderColor: 'var(--c-border)' }}>
            {shown.map((r) => (
              <FinishedTask key={r.task.id} result={r} stackRoles={stackRoles} />
            ))}
            {tasks
              .filter((t) => !shown.some((c) => c.task.id === t.id))
              .map((t) => <LiveTaskRow key={t.id} task={t} stackRoles={stackRoles} />)}
          </div>
        )}

        {/* Planning happens before any task exists, so say so rather than
            showing an empty card that looks stalled. */}
        {active && tasks.length === 0 && !error && (
          <p className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
            Architect is breaking the goal into tasks and acceptance criteria…
          </p>
        )}

        {/* Once the build has stopped, the question is no longer "what is it
            doing" but "does it work" — so the workbench appears exactly then. */}
        {!active && expanded && buildId && shown.length > 0 && (
          <div className="mt-3">
            <BuildWorkbench buildId={buildId} />
          </div>
        )}

        {(active || expanded) && events.length > 0 && (
          <div className="mt-2">
            {/* While it runs, the exchange between the models IS the content —
                open by default, because watching a verifier reject a criterion
                and the coder fix it is the whole point. Once it is finished the
                result matters more than the transcript, so it folds away. */}
            {active ? (
              <BuildActivity events={events} stackRoles={stackRoles} live />
            ) : (
              <>
                <button
                  onClick={() => setShowLog((v) => !v)}
                  className="text-[10px] underline"
                  style={{ color: 'var(--c-text-secondary)' }}
                  aria-expanded={showLog}
                >
                  {showLog ? 'Hide' : 'Show'} how the models worked ({events.length} steps)
                </button>
                {showLog && (
                  <div className="mt-1">
                    <BuildActivity events={events} stackRoles={stackRoles} live={false} />
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
