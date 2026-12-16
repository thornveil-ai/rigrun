// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useConversationStore } from '@/stores/conversationStore';
import { apiFetch } from '@/lib/api';

// ---------------------------------------------------------------------------
// SettingsUsageTab
//
// Usage analytics panel: session token counts, model usage breakdown, and the
// input/output token split. Every number here comes from a measurement.
//
// FINISH.md P0-223 — WHAT THIS PANEL USED TO DO, AND WHY IT WAS WORSE THAN
// SHOWING NOTHING.
//
// It read `total_tokens` from /streaming/metrics, which it correctly got, and
// then fabricated everything else on top of it:
//
//   inputTokens:  Math.round(sessionTokens * 0.64)
//   outputTokens: Math.round(sessionTokens * 0.36)
//   sessionTokens: metrics?.total_tokens || totalMessages * 200
//   sessionSaved:  sessionTokens * 0.000015
//   tokenBudget:   100_000
//
// A fixed 64/36 ratio is not a measurement of anything. 200 tokens per message
// is not a measurement of anything. $15 per million tokens is not a price any
// model in this product charges. 100,000 is not a limit that exists. All four
// were rendered as tabular numerals next to real ones, and the split carried an
// "(estimated)" heading — a disclaimer of exactly the shape that makes an
// invention read as a rounded truth.
//
// The honest split was never far away: every call site of the server's
// TokensDelivered already had both halves in scope as separate variables and
// was summing them on the way in. `StreamMetrics` now counts them separately
// and /streaming/metrics carries `total_prompt_tokens` and
// `total_completion_tokens`.
//
// The savings figure had no such path. Comparing local inference against a
// cloud bill requires naming a cloud MODEL to compare against, and picking one
// silently is the same invention wearing a different number. So the dollar
// figure is gone rather than re-derived; `internal/pricing` has real per-model
// rates if a future version wants to offer that comparison against a model the
// user chooses.
//
// The rule this file now follows: A DISPLAYED NUMBER IS MEASURED OR ABSENT.
// Absent says so, in words, where the number used to be.
// ---------------------------------------------------------------------------

const MODEL_COLORS: Record<string, string> = {
  default: 'var(--c-accent)',
};
const PALETTE = ['var(--c-accent)', '#B05EC2', '#E0A852', '#5EC269', '#5EAEC2', '#E05252'];

function formatReplyCount(count: number): string {
  return count === 1 ? '1 reply' : `${count} replies`;
}

interface MetricsData {
  total_tokens?: number;
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_events?: number;
}

/**
 * What we know about the server's token counters.
 *
 * Three states, not two. `loading` and `unavailable` render differently
 * because "we have not asked yet" and "we asked and got nothing" are different
 * facts, and collapsing them is how a fetch that always fails looks like a
 * quiet zero.
 */
type MetricsState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ok'; data: MetricsData };

