// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { useToolsStore } from '@/stores/toolsStore';
import { useSidebarStore } from '@/stores/sidebarStore';

export const ComposerToolApprovalChip = React.memo(function ComposerToolApprovalChip() {
  const { t } = useTranslation('chat');
  const toolsEnabled = useToolsStore((s) => s.toolsEnabled);
  const mode = useToolsStore((s) => s.toolApprovalMode);
  const fetchMode = useToolsStore((s) => s.fetchToolApprovalMode);

  useEffect(() => {
    void fetchMode();
  }, [fetchMode]);

  if (!toolsEnabled && mode === 'ask') {
    return null;
  }

  const label =
    mode === 'all'
      ? t('toolApproval.chipNever')
      : mode === 'sandboxed'
        ? t('toolApproval.chipSandboxed')
        : t('toolApproval.chipAsk');

  const isElevated = mode !== 'ask';

  return (
    <button
      type="button"
      onClick={() => useSidebarStore.getState().openSettings('capabilities')}
      aria-label={label}
      title={t('toolApproval.chipTitle')}
      data-testid="composer-tool-approval-chip"
      data-approval-mode={mode}
      className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
      style={{
        backgroundColor: isElevated
          ? 'color-mix(in srgb, var(--c-warning) 15%, transparent)'
          : 'var(--c-bg-hover)',
        color: isElevated ? 'var(--c-warning)' : 'var(--c-text-secondary)',
      }}
    >
      <svg
        className="h-3 w-3"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
      {label}
    </button>
  );
});
