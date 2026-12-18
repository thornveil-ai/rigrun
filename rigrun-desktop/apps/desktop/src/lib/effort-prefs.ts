// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Response effort default.
//
// Controls how hard a reasoning model is asked to work when a conversation
// has not selected a depth of its own. Sent to the backend as
// `thinking_depth`, which selects the <effort> block in the system prompt
// (see server.go: effortGuidance).
//
// WIRED, not stored-and-ignored. `useSendMessage` reads this on every send
// and puts it on the request whenever the model selector has not already
// specified a depth. Following the rule set out in capability-prefs.ts: a
// preference that nothing reads is UI theater, so either it reaches the wire
// or the section gets labeled Preview. This one reaches the wire.
//
// Why it is a setting at all: the guidance is genuinely workload-dependent.
// "Match response length to question complexity. Simple = 1-3 sentences." is
// correct for a small local model that rambles, and actively harmful for a
// 120B reasoner — measured on nemotron-3-super, that one line cut the
// THINKING pass by 7.3x (4037 -> 553 characters of reasoning). Both behaviors
// are wanted; which one depends on the model and the moment.

export const EFFORT_KEY = 'rigrun:effort';

export type EffortMode = 'adaptive' | 'quick' | 'standard' | 'deep';

/** Wire values must match the Go constants in server.go (EffortQuick, ...). */
export const EFFORT_MODES: EffortMode[] = ['adaptive', 'quick', 'standard', 'deep'];

export const EFFORT_LABELS: Record<EffortMode, string> = {
  adaptive: 'Adaptive (recommended)',
  quick: 'Quick',
  standard: 'Standard',
  deep: 'Thorough',
};

export const EFFORT_DESCRIPTIONS: Record<EffortMode, string> = {
  adaptive:
    'Decide per message. Greetings and quick lookups answer immediately; design, debugging, and build requests get the full reasoning pass.',
  quick:
    'Answer efficiently. Minimal reasoning, no alternatives or edge cases unless correctness depends on them. Fastest.',
  standard:
    'Think before answering and let the question set the depth. States the approach and the main trade-off.',
  deep:
    'Reason thoroughly. Covers alternatives rejected, failure modes, and stated uncertainty. Slower, and free on local hardware.',
};

/**
 * The default when nothing is stored.
 *
 * "adaptive" because a single fixed effort is wrong in both directions. Pinned
 * to deep, "what port does HTTPS use?" burns ~192 completion tokens reasoning
 * to emit three characters — a latency floor on every trivial turn. Pinned to
 * quick, a system-design question gets a shallow answer from a model that
 * could have done the work for free.
 *
 * The backend has its own RIGRUN_DEFAULT_EFFORT for deployment-wide policy.
 */
export const DEFAULT_EFFORT: EffortMode = 'adaptive';

function isEffortMode(value: unknown): value is EffortMode {
  return (
    value === 'adaptive' || value === 'quick' || value === 'standard' || value === 'deep'
  );
}

/** Read the stored effort default. Returns DEFAULT_EFFORT when unset or invalid. */
export function readEffort(): EffortMode {
  if (typeof window === 'undefined') return DEFAULT_EFFORT;
  try {
    const raw = localStorage.getItem(EFFORT_KEY);
    if (raw === null) return DEFAULT_EFFORT;
    // Stored as a JSON string by the settings tab; tolerate a bare string too
    // so a hand-edited value does not silently reset to the default.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    return isEffortMode(parsed) ? parsed : DEFAULT_EFFORT;
  } catch {
    return DEFAULT_EFFORT;
  }
}

/** Persist the effort default. */
export function writeEffort(mode: EffortMode): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(EFFORT_KEY, JSON.stringify(mode));
  } catch {
    /* storage full or blocked — the in-session value still applies */
  }
}

// ---------------------------------------------------------------------------
// Agent iteration budget
//
// How many tool-use rounds an agentic turn may take. The server used to hold
// this as a compile-time constant of 25, which suits answering a question with
// a handful of tool calls and does not suit building something: writing a
// twenty-file project costs at least twenty iterations before a single mistake
// is corrected, so the loop stopped mid-build and reported completion.
//
// It is a request parameter now (max_iterations), but the desktop never sent
// one, so everybody got the default regardless. This is the control for it.
// ---------------------------------------------------------------------------

/** localStorage key for the agent iteration budget. */
export const AGENT_ITERATIONS_KEY = 'rigrun:agentIterations';

/** Server default when the request omits max_iterations. */
export const DEFAULT_AGENT_ITERATIONS = 100;

/**
 * Server-side ceiling (AgenticMaxIterationsCeiling). A request above this is
 * rejected, so the UI must not offer it.
 */
export const MAX_AGENT_ITERATIONS = 500;

/** Below this the loop cannot finish anything worth calling agentic. */
export const MIN_AGENT_ITERATIONS = 5;

/** Presets offered in settings, with what each is actually for. */
export const AGENT_ITERATION_PRESETS: { value: number; label: string; description: string }[] = [
  { value: 25, label: 'Short', description: 'A question answered with a few tool calls. The old fixed limit.' },
  { value: 100, label: 'Standard', description: 'Multi-file work with room to correct mistakes. Default.' },
  { value: 250, label: 'Long', description: 'Whole applications, or work that iterates against test output.' },
  { value: 500, label: 'Maximum', description: 'The server ceiling. Only bounded by the loop timeout beyond this.' },
];

/**
 * Read the stored iteration budget, clamped to what the server accepts.
 *
 * Clamping rather than rejecting: a value left over from a build with
 * different bounds should degrade to the nearest legal one, not silently reset
 * a deliberate choice to the default.
 */
export function readAgentIterations(): number {
  if (typeof window === 'undefined') return DEFAULT_AGENT_ITERATIONS;
  try {
    const raw = localStorage.getItem(AGENT_ITERATIONS_KEY);
    if (raw === null) return DEFAULT_AGENT_ITERATIONS;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    const n = typeof parsed === 'number' ? parsed : Number(parsed);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_AGENT_ITERATIONS;
    return Math.min(MAX_AGENT_ITERATIONS, Math.max(MIN_AGENT_ITERATIONS, Math.round(n)));
  } catch {
    return DEFAULT_AGENT_ITERATIONS;
  }
}

/** Persist the iteration budget, clamped to the server's accepted range. */
export function writeAgentIterations(value: number): void {
  if (typeof window === 'undefined') return;
  const clamped = Math.min(
    MAX_AGENT_ITERATIONS,
    Math.max(MIN_AGENT_ITERATIONS, Math.round(value)),
  );
  try {
    localStorage.setItem(AGENT_ITERATIONS_KEY, JSON.stringify(clamped));
  } catch {
    /* storage full or blocked — the in-session value still applies */
  }
}
