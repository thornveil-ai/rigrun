// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo } from 'react';
import { useEliteStore } from '@/stores/eliteStore';
import type { TrainingMode } from '@/stores/eliteStore';
import { useTranslation } from '@/lib/use-translation';

// Fallback copy, used only until GET /elite/training/modes answers.
//
// The panel already called fetchTrainingModes on mount and then rendered these
// constants instead, so the request was pure waste and the descriptions could
// drift from what the backend would actually run. The live reply carries the
// name, the description AND the dataset shape each mode requires — which is
// the part a person needs before pressing Start — so it is preferred now and
// these are the offline default.
const MODE_LABELS: Record<TrainingMode, string> = {
  sft: 'SFT',
  simpo: 'SimPO',
  grpo: 'GRPO',
  sapo: 'SAPO',
};

const MODE_DESCRIPTIONS: Record<TrainingMode, string> = {
  sft: 'Standard instruction fine-tuning from feedback data',
  simpo: 'Preference optimization with chosen/rejected pairs',
  grpo: 'RL with group-relative policy optimization',
  sapo: 'Self-play alignment via GRPO variant',
};

// Statuses in which the job still owns the GPU.
const RUNNING_STATUSES = ['preparing', 'training', 'converting', 'registering', 'cancelling'];

export const TrainingPanel = React.memo(function TrainingPanel() {
  // Only the strings this file ADDED go through t(). The rest of this panel is
  // still hardcoded English and is recorded as such in i18n-baseline.json; the
  // rule the gate enforces is that the number does not grow, and converting the
  // whole file is a separate piece of work from fixing what Cancel does.
  const { t } = useTranslation('common');
  const {
    trainingJob, trainingHistory, datasetStatus, trainingLoading, trainingMode, trainingModes,
    fetchTrainingStatus, fetchTrainingHistory, fetchDatasetStatus, fetchTrainingModes,
    startTraining, startSimPO, startGRPO, startSAPO, cancelTraining, buildDataset, setTrainingMode,
    switchMode, systemMode, fetchSystemMode,
  } = useEliteStore();

  useEffect(() => {
    fetchTrainingStatus();
    fetchTrainingHistory();
    fetchDatasetStatus();
    fetchTrainingModes();
    // P3-130(4). The panel used to render its System Mode sentence from a
    // default nobody had checked. It asks now.
    fetchSystemMode();
  }, [fetchTrainingStatus, fetchTrainingHistory, fetchDatasetStatus, fetchTrainingModes, fetchSystemMode]);

  // Index the live modes by id so each card can prefer the backend's own copy.
  const modesById = useMemo(
    () => new Map(trainingModes.map((m) => [m.id, m])),
    [trainingModes],
  );
  const liveMode = useCallback(
    (mode: TrainingMode) => modesById.get(mode),
    [modesById],
  );

  // Poll while the job still owns the GPU.
  //
  // 'cancelling' is in this set because a cancel is not instantaneous: the
  // server cancels the job's context and the pipeline unwinds, and until it
  // does the run is still on the card. Stopping the poll at the cancel would
  // leave the panel showing "cancelling…" forever.
  useEffect(() => {
    if (trainingJob?.status && RUNNING_STATUSES.includes(trainingJob.status)) {
      const interval = setInterval(() => {
        fetchTrainingStatus();
        fetchTrainingHistory();
      }, 3000);
      return () => clearInterval(interval);
    }
  }, [trainingJob?.status, fetchTrainingStatus, fetchTrainingHistory]);

  const handleBuild = useCallback(async () => {
    await buildDataset();
    fetchDatasetStatus();
  }, [buildDataset, fetchDatasetStatus]);

  const handleStart = useCallback(async () => {
    switch (trainingMode) {
      case 'simpo':
        await startSimPO();
        break;
      case 'grpo':
        await startGRPO();
        break;
      case 'sapo':
        // Its own route. This used to call startGRPO({loss_type:'sapo'}), and
        // the GRPO handler discarded the field — SAPO was never once run.
        await startSAPO();
        break;
      default:
        await startTraining();
    }
    fetchTrainingStatus();
  }, [trainingMode, startTraining, startSimPO, startGRPO, startSAPO, fetchTrainingStatus]);

  const handleSwitchToTrain = useCallback(async () => {
    await switchMode('train');
  }, [switchMode]);

  const handleSwitchToChat = useCallback(async () => {
    await switchMode('chat');
  }, [switchMode]);

  const handleCancel = useCallback(async () => {
    await cancelTraining();
    fetchTrainingStatus();
    fetchTrainingHistory();
  }, [cancelTraining, fetchTrainingStatus, fetchTrainingHistory]);

  const statusColor = (status: string) => {
    switch (status) {
      case 'ready': return '#22c55e';
      case 'training': case 'preparing': case 'converting': case 'registering': return 'var(--c-accent)';
      case 'failed': return 'var(--c-danger)';
      // A run the operator stopped is not a failure. It used to be reported as
      // one, in red, because CancelJob had no status of its own to write.
      case 'cancelling': case 'cancelled': return 'var(--c-text-secondary)';
      default: return 'var(--c-text-secondary)';
    }
  };

  return (
    <div className="space-y-6">
      {/* Mode Switch */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>System Mode</h3>
            <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {/* P3-130(4). THREE states. `null` is "not reported", and it is
                  neither of the other two: the button that switches modes is
                  withheld rather than guessing which way it should point. */}
              {systemMode === null
                ? t('systemMode.notReported')
                : systemMode === 'chat'
                  ? 'Serving models — ready for chat'
                  : 'Training mode — models unloaded'}
            </span>
          </div>
          {systemMode !== null && (
            <button
              onClick={systemMode === 'chat' ? handleSwitchToTrain : handleSwitchToChat}
              className="text-xs px-3 py-1.5 rounded hover:opacity-90"
              style={{
                backgroundColor: systemMode === 'chat' ? 'var(--c-accent)' : 'var(--c-success, #22c55e)',
                color: 'var(--c-bg-primary)',
              }}
            >
              {systemMode === 'chat' ? 'Switch to Train' : 'Switch to Chat'}
            </button>
          )}
        </div>
      </div>

      {/* Training Mode Selector */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <h3 className="text-sm font-medium mb-3" style={{ color: 'var(--c-text-primary)' }}>Training Mode</h3>
        <div className="grid grid-cols-2 gap-2">
          {(['sft', 'simpo', 'grpo', 'sapo'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => setTrainingMode(mode)}
              className="text-left p-3 rounded-lg transition-colors"
              style={{
                border: `2px solid ${trainingMode === mode ? 'var(--c-accent)' : 'var(--c-border)'}`,
                backgroundColor: trainingMode === mode ? 'var(--c-bg-secondary)' : 'transparent',
              }}
            >
              <span className="text-sm font-medium block" style={{ color: 'var(--c-text-primary)' }}>
                {liveMode(mode)?.name ?? MODE_LABELS[mode]}
              </span>
              <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                {liveMode(mode)?.description ?? MODE_DESCRIPTIONS[mode]}
              </span>
              {liveMode(mode)?.dataset && (
                <span
                  className="text-[10px] mt-1 block italic"
                  style={{ color: 'var(--c-text-secondary)' }}
                >
                  Needs: {liveMode(mode)?.dataset}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Dataset Section */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>Dataset</h3>
          <button
            onClick={handleBuild}
            className="text-xs px-3 py-1 rounded hover:opacity-90"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
          >
            Build Dataset
          </button>
        </div>
        {datasetStatus && (
          <div className="grid grid-cols-2 gap-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            <span>Status: {datasetStatus.status ?? 'none'}</span>
            <span>Entries: {datasetStatus.total_entries ?? 0}</span>
          </div>
        )}
      </div>

      {/* Active Training Job */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>Training Job</h3>
          <div className="flex gap-2">
            <button
              onClick={handleStart}
              disabled={trainingLoading}
              className="text-xs px-3 py-1 rounded hover:opacity-90 disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            >
              Start Training
            </button>
            {trainingJob && (
              <button
                onClick={handleCancel}
                disabled={trainingJob.status === 'cancelling'}
                className="text-xs px-3 py-1 rounded hover:opacity-80 disabled:opacity-50"
                style={{ backgroundColor: 'var(--c-danger)', color: 'var(--c-bg-primary)' }}
              >
                {trainingJob.status === 'cancelling' ? t('training.cancelling') : 'Cancel'}
              </button>
            )}
          </div>
        </div>

        {trainingJob ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span
                className="inline-block w-2 h-2 rounded-full"
                style={{ backgroundColor: statusColor(trainingJob.status) }}
              />
              <span className="text-sm" style={{ color: 'var(--c-text-primary)' }}>
                {trainingJob.id}
              </span>
              <span className="text-xs px-1.5 py-0.5 rounded" style={{ color: statusColor(trainingJob.status) }}>
                {trainingJob.status}
              </span>
            </div>

            {/* Progress bar */}
            {trainingJob.progress > 0 && trainingJob.progress < 1 && (
              <div>
                <div
                  className="w-full h-2 rounded-full overflow-hidden"
                  style={{ backgroundColor: 'var(--c-bg-secondary)' }}
                >
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${Math.round(trainingJob.progress * 100)}%`,
                      backgroundColor: 'var(--c-accent)',
                    }}
                  />
                </div>
                <span className="text-xs mt-1 block" style={{ color: 'var(--c-text-secondary)' }}>
                  {Math.round(trainingJob.progress * 100)}%
                </span>
              </div>
            )}

            {trainingJob.error && (
              <p className="text-xs" style={{ color: 'var(--c-danger)' }}>{trainingJob.error}</p>
            )}

            {/* The algorithm the RUNNING job was configured with, read back
                from the server rather than from the panel's own selection.
                Without it, a mode substituted server-side was invisible: SAPO
                was rewritten to GRPO on the way in and the only feedback was a
                202. */}
            <div className="grid grid-cols-2 gap-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              <span>
                {t('training.mode')}{' '}
                {MODE_LABELS[trainingJob.config?.loss_type as TrainingMode]
                  ?? trainingJob.config?.loss_type ?? t('training.unknownMode')}
              </span>
              <span>Dataset: {trainingJob.dataset_size} entries</span>
              {trainingJob.loss > 0 && <span>Loss: {trainingJob.loss.toFixed(4)}</span>}
            </div>
          </div>
        ) : (
          <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>No active training job</p>
        )}
      </div>

      {/* History */}
      {trainingHistory.length > 0 && (
        <div
          className="rounded-lg p-4"
          style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
        >
          <h3 className="text-sm font-medium mb-3" style={{ color: 'var(--c-text-primary)' }}>
            Training History
          </h3>
          <div className="space-y-2">
            {trainingHistory.slice(-5).reverse().map((job) => (
              <div
                key={job.id}
                className="flex items-center justify-between p-2 rounded text-xs"
                style={{ backgroundColor: 'var(--c-bg-primary)' }}
              >
                <span className="font-mono" style={{ color: 'var(--c-text-primary)' }}>{job.id}</span>
                <span style={{ color: 'var(--c-text-secondary)' }}>
                  {MODE_LABELS[job.config?.loss_type as TrainingMode] ?? job.config?.loss_type ?? '—'}
                </span>
                <span style={{ color: statusColor(job.status) }}>{job.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});
