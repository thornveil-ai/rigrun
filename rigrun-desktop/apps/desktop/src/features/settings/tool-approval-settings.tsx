// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { useToolsStore, type ToolApprovalMode } from '@/stores/toolsStore';

export const ToolApprovalSettings = React.memo(function ToolApprovalSettings() {
  const { t } = useTranslation('settings');
  const mode = useToolsStore((s) => s.toolApprovalMode);
  const fetchMode = useToolsStore((s) => s.fetchToolApprovalMode);
  const saveMode = useToolsStore((s) => s.setToolApprovalMode);

  const [busy, setBusy] = useState(false);
  const [confirmingNever, setConfirmingNever] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    void fetchMode();
  }, [fetchMode]);

  const applyMode = useCallback(
    async (next: ToolApprovalMode) => {
      setBusy(true);
      setSaveError(null);
      try {
        await saveMode(next);
        setConfirmingNever(false);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        setSaveError(detail);
      } finally {
        setBusy(false);
      }
    },
    [saveMode],
  );

  const handleSelectOption = useCallback(
    (next: ToolApprovalMode) => {
      if (busy) return;
      if (next === mode) {
        setConfirmingNever(false);
        return;
      }
      if (next === 'all') {
        setSaveError(null);
        setConfirmingNever(true);
        return;
      }
      setConfirmingNever(false);
      void applyMode(next);
    },
    [applyMode, busy, mode],
  );

  const options: Array<{
    value: ToolApprovalMode;
    label: string;
    description: string;
    testId: string;
  }> = [
    {
      value: 'ask',
      label: t('toolApprovals.askLabel'),
      description: t('toolApprovals.askDesc'),
      testId: 'tool-approval-mode-ask',
    },
    {
      value: 'sandboxed',
      label: t('toolApprovals.sandboxedLabel'),
      description: t('toolApprovals.sandboxedDesc'),
      testId: 'tool-approval-mode-sandboxed',
    },
    {
      value: 'all',
      label: t('toolApprovals.neverLabel'),
      description: t('toolApprovals.neverDesc'),
      testId: 'tool-approval-mode-all',
    },
  ];

  return (
    <div className="flex flex-col gap-3" data-testid="tool-approval-settings">
      <h3
        className="text-xs font-semibold uppercase tracking-wider"
        style={{ color: 'var(--c-text-secondary)' }}
      >
        {t('toolApprovals.title')}
      </h3>
      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        <p className="px-4 pt-3 pb-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {t('toolApprovals.description')}
        </p>

        <div
          role="radiogroup"
          aria-label={t('toolApprovals.title')}
          className="flex flex-col divide-y"
          style={{ borderColor: 'var(--c-border)' }}
        >
          {options.map((opt) => {
            const checked = mode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={checked}
                disabled={busy}
                onClick={() => handleSelectOption(opt.value)}
                data-testid={opt.testId}
                className="flex items-start gap-3 px-4 py-3 text-left transition-colors rr-hover-bg disabled:cursor-not-allowed"
                style={{ borderColor: 'var(--c-border)', opacity: busy ? 0.6 : 1 }}
              >
                <span
                  aria-hidden="true"
                  className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border"
                  style={{
                    borderColor: checked ? 'var(--c-accent)' : 'var(--c-border)',
                    backgroundColor: checked
                      ? 'color-mix(in srgb, var(--c-accent) 18%, transparent)'
                      : 'transparent',
                  }}
                >
                  {checked && (
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: 'var(--c-accent)' }}
                    />
                  )}
                </span>
                <span className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                    {opt.label}
                  </span>
                  <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                    {opt.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        {confirmingNever && (
          <div
            role="alertdialog"
            aria-label={t('toolApprovals.neverLabel')}
            data-testid="tool-approval-never-confirm-box"
            className="flex flex-col gap-3 border-t px-4 py-3"
            style={{
              borderColor: 'var(--c-border)',
              backgroundColor: 'color-mix(in srgb, var(--c-warning) 10%, var(--c-bg-surface))',
            }}
          >
            <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-primary)' }}>
              {t('toolApprovals.confirmBody')}
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmingNever(false)}
                data-testid="tool-approval-never-cancel"
                className="rounded px-3 py-1.5 text-xs font-medium transition-colors rr-hover-bg"
                style={{
                  color: 'var(--c-text-secondary)',
                  border: '1px solid var(--c-border)',
                }}
              >
                {t('toolApprovals.cancelButton')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void applyMode('all')}
                data-testid="tool-approval-never-confirm"
                className="rounded px-3 py-1.5 text-xs font-semibold transition-colors"
                style={{
                  backgroundColor: 'var(--c-accent)',
                  color: 'var(--c-accent-foreground, #ffffff)',
                }}
              >
                {t('toolApprovals.confirmButton')}
              </button>
            </div>
          </div>
        )}

        {saveError && (
          <p
            className="border-t px-4 py-2 text-[11px]"
            data-testid="tool-approval-save-error"
            style={{ borderColor: 'var(--c-border)', color: 'var(--c-danger)' }}
          >
            {t('toolApprovals.saveFailed', { error: saveError })}
          </p>
        )}
      </div>
    </div>
  );
});
