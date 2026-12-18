// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Wired capability defaults (Phase 1 credibility scrub).
//
// The Settings → Capabilities tab persists rigrun:cap:* keys as JSON. For a
// long time NOTHING outside the tab read them — every toggle was UI theater.
// The two keys below are now genuinely wired: the composer reads them as the
// INITIAL state for its per-message Web Search / Tools toggles, so the tab
// sets defaults for new conversations and the composer pill still overrides
// per message. Keys not listed here remain unwired; the tab labels those
// sections "Preview" so nobody mistakes a stored preference for enforcement.

export const CAP_WEB_SEARCH_KEY = 'rigrun:cap:webSearch';
export const CAP_CODE_EXEC_KEY = 'rigrun:cap:codeExec';
export const CAP_MAX_TOKENS_KEY = 'rigrun:cap:maxTokens';
export const CAPABILITY_PREF_EVENT = 'rigrun:capability-pref-change';

/**
 * Read a boolean capability default. Values are JSON-encoded by the
 * capabilities tab (writeStorage uses JSON.stringify), so parse the same
 * way and treat anything but `true` as false.
 */
export function readCapability(key: string, fallback: boolean): boolean {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) === true;
  } catch {
    return fallback;
  }
}

/**
 * Persist a boolean capability preference and notify same-window subscribers
 * (composer and Settings > Capabilities) so both stay in sync (M5).
 */
export function writeCapability(key: string, value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    window.dispatchEvent(new CustomEvent(CAPABILITY_PREF_EVENT, { detail: { key, value } }));
  } catch {
    /* preference only */
  }
}

// ---------------------------------------------------------------------------
// Research depth (P3-171)
// ---------------------------------------------------------------------------

/**
 * Where the composer remembers the research depth the user last chose.
 *
 * Unlike the rigrun:cap:* keys above this is not a capability toggle, but it
 * belongs in the same file for the same reason: a preference written in one
 * place and read in another is how a control ends up storing a value nothing
 * consults. There is exactly one reader (the composer) and one writer (the
 * composer's depth selector), and both go through the two functions below.
 */
export const RESEARCH_DEPTH_KEY = 'rigrun:research:depth';

const RESEARCH_DEPTHS = ['quick', 'standard', 'deep'] as const;
export type StoredResearchDepth = (typeof RESEARCH_DEPTHS)[number];

/** Read the remembered research depth, or the supplied fallback. */
export function readResearchDepth(fallback: StoredResearchDepth): StoredResearchDepth {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(RESEARCH_DEPTH_KEY);
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    return (RESEARCH_DEPTHS as readonly string[]).includes(parsed as string)
      ? (parsed as StoredResearchDepth)
      : fallback;
  } catch {
    return fallback;
  }
}

/** Remember a research depth. Never throws — a full or blocked localStorage
 *  costs the preference, not the send. */
export function writeResearchDepth(depth: StoredResearchDepth): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(RESEARCH_DEPTH_KEY, JSON.stringify(depth));
  } catch {
    /* preference only */
  }
}

// ---------------------------------------------------------------------------
// Maximum response length (PARITY 8.10)
// ---------------------------------------------------------------------------

/**
 * The stops the Response Length slider offers, in tokens.
 *
 * `NO_LIMIT` is first and is the default, because it is what the product
 * actually did while the slider was inert: nothing was capped. Defaulting to a
 * number instead would turn switching the control on into a silent ceiling on
 * every answer, which is the opposite of the fix.
 *
 * Discrete stops rather than a linear range: the useful values are far apart
 * (a 1k cap and a 16k cap are different intentions, 3,328 vs 3,584 is not),
 * and a range input over an index gives keyboard and screen-reader users the
 * same list a menu would.
 */
export const MAX_TOKENS_NO_LIMIT = 0;
export const MAX_TOKENS_STOPS: readonly number[] = [
  MAX_TOKENS_NO_LIMIT,
  1024,
  2048,
  4096,
  8192,
  16384,
];

/**
 * Read the chosen response-length cap in tokens, or `MAX_TOKENS_NO_LIMIT`.
 *
 * A value that is not one of the stops is discarded rather than clamped. The
 * key held a free 256..4096 range for as long as the slider did nothing, so a
 * stored 3,328 is a number the product never honoured and never promised; the
 * honest reading of it is no choice at all, not the nearest stop.
 */
export function readMaxTokens(): number {
  if (typeof window === 'undefined') return MAX_TOKENS_NO_LIMIT;
  try {
    const raw = localStorage.getItem(CAP_MAX_TOKENS_KEY);
    if (raw === null) return MAX_TOKENS_NO_LIMIT;
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'number' && MAX_TOKENS_STOPS.includes(parsed)
      ? parsed
      : MAX_TOKENS_NO_LIMIT;
  } catch {
    return MAX_TOKENS_NO_LIMIT;
  }
}
