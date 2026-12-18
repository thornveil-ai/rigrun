// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';

// ---------------------------------------------------------------------------
// StreamingPhaseIndicator
//
// The "the assistant is working on it" placeholder. Shown inside an empty
// assistant bubble between message send and first token arrival. Three
// bouncing dots are the always-on baseline; the label rotates with
// elapsed time so the user knows WHAT'S happening during the wait.
//
// A silent indicator during a long wait feels dead, so the label escalates
// with elapsed time. What it must NOT do is claim a specific activity it has
// no evidence for.
//
// The previous version asserted "Recalling memory…" for every wait between
// 2s and 8s, and "Generating response…" after that — both purely from a
// timer, with no signal from the backend. Point the app at a reasoning model
// (Nemotron 3 Super) or any slower backend and every single request sits in
// the 2–8s window, so the UI told the user "Recalling memory" on requests
// where no memory lookup happened at all. A progress label that is wrong is
// worse than no label: it trains the user to ignore it.
//
// Labels are now activity-neutral unless the caller passes a real `phase`
// derived from actual stream events. "Thinking" is honest for any wait
// before the first token — the model is, in fact, thinking.
//
// Phases:
//   0–2.0s  : dots only (don't be presumptuous; most replies start by now)
//   2.0s+   : "Thinking…"
//   20s+    : "Still thinking…" (long wait; reassure rather than re-assert)
//
// When reasoning deltas arrive, the ThinkingBlock takes over and renders the
// model's actual chain of thought — at that point this placeholder is gone
// and the user sees real streamed content instead of a spinner.
// ---------------------------------------------------------------------------

export type StreamPhase = 'waiting' | 'thinking' | 'recalling-memory' | 'generating';

// ---------------------------------------------------------------------------
// DELIBERATE ZERO-PRODUCER PROPS -- FINISH.md P0-3161, and this is the
// declaration the row asks for.
// ---------------------------------------------------------------------------
//
// `phase` HAS NO PRODUCER ANYWHERE IN THE RENDERER, not merely no caller.
// [[P3-226]] named it "neither wired nor deleted"; 71D measured why it cannot
// be wired without first building a feature. The three server events
// `wiring-gate.mjs:469-484` documents as its other half -- `moa_status`,
// `entropy_status` and `verify_status` -- occur ZERO times in
// `apps/desktop/src`, tests included. There is no phase signal to pass, so
// "wire it up" is not a smaller task than "build the feature".
//
// DECLARED RATHER THAN DELETED, and the reasoning is the row's own: the
// component is NOT broken. With no props it falls back to the elapsed-time
// labels and renders correctly, which is what its single call site
// (`message-bubble.tsx:664`) relies on. Deleting `phase` would also delete the
// two activity labels -- "Recalling memory", "Generating response" -- that this
// file's header spends thirty lines explaining must only ever be shown on real
// evidence. Re-deriving that reasoning later is the expensive part; the four
// lines of type are not.
//
// WHAT WOULD MAKE DELETION RIGHT: if the MoA / entropy / verify stream events
// are decided against, this seam has no future producer and should go with
// them. That is a product call about a feature nobody has built, which is why
// [[P0-3161]] declined to take it and why this declaration does not take it
// either. It records the measurement so the next reader starts from fact.
//
// NOT A CLAIM THAT THE PROPS ARE USED. `dotColor` is in the same position:
// one call site, passing neither. It is kept for the same reason -- the
// default is a token lookup, and a caller rendering this on a non-default
// surface needs the override.
interface StreamingPhaseIndicatorProps {
  /**
   * Optional override for the dot color (defaults to muted secondary).
   *
   * P0-3161: no caller passes this today. See the block above.
   */
  dotColor?: string;
  /**
   * Real, observed phase. Pass this whenever the caller actually knows what
   * the backend is doing (e.g. a memory-retrieval event fired). When omitted,
   * the component falls back to neutral time-based labels and does NOT guess
   * at an activity.
   *
   * P0-3161: no caller passes this today, and no producer for it exists. See
   * the block above.
   */
  phase?: StreamPhase;
}

const THINKING_AT_MS = 2_000;
const STILL_THINKING_AT_MS = 20_000;

const PHASE_STYLES = `
@keyframes rr-typing-bounce {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.4; }
  30% { transform: translateY(-4px); opacity: 1; }
}
.rr-typing-dot {
  animation: rr-typing-bounce 1.4s ease-in-out infinite;
}
.rr-phase-label {
  font-size: 0.75rem;
  line-height: 1rem;
  opacity: 0;
  animation: rr-phase-fade-in 320ms ease-out forwards;
}
@keyframes rr-phase-fade-in {
  from { opacity: 0; transform: translateX(-2px); }
  to   { opacity: 1; transform: translateX(0); }
}
`;

export const StreamingPhaseIndicator = React.memo(
  function StreamingPhaseIndicator({ dotColor, phase }: StreamingPhaseIndicatorProps) {
    const [elapsedPhase, setElapsedPhase] = useState<'dots' | 'thinking' | 'still'>('dots');
    const color = dotColor ?? 'var(--c-text-secondary)';

    useEffect(() => {
      const tThinking = setTimeout(() => setElapsedPhase('thinking'), THINKING_AT_MS);
      const tStill = setTimeout(() => setElapsedPhase('still'), STILL_THINKING_AT_MS);
      return () => {
        clearTimeout(tThinking);
        clearTimeout(tStill);
      };
    }, []);

    // An observed phase always wins over the timer. The timer only ever
    // produces activity-neutral text.
    const label = phase
      ? {
          waiting: null,
          thinking: 'Thinking…',
          'recalling-memory': 'Recalling memory…',
          generating: 'Generating response…',
        }[phase]
      : elapsedPhase === 'thinking'
        ? 'Thinking…'
        : elapsedPhase === 'still'
          ? 'Still thinking…'
          : null;

    // Key the fade animation on whatever is actually driving the label.
    const animKey = phase ?? elapsedPhase;

    return (
      <div
        className="flex items-center gap-2 py-1"
        role="status"
        aria-live="polite"
        aria-label={label ?? 'Waiting for a response'}
      >
        <style>{PHASE_STYLES}</style>
        <span className="flex items-center gap-1" aria-hidden="true">
          <span
            className="rr-typing-dot h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: color, animationDelay: '0ms' }}
          />
          <span
            className="rr-typing-dot h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: color, animationDelay: '150ms' }}
          />
          <span
            className="rr-typing-dot h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: color, animationDelay: '300ms' }}
          />
        </span>
        {label && (
          // Keyed on phase so each new label gets its own fade-in animation
          // instead of just swapping text in place.
          <span
            key={animKey}
            className="rr-phase-label"
            style={{ color }}
          >
            {label}
          </span>
        )}
      </div>
    );
  },
);
