// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { useEliteStore } from '@/stores/eliteStore';
import { useTranslation } from '@/lib/use-translation';
import { ModelPoolPanel } from './ModelPoolPanel';
import { TrainingPanel } from './TrainingPanel';
import { FeatureTierTag } from '@/components/feature-tier-tag';

const TABS = [
  { key: 'models', label: 'Models' },
  { key: 'training', label: 'Training' },
] as const;

export const EliteDashboard = React.memo(function EliteDashboard() {
  const { activeTab, setActiveTab, lastError, clearError, vram } = useEliteStore();
  const { t } = useTranslation('settings');

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div
        className="px-6 py-4 flex items-center justify-between"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold" style={{ color: 'var(--c-text-primary)' }}>
              RigRun Elite
            </h1>
            <FeatureTierTag featureId="elite-pool-training" />
          </div>
          {/*
            FINISH.md P3-140. THE HEADER DESCRIBED A MACHINE NOBODY HAS.

            This line read "96GB VRAM model management, fine-tuning, and
            continuous improvement" -- a fixed number, three lines above the
            panel's own "0 / 16,384 MB" on a 16 GB box. A header that
            contradicts the figure beneath it is worse than one that says
            nothing, because a reader has to decide which half to believe.

            The pool's own reading is the only honest source: the same
            `total_vram_mb` the bar below is drawn from. When the pool has
            not answered yet -- or has answered `enabled:false`, which sets
            `vram` to null -- the capability is named WITHOUT a number,
            rather than a number being invented. P0-163 is the precedent:
            the defect it closed was a caller that wanted SOME figure and
            got a fabricated one.
          */}
          <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            Model management, fine-tuning, and continuous improvement
            {vram && vram.total_vram_mb > 0
              ? ' ' +
                t('elite.vramHeader', {
                  gb: Math.round(vram.total_vram_mb / 1024).toLocaleString(),
                })
              : ''}
          </p>
        </div>
        <div
          className="text-xs px-2 py-0.5 rounded-full font-medium"
          style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
        >
          ELITE
        </div>
      </div>

      {/* Tab Bar */}
      <div
        className="px-6 flex gap-1"
        style={{ borderBottom: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {TABS.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className="px-4 py-2.5 text-sm transition-colors relative"
            style={{
              color: activeTab === tab.key ? 'var(--c-accent)' : 'var(--c-text-secondary)',
              fontWeight: activeTab === tab.key ? 600 : 400,
            }}
          >
            {tab.label}
            {activeTab === tab.key && (
              <div
                className="absolute bottom-0 left-0 right-0 h-0.5"
                style={{ backgroundColor: 'var(--c-accent)' }}
              />
            )}
          </button>
        ))}
      </div>

      {/* Failure banner — shared by every panel.
          These controls drive long-running backend jobs that can and do fail
          the instant they are asked to start. Before this, the store swallowed
          every rejection, so the honest outcome of pressing Start Training was
          a UI that did not move. */}
      {lastError && (
        <div
          role="alert"
          className="mx-6 mt-4 flex items-start justify-between gap-3 rounded-md px-3 py-2 text-xs"
          style={{ border: '1px solid var(--c-danger)', color: 'var(--c-danger)' }}
        >
          <span className="min-w-0 break-words">{lastError}</span>
          <button
            type="button"
            onClick={clearError}
            aria-label="Dismiss error"
            className="shrink-0 rounded px-1 hover:opacity-70"
            style={{ color: 'var(--c-danger)' }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Panel Content */}
      <div className="flex-1 overflow-y-auto p-6">
        {activeTab === 'models' && <ModelPoolPanel />}
        {activeTab === 'training' && <TrainingPanel />}
      </div>
    </div>
  );
});
