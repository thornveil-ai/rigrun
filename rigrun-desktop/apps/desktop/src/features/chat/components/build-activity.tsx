// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useRef } from 'react';
import { formatDuration, type ProgressEvent } from '@/features/orchestrator/api';

/**
 * The models working, in the open — as a conversation.
 *
 * Each step is an exchange: what the role was asked, then what it said back.
 * That pairing is what makes the loop legible. A list of outcomes tells you a
 * verifier rejected something; seeing "fix T1-AC2: no empty check" sitting
 * directly above the coder's next attempt tells you WHY the next thing
 * happened, which is the part that earns trust in the verdict at the end.
 *
 * Grouped by task, because the models are having several small conversations,
 * not one long one.
 */

const ROLE: Record<string, { label: string; color: string }> = {
  plan: { label: 'Architect', color: '#D9A441' },
  coder: { label: 'Coder', color: 'var(--c-accent, #4DACB0)' },
  compile: { label: 'Compiler', color: 'var(--c-text-secondary)' },
  verifier: { label: 'Verifier', color: '#7FB3D5' },
  breaker: { label: 'Breaker', color: '#C88A50' },
  escalate: { label: 'Architect', color: '#D9A441' },
};

/**
 * Whether this step is bad news, so a rejection is not painted the same calm
 * colour as progress.
 */
/** Nearest ancestor that actually scrolls — the panel, in practice. */
function scrollParentOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

function isBadNews(e: ProgressEvent): boolean {
  switch (e.kind) {
    case 'compile':
      return e.status === 'unverified';
    case 'verifier': {
      // "4/6 criteria met" — anything short of all of them.
      const [met, total] = (e.message ?? '').split(' ')[0].split('/');
      return Boolean(met && total && met !== total);
    }
    case 'breaker': {
      // "2 findings" — zero is the good case.
      return Number.parseInt(e.message ?? '0', 10) > 0;
    }
    default:
      return false;
  }
}

function modelFor(kind: string, stackRoles: { role: string; model: string }[] | undefined) {
  return stackRoles?.find((x) => x.role === kind)?.model ?? null;
}

/**
 * A model mid-sentence.
 *
 * Shows the tail rather than the whole buffer: a coder pass runs to tens of
 * thousands of characters, and the interesting part is always the end. Keeping
 * the window fixed also keeps the panel from growing by a screen every second
 * while something above it is being read.
 */
function LiveGeneration({
  role,
  text,
  stackRoles,
}: {
  role: string;
  text: string;
  stackRoles: { role: string; model: string }[] | undefined;
}) {
  const meta = ROLE[role] ?? { label: role, color: 'var(--c-text-secondary)' };
  const model = modelFor(role, stackRoles);
  const tail = text.length > 1400 ? text.slice(-1400) : text;

  return (
    <li className="text-[11px]">
      <div className="mb-0.5 flex items-baseline gap-1.5">
        <span className="font-semibold" style={{ color: meta.color }}>
          {meta.label}
        </span>
        {model && (
          <span className="font-mono text-[9px]" style={{ color: 'var(--c-text-tertiary, #5A6E72)' }}>
            {model}
          </span>
        )}
        <span className="text-[9px]" style={{ color: 'var(--c-text-tertiary, #5A6E72)' }}>
          {text.length.toLocaleString()} chars
        </span>
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: meta.color, animation: 'pulse 1.2s ease-in-out infinite' }}
          aria-hidden
        />
      </div>
      <pre
        className="max-h-40 overflow-hidden whitespace-pre-wrap break-words rounded p-2 font-mono text-[10px] leading-relaxed"
        style={{
          backgroundColor: 'var(--c-bg-base)',
          color: 'var(--c-text-secondary)',
          // Fade the top edge so the tail reads as a window onto something
          // longer rather than a block that starts mid-word by accident.
          maskImage: 'linear-gradient(to bottom, transparent, black 2rem)',
          WebkitMaskImage: 'linear-gradient(to bottom, transparent, black 2rem)',
        }}
      >
        {tail}
      </pre>
    </li>
  );
}