export const SettingsUsageTab = React.memo(function SettingsUsageTab() {
  const activeConversation = useConversationStore((s) => s.activeConversation);
  const messages = useConversationStore((s) => s.messages);
  const [metrics, setMetrics] = useState<MetricsState>({ status: 'loading' });

  // Fetch streaming metrics from backend.
  useEffect(() => {
    let cancelled = false;
    apiFetch<MetricsData>('/streaming/metrics')
      .then((d) => {
        if (!cancelled) setMetrics({ status: 'ok', data: d });
      })
      .catch(() => {
        // The failure is RECORDED, not swallowed. The previous version caught
        // and discarded it, so a server that never answered rendered the same
        // as one reporting zero.
        if (!cancelled) setMetrics({ status: 'unavailable' });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Aggregate model usage from conversations and active conversation messages.
  // These counts ARE measured — they are assistant messages in the store.
  const modelBreakdown = useMemo(() => {
    const modelCounts: Record<string, number> = {};
    for (const msg of messages) {
      if (msg.role === 'assistant') {
        const model = msg.model || activeConversation?.model || 'Unknown';
        modelCounts[model] = (modelCounts[model] || 0) + 1;
      }
    }
    return Object.entries(modelCounts)
      .sort(([, a], [, b]) => b - a)
      .map(([model, count], i) => ({
        model,
        messages: count,
        color: MODEL_COLORS[model] || PALETTE[i % PALETTE.length],
      }));
  }, [activeConversation, messages]);

  const sessionTokens = metrics.status === 'ok' ? metrics.data.total_tokens : undefined;

  // The split is present only when BOTH halves came back. A server that
  // reports a total and no breakdown gets a stated absence, never a ratio.
  const promptTokens = metrics.status === 'ok' ? metrics.data.total_prompt_tokens : undefined;
  const completionTokens =
    metrics.status === 'ok' ? metrics.data.total_completion_tokens : undefined;
  const hasSplit = typeof promptTokens === 'number' && typeof completionTokens === 'number';
  const splitTotal = hasSplit ? promptTokens + completionTokens : 0;
  const inputPercent = hasSplit && splitTotal > 0 ? (promptTokens / splitTotal) * 100 : 0;

  const maxMessages = Math.max(...modelBreakdown.map((m) => m.messages), 1);

  return (
    <div className="flex flex-col gap-6">
      {/* Session tokens — the measured counter, with no invented denominator. */}
      <UsageSection title="Session Tokens">
        <div className="flex items-center justify-between px-4 py-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              Tokens streamed
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              Chat replies only, since RigRun last started. Research and chat titles are not counted.
            </span>
          </div>
          {typeof sessionTokens === 'number' ? (
            <span
              className="text-sm font-semibold tabular-nums"
              style={{ color: 'var(--c-text-primary)' }}
            >
              {sessionTokens.toLocaleString()}
            </span>
          ) : (
            <NotMeasured state={metrics.status} />
          )}
        </div>
      </UsageSection>

      {/* Local models cost nothing. That is a fact; the dollar figure that used
          to sit here was not. */}
      <UsageSection title="Spend">
        <div className="flex items-center justify-between px-4 py-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              Paid API spend
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              No paid API calls
            </span>
          </div>
          <span className="text-sm font-semibold tabular-nums" style={{ color: '#5EC269' }}>
            $0
          </span>
        </div>
      </UsageSection>

      {/* Replies in this chat */}
      <UsageSection title="Replies in this chat">
        {modelBreakdown.length === 0 ? (
          <div className="px-4 py-3">
            <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
              No replies in this chat yet
            </span>
          </div>
        ) : (
          modelBreakdown.map((m) => {
            const barWidth = (m.messages / maxMessages) * 100;
            return (
              <div
                key={m.model}
                className="flex flex-col gap-1.5 px-4 py-2.5"
                style={{ borderBottom: '1px solid var(--c-border)' }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
                    {m.model}
                  </span>
                  <span
                    className="text-[10px] tabular-nums"
                    style={{ color: 'var(--c-text-secondary)' }}
                  >
                    {formatReplyCount(m.messages)}
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full"
                  style={{ backgroundColor: 'var(--c-bg-hover)' }}
                  role="meter"
                  aria-valuenow={m.messages}
                  aria-valuemin={0}
                  aria-valuemax={maxMessages}
                  aria-label={`${m.model} usage`}
                >
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${barWidth}%`, backgroundColor: m.color }}
                  />
                </div>
              </div>
            );
          })
        )}
      </UsageSection>

      {/* Token Breakdown — measured, or stated as absent. Never a ratio. */}
      <UsageSection title="Token Breakdown">
        {hasSplit ? (
          <div className="flex flex-col gap-3 px-4 py-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm"
                  style={{ backgroundColor: 'var(--c-accent)' }}
                />
                <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
                  Input tokens
                </span>
              </div>
              <span
                className="text-xs tabular-nums"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                {promptTokens.toLocaleString()}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm"
                  style={{ backgroundColor: '#B05EC2' }}
                />
                <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
                  Output tokens
                </span>
              </div>
              <span
                className="text-xs tabular-nums"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                {completionTokens.toLocaleString()}
              </span>
            </div>
            <div
              className="flex h-3 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--c-bg-hover)' }}
              role="meter"
              aria-valuenow={promptTokens}
              aria-valuemin={0}
              aria-valuemax={splitTotal}
              aria-label="Input versus output token ratio"
            >
              <div
                className="h-full transition-all"
                style={{
                  width: `${inputPercent}%`,
                  backgroundColor: 'var(--c-accent)',
                  borderRadius: '9999px 0 0 9999px',
                }}
              />
              <div
                className="h-full transition-all"
                style={{
                  width: `${100 - inputPercent}%`,
                  backgroundColor: '#B05EC2',
                  borderRadius: '0 9999px 9999px 0',
                }}
              />
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
              Input / output split
            </span>
            <NotMeasured state={metrics.status} />
          </div>
        )}
      </UsageSection>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Shared sub-components
// ---------------------------------------------------------------------------

/**
 * What goes where a number would be when there is no number.
 *
 * Deliberately not a zero and not a dash: both read as a measurement. The
 * three states say which of the three things actually happened.
 */
function NotMeasured({ state }: { state: MetricsState['status'] }) {
  const label =
    state === 'loading'
      ? 'Reading…'
      : state === 'unavailable'
        ? 'Server did not answer'
        : 'Not reported by this server';
  return (
    <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
      {label}
    </span>
  );
}

function UsageSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h3
        className="text-xs font-semibold uppercase tracking-wider"
        style={{ color: 'var(--c-text-secondary)' }}
      >
        {title}
      </h3>
      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        {children}
      </div>
    </div>
  );
}
