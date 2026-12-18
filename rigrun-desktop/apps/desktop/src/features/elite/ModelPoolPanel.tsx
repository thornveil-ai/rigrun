// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useEliteStore } from '@/stores/eliteStore';
import { useTranslation } from '@/lib/use-translation';

export const ModelPoolPanel = React.memo(function ModelPoolPanel() {
  const { vram, vramLoading, fetchVRAM, loadModel, evictModel } = useEliteStore();
  const [modelInput, setModelInput] = useState('');
  const { t } = useTranslation('settings');

  useEffect(() => {
    fetchVRAM();
  }, [fetchVRAM]);

  const handleLoad = useCallback(async () => {
    if (!modelInput.trim()) return;
    await loadModel(modelInput.trim());
    setModelInput('');
    fetchVRAM();
  }, [modelInput, loadModel, fetchVRAM]);

  const handleEvict = useCallback(async (model: string) => {
    await evictModel(model);
    fetchVRAM();
  }, [evictModel, fetchVRAM]);

  // Guard the divisor: total_vram_mb is 0 when the pool is enabled but GPU
  // detection returned nothing, and `NaN%` as a CSS width silently renders a
  // full-width bar rather than an empty one.
  const usedPct =
    vram && vram.total_vram_mb > 0
      ? Math.round((vram.used_vram_mb / vram.total_vram_mb) * 100)
      : 0;

  return (
    <div className="space-y-6">
      {/* VRAM Bar */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            VRAM Usage
          </h3>
          <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {vram ? `${vram.used_vram_mb.toLocaleString()} / ${vram.total_vram_mb.toLocaleString()} MB` : 'Loading...'}
          </span>
        </div>
        <div
          className="w-full h-4 rounded-full overflow-hidden"
          style={{ backgroundColor: 'var(--c-bg-secondary)' }}
        >
          <div
            className="h-full rounded-full transition-all duration-500"
            style={{
              width: `${usedPct}%`,
              backgroundColor: usedPct > 90 ? 'var(--c-danger)' : 'var(--c-accent)',
            }}
          />
        </div>
        {/*
          FINISH.md P3-140. THE THREE NUMBERS DID NOT ADD UP, AND THE MISSING
          TERM WAS ALREADY ON THE WIRE.

          The panel showed "0 used / 16,384 total" beside "12,288 MB
          available" and offered no way to reconcile them. The difference is
          `reserved_vram_mb` -- 4,096 on that machine -- which the backend
          returns (`handleEliteVRAM` / `Pool.Status`), the store types, and
          nothing rendered. `free = total - used - reserved` is computed in
          `modelpool.Pool.Status`, so the reader was being shown two ends of
          a subtraction with the middle term hidden.

          Shown only when it is non-zero: a reservation of nothing is not a
          fact worth a line, and a permanent "0 MB reserved" is the kind of
          always-on zero that teaches people to stop reading the row.
        */}
        <div className="text-xs mt-1" style={{ color: 'var(--c-text-secondary)' }}>
          {vram ? t('elite.vramAvailable', { mb: vram.free_vram_mb.toLocaleString() }) : ''}
          {vram && (vram.reserved_vram_mb ?? 0) > 0
            ? ' ' +
              t('elite.vramReserved', {
                mb: (vram.reserved_vram_mb ?? 0).toLocaleString(),
              })
            : ''}
        </div>
      </div>

      {/* Loaded Models */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <h3 className="text-sm font-medium mb-3" style={{ color: 'var(--c-text-primary)' }}>
          Loaded Models
        </h3>
        {vramLoading && <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>Loading...</p>}
        {vram?.models && vram.models.length > 0 ? (
          <div className="space-y-2">
            {vram.models.map((slot) => (
              <div
                key={slot.name}
                className="flex items-center justify-between p-2 rounded"
                style={{ backgroundColor: 'var(--c-bg-primary)' }}
              >
                <div>
                  <span className="text-sm font-mono" style={{ color: 'var(--c-text-primary)' }}>
                    {slot.name}
                  </span>
                  <span
                    className="ml-2 text-xs px-1.5 py-0.5 rounded"
                    style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
                  >
                    {slot.role}
                  </span>
                  <span className="ml-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                    {(slot.size_vram / 1024 / 1024).toFixed(0)} MB
                  </span>
                </div>
                <button
                  onClick={() => handleEvict(slot.name)}
                  className="text-xs px-2 py-1 rounded hover:opacity-80"
                  style={{ backgroundColor: 'var(--c-danger)', color: 'var(--c-bg-primary)' }}
                >
                  Evict
                </button>
              </div>
            ))}
          </div>
        ) : (
          !vramLoading && (
            <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>No models loaded</p>
          )
        )}
      </div>

      {/* Load Model */}
      <div
        className="rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <h3 className="text-sm font-medium mb-2" style={{ color: 'var(--c-text-primary)' }}>
          Load Model
        </h3>
        <div className="flex gap-2">
          <input
            type="text"
            value={modelInput}
            onChange={(e) => setModelInput(e.target.value)}
            placeholder="e.g. gemma4:31b"
            className="flex-1 px-3 py-1.5 text-sm rounded"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-primary)',
              color: 'var(--c-text-primary)',
            }}
            onKeyDown={(e) => e.key === 'Enter' && handleLoad()}
          />
          <button
            onClick={handleLoad}
            className="px-3 py-1.5 text-sm rounded hover:opacity-90"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
          >
            Load
          </button>
        </div>
      </div>
    </div>
  );
});
