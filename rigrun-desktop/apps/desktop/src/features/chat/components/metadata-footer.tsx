// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';

import { routingReasonCopy } from '@/lib/routing-reasons';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// useShowPerformanceStats — opt-in toggle for the TTFT / tok/s pills.
//
// Default false. Stored in localStorage at rigrun:dev:showPerfStats. The
// Settings dialog dispatches a custom event when the toggle flips so all
// mounted MetadataFooters re-render in sync.
// ---------------------------------------------------------------------------

const PERF_STORAGE_KEY = 'rigrun:dev:showPerfStats';
const PERF_CHANGED_EVENT = 'rigrun:dev:showPerfStats-changed';

function readShowPerfStats(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(PERF_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function useShowPerformanceStats(): boolean {
  // Lazy initial state pulls from localStorage once on first render, avoiding
  // the SSR/lint complaint about setState-in-effect.
  const [show, setShow] = useState<boolean>(() => readShowPerfStats());
  useEffect(() => {
    const onChange = () => setShow(readShowPerfStats());
    window.addEventListener(PERF_CHANGED_EVENT, onChange);
    window.addEventListener('storage', onChange);
    return () => {
      window.removeEventListener(PERF_CHANGED_EVENT, onChange);
      window.removeEventListener('storage', onChange);
    };
  }, []);
  return show;
}

export { PERF_STORAGE_KEY, PERF_CHANGED_EVENT };

// ---------------------------------------------------------------------------
// MetadataFooter
//
// Displays below each assistant message: tier badge, token count, and cost.
// Timestamp moved to MessageActionBar for a unified footer layout.
// ---------------------------------------------------------------------------

interface MetadataFooterProps {
  /** Routing tier label (e.g., "fast", "balanced", "quality"). */
  tier?: string | null;
  /** Total tokens (input + output). */
  tokenCount?: number | null;
  /** Cost in cents. */
  cost?: number | null;
  /** Model name that produced this response (e.g., "gemma-4-31b-abliterated"). */
  model?: string | null;
  /** Time to first token, ms. From send to first delta — includes retrieval lag. */
  ttftMs?: number | null;
  /** Output throughput: completion tokens / total wall time, tokens per second. */
  tokensPerSec?: number | null;
  /**
   * The routing decision the server reported for this turn, as persisted in the
   * message's metadata bag (P0-104). Absent on messages written before the
   * provenance was recorded, and on turns that never reached the router.
   */
  routing?: { reason?: string; override?: boolean; tier?: string } | null;
}

/**
 * Read the routing block out of a message's metadata bag.
 *
 * Metadata is untyped JSON from the store, so every field is checked rather
 * than asserted: a message whose metadata is a string, an array, or carries a
 * `routing` of the wrong shape must render no routing line, not a crash and not
 * `[object Object]`.
 */
export function routingFromMetadata(
  metadata: unknown,
): { reason?: string; override?: boolean; tier?: string } | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const raw = (metadata as Record<string, unknown>).routing;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const reason = typeof r.reason === 'string' ? r.reason : undefined;
  const tier = typeof r.tier === 'string' ? r.tier : undefined;
  const override = typeof r.override === 'boolean' ? r.override : undefined;
  if (reason === undefined && tier === undefined && override === undefined) return null;
  return { reason, tier, override };
}

/**
 * Render an elapsed-ms value as the most readable unit. The retrieval+
 * generation path can range from ~150ms (warm local) to ~30s (cold rolling-
 * memory), so we adapt: ms for under a second, seconds with one decimal
 * otherwise. Always uses tabular-nums on the consumer side.
 */
function formatLatency(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Trim noisy prefixes from model identifiers so the footer doesn't shout
 * the full vendor path. Examples:
 *   "openai/gpt-4o-mini" -> "gpt-4o-mini"
 *   "google/gemma-4-31b-abliterated" -> "gemma-4-31b-abliterated"
 *   "gemma-4-31b-ctf-killchain-v22" -> "gemma-4-31b-ctf-killchain-v22"
 */
function shortenModel(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash >= 0 ? name.slice(slash + 1) : name;
}

// FINISH.md P0-104. This map used to be keyed `fast` / `balanced` / `quality`
// -- three words the server has never emitted. `routing_info.tier` and
// `Message.tier` carry router.Tier's own vocabulary (Cache, Local, Auto, Cloud,
// Haiku, Sonnet, Opus, GPT-4o), so `TIER_COLORS[tier]` was always undefined and
// the badge below, guarded on `tier && tierColor`, rendered NOTHING for every
// real tier. A tier badge that cannot display any tier the product produces is
// indistinguishable from no tier badge, which is what the user actually saw.
//
// Keyed lowercase and looked up lowercased so a casing difference between the
// SSE event and the stored field is not a second way to render nothing.
/**
 * Tiers that are the expected, unremarkable case and so are not painted.
 *
 * Owner, 2026-09-23. Everything else -- Cloud, Haiku, Sonnet, Opus, GPT-4o --
 * still paints, because "this one left your machine" is the fact the badge
 * exists to carry.
 */
const QUIET_TIERS = new Set(['local', 'cache']);

const TIER_COLORS: Record<string, string> = {
  cache: 'bg-tier-local/15 text-tier-local',
  local: 'bg-tier-local/15 text-tier-local',
  auto: 'bg-security-consentAmber/15 text-security-consentAmber',
  cloud: 'bg-tier-premium/15 text-tier-premium',
  haiku: 'bg-tier-premium/15 text-tier-premium',
  sonnet: 'bg-tier-premium/15 text-tier-premium',
  opus: 'bg-tier-premium/15 text-tier-premium',
  'gpt-4o': 'bg-tier-premium/15 text-tier-premium',
};

export const MetadataFooter = React.memo(function MetadataFooter({
  tier,
  tokenCount,
  cost,
  model,
  ttftMs,
  tokensPerSec,
  routing,
}: MetadataFooterProps) {
  const { t } = useTranslation('chat');
  const rawTierLabel = tier ?? routing?.tier ?? null;
  // Owner, 2026-09-23. `Local` and `Cache` are the expected case and the badge
  // said so on every single message. What is worth a permanent pixel is the
  // EXCEPTION: a message that left this computer. Those tiers still paint.
  const tierLabel =
    rawTierLabel && !QUIET_TIERS.has(rawTierLabel.toLowerCase()) ? rawTierLabel : null;
  const tierColor = tierLabel ? TIER_COLORS[tierLabel.toLowerCase()] ?? null : null;
  const shortModel = model ? shortenModel(model) : null;

  // P0-104: the reason the turn went where it went, on the turn itself.
  //
  // Shown only when the server said it OVERRODE the request, because that is
  // the case where the route is not the one the user picked and is therefore
  // the case they need told. An un-overridden turn is already fully described
  // by the tier badge and the model name beside it.
  //
  // This reads persisted metadata, so it survives a reload. The toast it
  // duplicates does not: it lives four seconds and only on the machine that
  // happened to be watching.
  const routingLine = React.useMemo(() => {
    if (!routing?.override || !routing.reason) return null;
    const copy = routingReasonCopy(routing.reason, routing.tier ?? tier ?? undefined);
    // The keys are written out as LITERAL t() calls rather than `t(copy.key)`.
    //
    // scripts/i18n-gate.mjs is an AST pass over .tsx and cannot follow a
    // dynamic key, so a key referenced only through a variable reads to it as a
    // key nothing renders. That is the rot check working, not a false positive:
    // the gate exists because 51 of 325 keys had quietly stopped matching any
    // string in the source, and "it's referenced dynamically somewhere" is
    // exactly the excuse that would have let those 51 through.
    //
    // ROUTING_REASON_KEYS is every key routingReasonCopy can return, and
    // routing-reasons.test.ts asserts this table covers all of them — so
    // adding a reason there and forgetting it here fails a test rather than
    // rendering the raw key to a user.
    const rendered: Record<string, string> = {
      'routing.classification': t('routing.classification'),
      'routing.paranoid': t('routing.paranoid'),
      'routing.auditUnavailable': t('routing.auditUnavailable'),
      'routing.cloudNotConfigured': t('routing.cloudNotConfigured'),
      'routing.unknownWithTier': t('routing.unknownWithTier', copy.values),
      'routing.unknown': t('routing.unknown', copy.values),
    };
    return rendered[copy.key] ?? copy.fallback;
  }, [routing, tier, t]);
  // DUMB-USER H1: TTFT + tok/s are developer-mode stats. Off by default;
  // enable via Settings > General > "Show per-message latency stats".
  const showPerf = useShowPerformanceStats();
  const showTtft = showPerf && typeof ttftMs === 'number' && ttftMs > 0;
  const showTps = showPerf && typeof tokensPerSec === 'number' && tokensPerSec > 0;

  const hasAnyMeta =
    tierLabel ||
    tokenCount ||
    (cost !== null && cost !== undefined) ||
    // `shortModel` paints nothing by itself now, so it must not be what keeps
    // this footer alive -- that renders a bare empty row on every message.
    showTtft ||
    showTps ||
    routingLine;

  // Render nothing if there's no metadata to show
  if (!hasAnyMeta) return null;

  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-2 text-[11px]"
      style={{ color: 'var(--c-text-secondary)' }}
      title={model ?? undefined}
    >
      {/* Tier badge */}
      {tierLabel && tierColor && (
        <span
          className={`inline-flex rounded-full px-2 py-0.5 font-medium ${tierColor}`}
        >
          {tierLabel}
        </span>
      )}

      {/* Token count */}
      {typeof tokenCount === 'number' && tokenCount > 0 && (
        <span className="tabular-nums">
          {tokenCount.toLocaleString()} {tokenCount === 1 ? 'token' : 'tokens'}
        </span>
      )}

      {/* Cost */}
      {typeof cost === 'number' && cost > 0 && (
        <span className="tabular-nums">${(cost / 100).toFixed(4)}</span>
      )}

      {/* The model chip was here. Owner, 2026-09-23: it is on every message
          and says the same thing every time, so it read as clutter rather
          than as information. The identity is NOT discarded -- it is this
          row's title, one hover away, and it stays in the message metadata. */}

      {/* TTFT — time to first token. Useful diagnostic for the
          rolling-memory retrieval window. */}
      {showTtft && (
        <span className="tabular-nums" title="Time to first token">
          TTFT {formatLatency(ttftMs as number)}
        </span>
      )}

      {/* tok/s — output throughput. */}
      {showTps && (
        <span className="tabular-nums" title="Output tokens per second">
          {(tokensPerSec as number).toFixed(1)} tok/s
        </span>
      )}

      {/* Where this answer went, and why it was not where you asked.
          P0-104: persisted with the message, so it is still here after a
          reload — unlike the four-second toast this replaces. */}
      {routingLine && (
        <span
          className="inline-flex w-full items-center gap-1"
          data-testid="message-routing-reason"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {routingLine}
        </span>
      )}
    </div>
  );
});
