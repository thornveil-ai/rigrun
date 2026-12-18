// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo } from 'react';
import { useToolsStore } from '@/stores/toolsStore';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// AgenticProgress — Compact progress indicator for agentic tool execution
//
// Pill-shaped: "Step 3 of 25 . Reading file..."
// Shown below the streaming message when isAgenticActive is true.
// Includes a cancel (X) button that aborts the stream.
// ---------------------------------------------------------------------------

interface AgenticProgressProps {
  onCancel: () => void;
}

export const AgenticProgress = React.memo(function AgenticProgress({
  onCancel,
}: AgenticProgressProps) {
  const isAgenticActive = useToolsStore((s) => s.isAgenticActive);
  const agenticStep = useToolsStore((s) => s.agenticStep);
  const agenticMaxSteps = useToolsStore((s) => s.agenticMaxSteps);
  const activeToolCalls = useToolsStore((s) => s.activeToolCalls);

  const handleCancel = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onCancel();
    },
    [onCancel],
  );

  // Find the currently running tool name for display
  const currentToolName = useMemo(() => {
    const running = activeToolCalls.find((tc) => tc.status === 'running');
    if (running) {
      return running.toolName
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());
    }
    return null;
  }, [activeToolCalls]);

  if (!isAgenticActive) return null;

  return (
    <div className="mt-2 flex flex-col items-start gap-1">
    <div
      className="inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium transition-opacity duration-200"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)',
        color: 'var(--c-accent)',
        opacity: isAgenticActive ? 1 : 0,
      }}
      role="status"
      aria-live="polite"
      aria-label={`Agentic step ${agenticStep} of ${agenticMaxSteps}`}
    >
      {/* Spinner */}
      <svg
        className="animate-spin shrink-0"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          strokeWidth="3"
          strokeDasharray="31 31"
          strokeLinecap="round"
        />
      </svg>

      {/* Step text */}
      <span>
        Step {agenticStep} of {agenticMaxSteps}
        {currentToolName && (
          <>
            {' \u2022 '}
            {currentToolName}
          </>
        )}
      </span>

      {/* Cancel button */}
      <button
        type="button"
        onClick={handleCancel}
        className="ml-1 flex h-4 w-4 items-center justify-center rounded-full transition-colors"
        style={{ color: 'var(--c-accent)' }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-accent) 20%, transparent)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = 'transparent';
        }}
        aria-label="Cancel agentic execution"
      >
        <svg
          className="h-3 w-3"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </div>
      <ActiveGrants />
    </div>
  );
});

// ---------------------------------------------------------------------------
// ActiveGrants
//
// P0-92: after clicking "Always Allow" there was no surface anywhere in the
// product that could tell you the permission existed, and no way to undo it
// short of restarting the backend. This row lists the grants made during this
// run, states when each expires, and revokes them.
// ---------------------------------------------------------------------------

const ActiveGrants = React.memo(function ActiveGrants() {
  const { t } = useTranslation('chat');
  const activeGrants = useToolsStore((s) => s.activeGrants);
  const revokeGrant = useToolsStore((s) => s.revokeGrant);

  if (activeGrants.length === 0) return null;

  return (
    <div
      className="flex flex-col gap-1 rounded-lg px-3 py-1.5 text-[11px]"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
        color: 'var(--c-text-secondary)',
      }}
      role="status"
      aria-live="polite"
    >
      {activeGrants.map((grant) => (
        <div key={`${grant.session_id}:${grant.tool_name}`} className="flex items-center gap-2">
          <span>
            <strong style={{ color: 'var(--c-text-primary)' }}>{grant.tool_name}</strong>{' '}
            {t('grants.runsWithoutAsking')}
            {grant.expires_at && (
              <>{t('grants.expires', { when: formatExpiry(grant.expires_at) })}</>
            )}
          </span>
          <button
            type="button"
            onClick={() => revokeGrant(grant.session_id, grant.tool_name)}
            className="rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline"
            style={{ color: 'var(--c-accent)' }}
            aria-label={t('grants.revokeLabel', { tool: grant.tool_name })}
          >
            {t('grants.revoke')}
          </button>
        </div>
      ))}
    </div>
  );
});

/** Format an RFC 3339 expiry as a local time, or pass it through unchanged. */
function formatExpiry(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