/** One exchange: the request, then the reply. */
function Exchange({
  event,
  stackRoles,
}: {
  event: ProgressEvent;
  stackRoles: { role: string; model: string }[] | undefined;
}) {
  const role = ROLE[event.kind] ?? { label: event.kind, color: 'var(--c-text-secondary)' };
  const model = modelFor(event.kind, stackRoles);
  const bad = isBadNews(event);

  return (
    <li className="text-[11px]">
      <div className="flex items-baseline gap-1.5 mb-0.5">
        <span className="font-semibold" style={{ color: role.color }}>
          {role.label}
        </span>
        {model && (
          <span className="font-mono text-[9px]" style={{ color: 'var(--c-text-tertiary, #5A6E72)' }}>
            {model}
          </span>
        )}
        {event.attempt && event.attempt > 1 && (
          <span className="text-[9px]" style={{ color: 'var(--c-text-secondary)' }}>
            try {event.attempt}
          </span>
        )}
        <div className="flex-1" />
        {event.latency_ns ? (
          <span className="text-[9px] font-mono" style={{ color: 'var(--c-text-tertiary, #5A6E72)' }}>
            {formatDuration(event.latency_ns)}
          </span>
        ) : null}
      </div>

      {/* The ask — indented and quiet, the way a question looks before an answer. */}
      {event.ask && (
        <div
          className="mb-1 rounded px-2 py-1 leading-snug"
          style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-secondary)' }}
        >
          {event.ask}
        </div>
      )}

      {/* The reply. */}
      <div
        className="rounded px-2 py-1 leading-snug"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          borderLeft: `2px solid ${bad ? '#C85050' : role.color}`,
          color: 'var(--c-text-primary)',
        }}
      >
        {event.message && <div>{event.message}</div>}
        {event.detail && event.detail.length > 0 && (
          <ul className="mt-1 space-y-0.5" style={{ color: 'var(--c-text-secondary)' }}>
            {event.detail.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

export const BuildActivity = React.memo(function BuildActivity({
  events,
  stackRoles,
  live,
  streaming = {},
}: {
  events: ProgressEvent[];
  stackRoles: { role: string; model: string }[] | undefined;
  live: boolean;
  /** Live generation buffers keyed `${task_id}:${role}`. */
  streaming?: Record<string, string>;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  // The scroller is the panel this lives in, not a box of our own.
  //
  // This used to cap itself at 16–20rem and scroll internally, which was right
  // when the feed was wedged above the composer and wrong the moment it moved
  // into a full-height panel: a 2200px conversation peeping through a 256px
  // window, inside something that already scrolls. Nested scrollbars are the
  // reason it read as cramped. Now the panel scrolls and the feed is simply as
  // tall as it is.
  useEffect(() => {
    const end = endRef.current;
    if (!live || !end) return;

    const panel = scrollParentOf(end);
    if (panel) {
      // Follow only from the bottom. Yanking the view down while someone is
      // reading an earlier verdict is worse than not following at all.
      const atBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 48;
      if (!atBottom && !pinnedRef.current) return;
      pinnedRef.current = atBottom;
    }
    end.scrollIntoView({ block: 'end' });
  }, [events.length, live, streaming]);

  if (events.length === 0 && Object.keys(streaming).length === 0) return null;

  // Group into the separate little conversations they actually are: planning,
  // then one per task.
  const groups: { key: string; label: string; events: ProgressEvent[] }[] = [];
  for (const e of events) {
    if (e.kind === 'task_done') continue;
    if (e.kind === 'task_start') {
      groups.push({ key: e.task_id ?? String(groups.length), label: `${e.task_id} · ${e.message ?? ''}`, events: [] });
      continue;
    }
    if (groups.length === 0) groups.push({ key: 'plan', label: 'Planning', events: [] });
    groups[groups.length - 1].events.push(e);
  }

  return (
    <div
      className="pr-1"
      role="log"
      aria-label="Build activity"
      aria-live={live ? 'polite' : 'off'}
    >
      <div className="space-y-3">
        {groups
          // Keep a group that has nothing but a model mid-sentence.
          //
          // task_start creates the group and is not itself an entry, so during
          // the very first generation the group is empty — and filtering on
          // events alone hid the live output for the entire eight minutes it
          // was being produced, which is precisely the window it exists for.
          .filter(
            (g) =>
              g.events.length > 0 ||
              Object.keys(streaming).some((k) => k.startsWith(`${g.key}:`) && streaming[k]),
          )
          .map((g) => (
            <div key={g.key}>
              <div
                className="text-[9px] font-semibold uppercase tracking-[0.12em] mb-1.5"
                style={{ color: 'var(--c-text-tertiary, #5A6E72)' }}
              >
                {g.label}
              </div>
              <ul className="space-y-2 pl-2" style={{ borderLeft: '1px solid var(--c-border)' }}>
                {g.events.map((e, i) => (
                  <Exchange key={i} event={e} stackRoles={stackRoles} />
                ))}
                {Object.entries(streaming)
                  .filter(([k, text]) => k.startsWith(`${g.key}:`) && text.length > 0)
                  .map(([k, text]) => (
                    <LiveGeneration key={k} role={k.slice(g.key.length + 1)} text={text} stackRoles={stackRoles} />
                  ))}
              </ul>
            </div>
          ))}
      </div>
      <div ref={endRef} />
    </div>
  );
});
