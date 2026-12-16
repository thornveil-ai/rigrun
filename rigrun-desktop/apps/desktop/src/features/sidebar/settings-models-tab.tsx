// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModelStore, isEmbeddingModel } from '@/stores/modelStore';
import { apiFetch, getBackendUrl } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
// P0-1644. The ONE implementation of install / start / connect-to-a-server.
// This screen owning a private copy of those three buttons would be the
// two-implementations defect this repository keeps filing under other names.
import { ChatErrorOffers } from '@/features/chat/components/chat-error-offers';
import type {
  LocalModel,
  CloudModel,
  PullProgress,
  GPUInfo,
  ModelRecommendation,
} from '@/stores/modelStore';
import { useArmedTarget } from '@/lib/use-armed-action';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// SettingsModelsTab
//
// Full "Models" tab for the Settings dialog. GPU status, local model
// management (install/delete via Ollama), a curated download browser,
// and an OpenRouter cloud catalog with favorites.
// ---------------------------------------------------------------------------

// -- Constants ---------------------------------------------------------------

// Real Ollama tags, US-origin only (Google / Meta / Microsoft / NVIDIA).
// Previously this reused gemma4:e4b/26b/31b across fabricated sizes (e.g. a
// nonexistent 140 GB "Frontier MoE") and listed DeepSeek (Chinese-origin) +
// Devstral (Mistral).
//
// FINISH.md P0-136. This is the SECOND copy of the onboarding catalogue
// (src/app/onboarding.tsx MODEL_OPTIONS), maintained by hand, and the comment
// that used to sit here claimed its sizes were "verified vs ollama.com/library"
// when three of them were not — all three understating the transfer. The header
// comment on MODEL_OPTIONS carries the full provenance account, the invariants
// and what was repaired; this array is held identical to it, tag for tag, by
// src/app/__tests__/p0-136-model-catalogue-provenance.test.ts, which reads both
// files. The two roots cannot import from each other (see
// apps/desktop/src/lib/__tests__/source-roots.test.ts — the crossing list can
// only shrink), so agreement is gated rather than shared.
//
// `sizeBytes` is MEASURED — `ollama-local` is GET /api/tags on a machine that
// has the tag, `ollama-registry` is the sum of the layer sizes in the published
// manifest — and the displayed string is derived from it by `formatBytes`, the
// same formatter this file already applies to installed models. A row that
// prints one number and stores another is how the first copy drifted.
const RECOMMENDED_MODELS = [
  { name: 'gemma3:4b', sizeBytes: 3_338_801_804, sizeSource: 'ollama-registry', tier: 'fast', desc: 'Google — multimodal (sees images), great on modest GPUs' },
  // FINISH.md P0-2765, owner decision 2026-09-21. "(recommended)" was on
  // gemma4:e4b, the one installed model that cannot read an image — measured
  // blind four times while consuming the image's tokens. It is deleted rather
  // than relocated: the recommendation is COMPUTED from measured VRAM by
  // detect.RecommendModel, and a hand-typed one in a description can only ever
  // disagree with it. Held identical to go-server/internal/detect/modelfit.go
  // by p0-136-model-catalogue-provenance.test.ts.
  { name: 'gemma4:e4b', sizeBytes: 9_608_350_718, sizeSource: 'ollama-local', vramBytes: 3_401_475_685, vramSource: 'ollama-ps-rx9070xt', tier: 'balanced', desc: 'Google — 4.5B effective, native thinking (embedding tables stay in system RAM, ~3.4 GB on GPU). Text only — cannot read images' },
  { name: 'phi4:14b', sizeBytes: 9_053_116_391, sizeSource: 'ollama-registry', tier: 'balanced', desc: 'Microsoft — exceptional math & reasoning' },
  { name: 'gemma3:12b', sizeBytes: 8_149_190_253, sizeSource: 'ollama-registry', tier: 'best', desc: 'Google — multimodal, strong instruction following' },
  { name: 'gemma4:12b', sizeBytes: 7_556_508_396, sizeSource: 'ollama-local', vramBytes: 8_406_475_734, vramSource: 'ollama-ps-rx9070xt', tier: 'balanced', desc: 'Google — dense 12B, 256K context, multimodal (sees images)' },
  { name: 'gemma3:27b', sizeBytes: 17_396_936_941, sizeSource: 'ollama-registry', tier: 'best', desc: 'Google — multimodal flagship of Gemma 3' },
  { name: 'gemma4:26b', sizeBytes: 18_604_148_513, sizeSource: 'ollama-registry', vramBytes: 18_803_096_286, vramSource: 'ollama-ps-rx9070xt', tier: 'best', desc: 'Google — MoE, 3.8B active of 25B, multimodal (sees images)' },
  { name: 'gemma4:31b', sizeBytes: 19_868_981_791, sizeSource: 'ollama-registry', tier: 'best', desc: 'Google — dense 30.7B with thinking, multimodal (sees images)' },
  { name: 'llama3.3:70b', sizeBytes: 42_520_413_916, sizeSource: 'ollama-registry', tier: 'best', desc: 'Meta — flagship dense, excellent general intelligence' },
  { name: 'nemotron:70b', sizeBytes: 42_520_412_573, sizeSource: 'ollama-registry', tier: 'best', desc: 'NVIDIA — top-tier instruction following' },
  { name: 'llama4:scout', sizeBytes: 67_436_862_523, sizeSource: 'ollama-registry', tier: 'best', desc: 'Meta — MoE, 17B active of 109B, 10M context' },
] as const;

// ---------------------------------------------------------------------------
// FINISH.md P0-226 — the one fit rule, transcribed.
//
// This tab used to compare a hand-typed `minVram` per row. The onboarding
// wizard compared its own copy of the same column, go-server's
// `selectModelForQuery` admitted on 55% of VRAM, `detect.RecommendModel` walked
// a third ladder and `WillModelFit` multiplied a parsed parameter count by
// 0.5625 bytes. Five answers, and on a 48 GB card the wizard recommended a 70B
// that Auto mode then refused to route to.
//
// The constants and the measured table below are IDENTICAL to
// src/app/onboarding.tsx and to go-server/internal/detect/modelfit.go, which
// carries the full derivation: Ollama 0.34.0 `GET /api/ps` after a real
// generation, AMD Radeon RX 9070 XT (16 GiB), 2026-09-12. They are duplicated
// rather than imported because the two desktop source roots may not import from
// each other and neither can import from a Go module; agreement is PROVEN by
// src/app/__tests__/p0-136-model-catalogue-provenance.test.ts, which reads all
// three files as text.
//
// `vramBytes` is a MEASURED resident footprint at num_ctx 24576 and is present
// only for tags that were loaded and observed. Its absence is why the
// unmeasured branch adds RUNTIME_OVERHEAD_BYTES: that is the largest observed
// excess of resident over download size (gemma4:12b, +849,967,338), rounded up,
// used as a bound and labelled as one.
// ---------------------------------------------------------------------------

const GIB = 1024 ** 3;
const RUNTIME_OVERHEAD_BYTES = 1_073_741_824;
const DEVICE_RESERVE_BYTES = 2_684_354_560;

function requiredVramBytes(entry: { sizeBytes: number; vramBytes?: number }): number {
  if (typeof entry.vramBytes === 'number') {
    return entry.vramBytes + DEVICE_RESERVE_BYTES;
  }
  return entry.sizeBytes + RUNTIME_OVERHEAD_BYTES + DEVICE_RESERVE_BYTES;
}

const TIER_ORDER: Record<string, number> = { best: 0, balanced: 1, fast: 2, minimal: 3 };

// -- Helpers -----------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  return (bytes / 1e3).toFixed(0) + ' KB';
}

function tierBadgeStyle(tier: string): { bg: string; text: string } {
  switch (tier) {
    case 'best':
      return { bg: 'rgba(77,172,176,0.15)', text: 'var(--c-accent)' };
    case 'balanced':
      return { bg: 'rgba(96,165,250,0.15)', text: '#60A5FA' };
    case 'fast':
      return { bg: 'rgba(245,158,11,0.15)', text: '#F59E0B' };
    case 'minimal':
    default:
      return { bg: 'rgba(120,138,132,0.15)', text: 'var(--c-text-secondary)' };
  }
}

function extractProvider(id: string): string {
  const slash = id.indexOf('/');
  return slash > 0 ? id.substring(0, slash) : 'unknown';
}

// -- Main Component ----------------------------------------------------------

export const SettingsModelsTab = React.memo(function SettingsModelsTab() {
  const { t } = useTranslation('settings');
  const localModels = useModelStore((s) => s.localModels);
  const loadingLocal = useModelStore((s) => s.loadingLocal);
  const localError = useModelStore((s) => s.localError);
  const gpuInfo = useModelStore((s) => s.gpuInfo);
  const recommendation = useModelStore((s) => s.recommendation);
  const recommendationKnown = useModelStore((s) => s.recommendationKnown);
  const vramKnown = useModelStore((s) => s.vramKnown);
  const localModelStatus = useModelStore((s) => s.localModelStatus);
  const cloudModels = useModelStore((s) => s.cloudModels);
  const loadingCloud = useModelStore((s) => s.loadingCloud);
  const cloudConfigured = useModelStore((s) => s.cloudConfigured);
  const favoritedCloudModels = useModelStore((s) => s.favoritedCloudModels);
  const pullProgress = useModelStore((s) => s.pullProgress);

  const pullModel = useModelStore((s) => s.pullModel);
  const cancelPull = useModelStore((s) => s.cancelPull);
  const deleteModel = useModelStore((s) => s.deleteModel);
  const toggleFavorite = useModelStore((s) => s.toggleFavorite);

  const [cloudSearch, setCloudSearch] = useState('');
  const [airGapped, setAirGapped] = useState(false);

  // Fetch all data on mount
  useEffect(() => {
    const store = useModelStore.getState();
    store.fetchLocalModels();
    store.fetchGPUStatus();
    store.fetchRecommendation();
    store.fetchCloudModels();
    let cancelled = false;
    apiFetch('/health')
      .then((res: unknown) => {
        const record = typeof res === 'object' && res !== null ? (res as Record<string, unknown>) : null;
        if (!cancelled) setAirGapped(record?.air_gapped === true);
      })
      .catch(() => {});
    const onPosture = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setAirGapped(detail);
    };
    window.addEventListener('paranoid-mode-changed', onPosture);
    return () => {
      cancelled = true;
      window.removeEventListener('paranoid-mode-changed', onPosture);
    };
  }, []);

  // Derived: set of installed model names (normalising Ollama's implicit :latest tag)
  const installedNames = useMemo(() => {
    const names = new Set<string>();
    for (const m of localModels) {
      names.add(m.name);
      names.add(m.name.replace(/:latest$/, ''));
    }
    return names;
  }, [localModels]);

  // Derived: sorted recommended models list
  const sortedBrowserModels = useMemo(() => {
    const recName = recommendation?.model_name ?? '';
    return [...RECOMMENDED_MODELS].sort((a, b) => {
      if (a.name === recName && b.name !== recName) return -1;
      if (b.name === recName && a.name !== recName) return 1;
      return (TIER_ORDER[a.tier] ?? 3) - (TIER_ORDER[b.tier] ?? 3);
    });
  }, [recommendation]);

  // Derived: filtered cloud models
  const filteredCloud = useMemo(() => {
    const q = cloudSearch.trim().toLowerCase();
    const models = q
      ? cloudModels.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.name.toLowerCase().includes(q),
        )
      : cloudModels;
    // Favorited first
    return [...models].sort((a, b) => {
      const aFav = favoritedCloudModels.includes(a.id) ? 0 : 1;
      const bFav = favoritedCloudModels.includes(b.id) ? 0 : 1;
      return aFav - bFav;
    });
  }, [cloudModels, cloudSearch, favoritedCloudModels]);

  // Two presses at the row. Deleting a model is gigabytes off the disk and
  // a re-download to undo, so it keeps a confirmation -- just not one that
  // freezes the renderer behind an OS dialog.
  const armedModel = useArmedTarget((name: string) => { deleteModel(name); });
  const handleDelete = useCallback(
    (name: string) => { armedModel.press(name); },
    [armedModel],
  );

  const availableVram =
    gpuInfo && gpuInfo.vram_known !== false && typeof gpuInfo.vram_gb === 'number'
      ? gpuInfo.vram_gb
      : null;
  const hardwareChecking = availableVram === null && vramKnown === null;

  /**
   * FINISH.md P0-173 / P0-163. Asking again is the fix, not a longer timeout.
   *
   * The backend's hardware probe runs at startup against several cold process
   * spawns on a machine that is simultaneously loading a multi-gigabyte model,
   * and it loses that race. Asking once the machine is quiet gets the right
   * answer — the server caches an unknown result for seconds rather than
   * minutes precisely so that this button is a real probe and not a re-read of
   * the same failure. Onboarding already has this button; this is the same
   * action on the screen a user reaches after onboarding is over.
   *
   * 'still-unknown' exists because a button that silently does nothing is
   * indistinguishable from a broken one.
   */
  const [recheck, setRecheck] = useState<'idle' | 'checking' | 'still-unknown'>('idle');
  const recheckHardware = useCallback(async () => {
    setRecheck('checking');
    const store = useModelStore.getState();
    await Promise.all([store.fetchGPUStatus(), store.fetchRecommendation()]);
    // Read the store AFTER both settle rather than the props captured by this
    // closure, which are a render old.
    setRecheck(useModelStore.getState().recommendation ? 'idle' : 'still-unknown');
  }, []);

  const [spaceWarning, setSpaceWarning] = useState<{
    name: string;
    freeGB: string;
    sizeGB: string;
  } | null>(null);

  const requestDownload = useCallback(
    async (name: string) => {
      if (airGapped) return;
      const entry = RECOMMENDED_MODELS.find((m) => m.name === name);
      const sizeBytes = entry?.sizeBytes ?? 0;
      const storeInfo = await window.rigrun?.setup?.modelStore?.().catch(() => null);
      const freeBytes = storeInfo?.freeBytes ?? null;
      if (sizeBytes > 0 && freeBytes !== null && freeBytes < sizeBytes * 1.15) {
        setSpaceWarning({
          name,
          freeGB: (freeBytes / 1e9).toFixed(1),
          sizeGB: (sizeBytes / 1e9).toFixed(1),
        });
        return;
      }
      setSpaceWarning(null);
      pullModel(name);
    },
    [airGapped, pullModel],
  );

  const downloadDisabledReason = airGapped ? t('models.airGappedDownload') : null;

  return (
    <div className="flex flex-col gap-6">
      {/* Section 1: GPU Status Banner */}
      <GPUBanner gpuInfo={gpuInfo} ollamaHealthy={localModelStatus?.ollamaHealthy ?? false} />

      {/* Section 2: Recommended Model — or WHY there is none.
          P0-173. This used to be `{recommendation && ...}` and nothing else,
          so once P3-240 correctly stopped inventing a recommendation for an
          unmeasured machine, the card just vanished and took the explanation
          with it. An absent UI is the hardest kind of defect to notice, and an
          empty panel is a dead end however honest its emptiness is. */}
      {recommendation ? (
        <RecommendedBanner
          recommendation={recommendation}
          installed={installedNames.has(recommendation.model_name)}
          pulling={!!pullProgress[recommendation.model_name]}
          progress={pullProgress[recommendation.model_name] ?? null}
          downloadDisabledReason={downloadDisabledReason}
          onDownload={(name) => void requestDownload(name)}
        />
      ) : recommendationKnown === false ? (
        <NoRecommendationBanner
          vramKnown={vramKnown}
          recheck={recheck}
          onRecheck={recheckHardware}
        />
      ) : null}

      {/* Section 3: Installed Local Models */}
      <SectionHeader title="Local Models" count={localModels.length} />
      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        {/*
          FINISH.md P0-1644, the second and third instances, and the pair is
          the reason this row rejected a "is a control beside it" gate.

          The first sentence here was "Ollama not connected. Start Ollama to
          manage local models." with NO control in its branch at all. The
          second was "Local model service not connected — start it, then
          retry." beside a Retry button — a control, in the same <div>, which
          calls `fetchLocalModels()` and therefore starts nothing. Retrying a
          list against a service that is not running returns the same failure.

          So one instance had no control and the other had the wrong one, and
          no proximity rule separates them. The fix is the same in both
          branches: say only what was observed, and offer the actions that can
          actually change the outcome — through `ChatErrorOffers`, the
          component that already owns install / start / connect, rather than a
          second set of buttons on this screen.
        */}
        {loadingLocal && localModels.length === 0 ? (
          <div className="px-4 py-6 text-center">
            {localModelStatus?.ollamaHealthy === false ? (
              <>
                <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                  RigRun is not connected to a local model service.
                </span>
                <ChatErrorOffers
                  offers={['install-ollama', 'start-ollama', 'connect-server']}
                  onRepaired={() => {
                    void useModelStore.getState().fetchLocalModels();
                  }}
                />
              </>
            ) : (
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                Loading local models...
              </span>
            )}
          </div>
        ) : localError && localModels.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
            <span className="text-[10px]" style={{ color: 'var(--c-danger)' }}>
              {localModelStatus?.ollamaHealthy === false
                ? 'RigRun is not connected to a local model service.'
                : `Couldn't load local models: ${localError}`}
            </span>
            {localModelStatus?.ollamaHealthy === false ? (
              <ChatErrorOffers
                offers={['install-ollama', 'start-ollama', 'connect-server']}
                onRepaired={() => {
                  void useModelStore.getState().fetchLocalModels();
                }}
              />
            ) : (
              /* The service ANSWERED and the list still failed, so asking it
                 again is a reasonable thing to do and Retry is the right
                 control for this branch — which it was not for the branch
                 above. */
              <button
                type="button"
                onClick={() => useModelStore.getState().fetchLocalModels()}
                className="rounded px-2.5 py-1 text-[10px] font-medium transition-colors"
                style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
              >
                Retry
              </button>
            )}
          </div>
        ) : localModels.length === 0 ? (
          <div className="px-4 py-6 text-center">
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              No local models installed. Download one below.
            </span>
          </div>
        ) : (
          localModels.map((model) => {
            const pulling = pullProgress[model.name];
            return (
              <LocalModelRow
                key={model.name}
                model={model}
                pulling={pulling ?? null}
                onDelete={handleDelete}
                armedName={armedModel.armedId}
                onCancelPull={cancelPull}
              />
            );
          })
        )}
      </div>

      {/* Section 4: Active Downloads */}
      <ActiveDownloads pullProgress={pullProgress} onCancel={cancelPull} />

      {/* Section 5: Model Browser */}
      <SectionHeader title="Available Models" />
      {airGapped && (
        <p
          role="status"
          className="rounded-lg px-3 py-2 text-[11px]"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            border: '1px solid var(--c-border)',
            color: 'var(--c-text-secondary)',
          }}
        >
          {t('models.airGappedDownload')}
        </p>
      )}
      {availableVram === null && vramKnown === false && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-[11px]"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            border: '1px solid var(--c-border)',
            color: 'var(--c-text-secondary)',
          }}
        >
          <span>{t('models.fitUnknown')}</span>
          <button
            type="button"
            onClick={recheckHardware}
            disabled={recheck === 'checking'}
            className="rounded px-2.5 py-1 text-[10px] font-semibold"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-accent) 40%, transparent)',
              color: 'var(--c-accent)',
            }}
          >
            {recheck === 'checking' ? t('models.recheckRunning') : t('models.recheckHardware')}
          </button>
        </div>
      )}
      {spaceWarning && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-[11px]"
          style={{
            backgroundColor: 'rgba(245,158,11,0.12)',
            border: '1px solid rgba(245,158,11,0.4)',
            color: 'var(--c-text-primary)',
          }}
        >
          <span>
            {t('onboarding:confirm.spaceTight', {
              free: spaceWarning.freeGB,
              size: spaceWarning.sizeGB,
            })}
          </span>
          <button
            type="button"
            onClick={() => {
              const target = spaceWarning.name;
              setSpaceWarning(null);
              pullModel(target);
            }}
            className="rounded px-2.5 py-1 text-[10px] font-semibold"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
          >
            {t('models.downloadAnyway')}
          </button>
        </div>
      )}
      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        {sortedBrowserModels.map((entry) => {
          const installed = installedNames.has(entry.name);
          const progress = pullProgress[entry.name] ?? null;
          const requiredGB = Math.ceil(requiredVramBytes(entry) / GIB);
          // P0-226: bytes on both sides, and the same expression the wizard
          // and go-server evaluate. `availableVram` is whole GB from the
          // backend's detector; GIB is the conversion, in one place, because
          // the rule this replaced got GB and GiB mixed up in its own comment.
          const insufficientVram =
            availableVram !== null && requiredVramBytes(entry) > availableVram * GIB;
          return (
            <BrowserModelRow
              key={entry.name}
              name={entry.name}
              size={formatBytes(entry.sizeBytes)}
              requiredGB={requiredGB}
              availableGB={availableVram}
              isRecommended={recommendation?.model_name === entry.name}
              tier={entry.tier}
              desc={entry.desc}
              installed={installed}
              progress={progress}
              insufficientVram={insufficientVram}
              downloadDisabledReason={downloadDisabledReason}
              hardwareChecking={hardwareChecking}
              onDownload={(name) => void requestDownload(name)}
            />
          );
        })}
      </div>

      {/* Section 6: Cloud API Key */}
      <CloudAPIKeySection
        onKeyConfigured={() => {
          // Refresh cloud models after key is configured
          useModelStore.getState().fetchCloudModels();
        }}
      />

      {/* Section 7: Cloud Models */}
      <CloudModelsSection
        cloudConfigured={cloudConfigured}
        cloudModels={filteredCloud}
        loadingCloud={loadingCloud}
        favoritedCloudModels={favoritedCloudModels}
        cloudSearch={cloudSearch}
        onSearchChange={setCloudSearch}
        onToggleFavorite={toggleFavorite}
      />
    </div>
  );
});

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

// -- GPU Banner --------------------------------------------------------------

function GPUBanner({
  gpuInfo,
  ollamaHealthy,
}: {
  gpuInfo: GPUInfo | null;
  ollamaHealthy: boolean;
}) {
  const { t } = useTranslation('settings');
  if (!gpuInfo) return null;

  return (
    <div
      className="flex items-center gap-3 rounded-xl px-4 py-3"
      style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
    >
      {/* GPU Icon */}
      <svg
        className="h-4 w-4 shrink-0"
        style={{ color: 'var(--c-accent)' }}
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.5}
          d="M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z"
        />
      </svg>

      <div className="flex flex-1 items-center gap-2 min-w-0">
        <span className="text-xs font-medium truncate" style={{ color: 'var(--c-text-primary)' }}>
          {gpuInfo.name ?? 'GPU'}
        </span>
        {/* P0-173. The `: ''` this replaces rendered an empty span, so a
            machine whose memory was never measured looked identical to one
            with a blank-but-known figure. The number's absence is a fact about
            the probe and is said out loud. */}
        <span className="text-[10px] shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
          {gpuInfo.vram_gb != null
            ? `${gpuInfo.vram_gb} GB ${gpuInfo.name?.toLowerCase().includes('cpu') ? 'RAM' : 'VRAM'}`
            : t('models.vramUnknown')}
        </span>
      </div>

      {/* Ollama health badge */}
      <span
        className="inline-flex items-center gap-1 shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-medium"
        style={
          ollamaHealthy
            ? { backgroundColor: 'var(--c-success-bg)', color: 'var(--c-success)' }
            : { backgroundColor: 'var(--c-danger-bg)', color: 'var(--c-danger)' }
        }
      >
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: ollamaHealthy ? '#5EC269' : '#FCA5A5' }}
        />
        {ollamaHealthy ? 'Connected' : 'Disconnected'}
      </span>
    </div>
  );
}

// -- No-Recommendation Banner ------------------------------------------------

/**
 * What the tab shows when the server measured this machine and can recommend
 * nothing. FINISH.md P0-173.
 *
 * NOT A WEAKER RECOMMENDATION CARD, and not a spinner. It says which of the
 * two situations this is — nobody could read the machine's memory, or the
 * memory is known and nothing in the catalog fits it — and it offers the one
 * action that changes the answer. The models list below is untouched: every
 * row there states what it needs, so a person can still choose deliberately.
 */
function NoRecommendationBanner({
  vramKnown,
  recheck,
  onRecheck,
}: {
  vramKnown: boolean | null;
  recheck: 'idle' | 'checking' | 'still-unknown';
  onRecheck: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div
      className="rounded-xl px-4 py-3"
      style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
      data-testid="models-no-recommendation"
    >
      <div className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
        {t('models.noRecommendationTitle')}
      </div>
      <div className="mt-1 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
        {/* Two different findings, two different sentences. `vram_known: false`
            means the probe could not read the machine; `true` with nothing to
            recommend means it read it and the catalog has no fit. Collapsing
            them would put the wrong next step in front of half the users who
            see this. */}
        {vramKnown === false
          ? t('models.noRecommendationUnmeasured')
          : t('models.noRecommendationNoFit')}
      </div>
      {recheck === 'still-unknown' && (
        <div
          className="mt-1 text-[11px]"
          style={{ color: 'var(--c-text-secondary)' }}
          data-testid="models-recheck-still-unknown"
        >
          {t('models.recheckStillUnknown')}
        </div>
      )}
      <button
        type="button"
        onClick={onRecheck}
        disabled={recheck === 'checking'}
        data-testid="models-recheck-hardware"
        className="mt-2 rounded-md px-3 py-1.5 text-[11px] font-semibold"
        style={{
          border: '1px solid color-mix(in srgb, var(--c-accent) 40%, transparent)',
          color: 'var(--c-accent)',
          backgroundColor: 'transparent',
          cursor: recheck === 'checking' ? 'default' : 'pointer',
          opacity: recheck === 'checking' ? 0.6 : 1,
        }}
      >
        {recheck === 'checking' ? t('models.recheckRunning') : t('models.recheckHardware')}
      </button>
    </div>
  );
}

// -- Recommended Banner ------------------------------------------------------

function RecommendedBanner({
  recommendation,
  installed,
  pulling,
  progress,
  downloadDisabledReason,
  onDownload,
}: {
  recommendation: ModelRecommendation;
  installed: boolean;
  pulling: boolean;
  progress: PullProgress | null;
  downloadDisabledReason?: string | null;
  onDownload: (name: string) => void;
}) {
  return (
    <div
      className="flex items-start gap-3 rounded-lg px-4 py-3"
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        borderLeft: '3px solid var(--c-accent)',
      }}
    >
      {/* Star icon */}
      <svg
        className="h-4 w-4 shrink-0 mt-0.5"
        style={{ color: 'var(--c-accent)' }}
        fill="currentColor"
        viewBox="0 0 20 20"
      >
        <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
      </svg>

      <div className="flex flex-1 flex-col gap-1 min-w-0">
        <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-accent)' }}>
          Recommended for your GPU
        </span>
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {recommendation.model_name}
          </span>
          {recommendation.quality && <TierBadge tier={recommendation.quality} />}
        </div>
        {recommendation.description && (
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {recommendation.description}
          </span>
        )}
      </div>

      {/* Action */}
      <div className="shrink-0 mt-0.5">
        {installed ? (
          <span
            className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'var(--c-success-bg)', color: 'var(--c-success)' }}
          >
            Installed
          </span>
        ) : pulling && progress ? (
          <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-accent)' }}>
            {progress.percent}%
          </span>
        ) : (
          <button
            type="button"
            // DUMB-USER G4: every Download button shared the same accessible
            // name. Pair with the model so SR users hear "Download gemma4:31b"
            // rather than 11 identical "Download" entries.
            aria-label={`Download ${recommendation.model_name}`}
            disabled={!!downloadDisabledReason}
            title={downloadDisabledReason ?? undefined}
            className="rounded px-3 py-1 text-[10px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            onMouseEnter={(e) => {
              if (!e.currentTarget.disabled) e.currentTarget.style.backgroundColor = '#5EC7CB';
            }}
            onMouseLeave={(e) => {
              if (!e.currentTarget.disabled) e.currentTarget.style.backgroundColor = 'var(--c-accent)';
            }}
            onClick={() => onDownload(recommendation.model_name)}
          >
            Download
          </button>
        )}
      </div>
    </div>
  );
}

// -- Section Header ----------------------------------------------------------

function SectionHeader({ title, count }: { title: string; count?: number }) {
  return (
    <div className="flex items-center gap-2">
      <h3
        className="text-xs font-semibold uppercase tracking-wider"
        style={{ color: 'var(--c-text-secondary)' }}
      >
        {title}
      </h3>
      {count != null && (
        <span
          className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums"
          style={{ backgroundColor: 'rgba(77,172,176,0.15)', color: 'var(--c-accent)' }}
        >
          {count}
        </span>
      )}
    </div>
  );
}

// -- Tier Badge --------------------------------------------------------------

function TierBadge({ tier }: { tier: string }) {
  const style = tierBadgeStyle(tier);
  return (
    <span
      className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
      style={{ backgroundColor: style.bg, color: style.text }}
    >
      {tier}
    </span>
  );
}

// -- Local Model Row ---------------------------------------------------------

function LocalModelRow({
  model,
  pulling,
  onDelete,
  armedName,
  onCancelPull,
}: {
  model: LocalModel;
  pulling: PullProgress | null;
  onDelete: (name: string) => void;
  /** The model currently armed for deletion, so the row can say so. */
  armedName?: string | null;
  onCancelPull: (name: string) => void;
}) {
  const { t } = useTranslation('settings');
  const embedding = isEmbeddingModel(model);
  return (
    <div
      className="flex items-center gap-3 px-4 py-2.5"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      {/* Name */}
      <span
        className="text-xs font-medium truncate min-w-0"
        style={{ color: 'var(--c-text-primary)', flex: '1 1 auto' }}
      >
        {model.name}
      </span>

      {/* Tier badge (omitted for embedding models) */}
      {!embedding && model.tier && <TierBadge tier={model.tier} />}

      {/* Size — hide when backend reports 0 (dumb-user D3); a stale/missing
          size_bytes shouldn't render as a confusing "0 KB" pill. */}
      {model.size > 0 && (
        <span
          className="text-[10px] shrink-0 tabular-nums"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {formatBytes(model.size)}
        </span>
      )}

      {/* Embedding role note or VRAM estimate */}
      {embedding ? (
        <span className="text-[10px] shrink-0" style={{ color: 'var(--c-text-tertiary)' }}>
          {t('models.embeddingNote')}
        </span>
      ) : (
        model.vram_estimate_mb != null && (
          <span
            className="text-[10px] shrink-0 tabular-nums"
            style={{ color: 'var(--c-text-tertiary)' }}
          >
            {t('models.needsAbout', { gb: Number((model.vram_estimate_mb / 1024).toFixed(1)) })}
          </span>
        )
      )}

      {/* Action: progress bar or delete */}
      <div className="shrink-0 ml-auto">
        {pulling ? (
          <div className="flex items-center gap-2">
            <div className="w-16 h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'var(--c-bg-hover)' }}>
              <div
                className="h-full rounded-full transition-all"
                style={{
                  backgroundColor: 'var(--c-accent)',
                  width: `${pulling.percent}%`,
                }}
              />
            </div>
            <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
              {pulling.percent}%
            </span>
            <button
              type="button"
              className="rounded p-1 transition-colors"
              style={{ color: 'var(--c-text-secondary)' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = '#FCA5A5';
                e.currentTarget.style.backgroundColor = 'rgba(185,28,28,0.3)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--c-text-secondary)';
                e.currentTarget.style.backgroundColor = 'transparent';
              }}
              onClick={() => onCancelPull(model.name)}
              aria-label={`Cancel download of ${model.name}`}
            >
              <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="rounded p-1.5 transition-colors"
            style={{ color: 'var(--c-text-secondary)' }}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = '#FCA5A5';
              e.currentTarget.style.backgroundColor = 'rgba(185,28,28,0.3)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--c-text-secondary)';
              e.currentTarget.style.backgroundColor = 'transparent';
            }}
            onClick={() => onDelete(model.name)}
            // Armed state shown; the aria-label is fixed (P1-37, crawl.ts).
            title={armedName === model.name
              ? t('armed.pressAgain')
              : t('model.deleteNamed', { name: model.name })}
            data-armed={armedName === model.name ? 'true' : 'false'}
            aria-label={`Delete model ${model.name}`}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
              />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

// -- Active Downloads --------------------------------------------------------

function ActiveDownloads({
  pullProgress,
  onCancel,
}: {
  pullProgress: Record<string, PullProgress>;
  onCancel: (name: string) => void;
}) {
  const entries = Object.values(pullProgress);
  if (entries.length === 0) return null;

  return (
    <>
      <SectionHeader title="Downloads" count={entries.length} />
      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        {entries.map((p) => (
          <div
            key={p.modelName}
            className="flex flex-col gap-2 px-4 py-3"
            style={{ borderBottom: '1px solid var(--c-border)' }}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                Downloading {p.modelName}...
              </span>
              <button
                type="button"
                className="rounded px-2 py-0.5 text-[10px] font-medium transition-colors"
                style={{ color: '#FCA5A5', backgroundColor: 'transparent' }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'rgba(185,28,28,0.3)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'transparent';
                }}
                onClick={() => onCancel(p.modelName)}
                aria-label={`Cancel download of ${p.modelName}`}
              >
                Cancel
              </button>
            </div>
            {/* Progress bar */}
            <div className="w-full h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'var(--c-bg-hover)' }}>
              <div
                className="h-full rounded-full transition-all"
                style={{
                  backgroundColor: 'var(--c-accent)',
                  width: `${p.percent}%`,
                }}
              />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
                {p.percent}%
              </span>
              <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
                {p.total > 0
                  ? `${formatBytes(p.completed)} / ${formatBytes(p.total)}`
                  : p.status}
              </span>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// -- Browser Model Row -------------------------------------------------------

function BrowserModelRow({
  name,
  size,
  requiredGB,
  availableGB,
  isRecommended,
  tier,
  desc,
  installed,
  progress,
  insufficientVram,
  downloadDisabledReason,
  hardwareChecking,
  onDownload,
}: {
  name: string;
  size: string;
  requiredGB: number;
  availableGB: number | null;
  isRecommended: boolean;
  tier: string;
  desc: string;
  installed: boolean;
  progress: PullProgress | null;
  insufficientVram: boolean;
  downloadDisabledReason?: string | null;
  hardwareChecking?: boolean;
  onDownload: (name: string) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div
      className="flex items-center gap-3 px-4 py-2.5"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      {/* Info */}
      <div className="flex flex-1 flex-col gap-0.5 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium truncate" style={{ color: 'var(--c-text-primary)' }}>
            {name}
          </span>
          <TierBadge tier={tier} />
          {isRecommended && (
            <span
              className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: 'rgba(77,172,176,0.15)', color: 'var(--c-accent)' }}
            >
              {t('onboarding:model.recommended')}
            </span>
          )}
          <span className="text-[10px] shrink-0 tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
            {t('onboarding:model.sizeAndVram', { size, required: requiredGB })}
          </span>
        </div>
        <span className="text-[10px] truncate" style={{ color: 'var(--c-text-tertiary)' }}>
          {desc}
        </span>
      </div>

      {/* Action */}
      <div className="shrink-0">
        {installed ? (
          <span
            className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'var(--c-success-bg)', color: 'var(--c-success)' }}
          >
            Installed
          </span>
        ) : progress ? (
          <span className="text-[10px] tabular-nums" style={{ color: 'var(--c-accent)' }}>
            {progress.percent}%
          </span>
        ) : insufficientVram ? (
          <span
            title={
              availableGB !== null
                ? t('onboarding:model.exceedsVram', { required: requiredGB, available: availableGB })
                : undefined
            }
            className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'rgba(245,158,11,0.15)', color: '#F59E0B' }}
          >
            Too large for this PC
          </span>
        ) : (
          <button
            type="button"
            // DUMB-USER G4: this row renders once per browsable model — the
            // list is where the "11 identical Download buttons" problem lives.
            aria-label={`Download ${name}`}
            disabled={!!downloadDisabledReason || !!hardwareChecking}
            title={downloadDisabledReason ?? undefined}
            className="rounded px-3 py-1 text-[10px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
            onMouseEnter={(e) => {
              if (!e.currentTarget.disabled) {
                e.currentTarget.style.backgroundColor = 'var(--c-accent)';
                e.currentTarget.style.color = 'var(--c-bg-primary)';
              }
            }}
            onMouseLeave={(e) => {
              if (!e.currentTarget.disabled) {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
                e.currentTarget.style.color = 'var(--c-text-primary)';
              }
            }}
            onClick={() => onDownload(name)}
          >
            Download
          </button>
        )}
      </div>
    </div>
  );
}

// -- Cloud API Key Section ---------------------------------------------------

function CloudAPIKeySection({
  onKeyConfigured,
}: {
  onKeyConfigured: () => void;
}) {
  const [apiKey, setApiKey] = useState('');
  const [status, setStatus] = useState<'idle' | 'saving' | 'success' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // Check if a key is already stored
  useEffect(() => {
    async function checkStored() {
      if (typeof window !== 'undefined' && 'rigrun' in window) {
        try {
          const stored = await window.rigrun!.preferences.get('openrouter_api_key');
          if (stored) setHasStoredKey(true);
        } catch {
          // No stored key
        }
      }
    }
    checkStored();
  }, []);

  const handleSave = useCallback(async () => {
    const trimmed = apiKey.trim();
    if (!trimmed) return;

    setStatus('saving');
    setErrorMsg('');

    try {
      // 1. Hot-configure the running backend
      const data = await apiFetch<{ configured?: boolean; error?: string }>('/v1/config/cloud-key', {
        baseUrl: getBackendUrl(),
        method: 'POST',
        body: JSON.stringify({ api_key: trimmed }),
      });

      if (data.configured === false) {
        setStatus('error');
        setErrorMsg(data.error || 'Failed to verify API key');
        return;
      }

      // 2. Persist encrypted in Electron preferences (for next startup)
      if (typeof window !== 'undefined' && 'rigrun' in window) {
        try {
          await window.rigrun!.preferences.set('openrouter_api_key', trimmed);
        } catch {
          // Electron preferences unavailable — backend is still configured for this session
        }
      }

      setStatus('success');
      setHasStoredKey(true);
      setApiKey('');
      onKeyConfigured();

      // Reset status after 3 seconds
      setTimeout(() => setStatus('idle'), 3000);
    } catch {
      setStatus('error');
      setErrorMsg('Could not reach backend. Is it running?');
    }
  }, [apiKey, onKeyConfigured]);

  const handleClear = useCallback(async () => {
    setStatus('saving');
    setErrorMsg('');

    try {
      // Disable cloud routing on backend
      await apiFetch<void>('/v1/config/cloud-key', {
        baseUrl: getBackendUrl(),
        method: 'POST',
        body: JSON.stringify({ api_key: '' }),
      });

      // Remove from Electron preferences
      if (typeof window !== 'undefined' && 'rigrun' in window) {
        try {
          await window.rigrun!.preferences.delete('openrouter_api_key');
        } catch {
          // ignore
        }
      }

      setHasStoredKey(false);
      setApiKey('');
      setStatus('idle');
      onKeyConfigured();
    } catch {
      setStatus('error');
      setErrorMsg('Failed to clear API key');
    }
  }, [onKeyConfigured]);

  return (
    <>
      <div className="flex items-center gap-2">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          Cloud Routing
        </h3>
        <FeatureTierTag featureId="cloud-models" />
        {hasStoredKey && (
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'var(--c-success-bg)', color: 'var(--c-success)' }}
          >
            <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: '#5EC269' }} />
            Connected
          </span>
        )}
      </div>

      <div
        className="flex flex-col gap-3 rounded-lg px-4 py-3"
        style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
      >
        <div className="flex items-start gap-3">
          {/* Key icon */}
          <svg
            className="h-4 w-4 shrink-0 mt-0.5"
            style={{ color: 'var(--c-text-secondary)' }}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z"
            />
          </svg>
          <div className="flex-1 min-w-0">
            <p className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              OpenRouter API Key
            </p>
            <p className="text-[10px] mt-0.5" style={{ color: 'var(--c-text-tertiary)' }}>
              {hasStoredKey
                ? 'Cloud routing is active. Complex queries will be routed to Claude, GPT-4, and other powerful models.'
                : (<>Cloud routing is off. With a key stored here, complex queries go to Claude, GPT-4 and 300+ other models. Keys are free from{' '}
                    <a href="https://openrouter.ai/keys" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--c-accent)', textDecoration: 'underline' }}>openrouter.ai/keys</a>
                  </>)}
            </p>
          </div>
        </div>

        {/* Input row */}
        <div className="flex items-center gap-2">
          <div
            className="flex flex-1 items-center gap-2 rounded-md px-3 py-1.5"
            style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
          >
            <input
              ref={inputRef}
              // FINISH.md P3-2823 (c). The id is the target of the Cloud
              // section's empty state, which used to send the reader to a
              // DIFFERENT TAB for this field.
              id="openrouter-api-key"
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && apiKey.trim()) handleSave(); }}
              placeholder={hasStoredKey ? 'sk-or-****  (key stored)' : 'sk-or-v1-...'}
              className="flex-1 bg-transparent text-[10px] outline-none placeholder:opacity-50"
              style={{ color: 'var(--c-text-primary)' }}
              autoComplete="off"
              spellCheck={false}
            />
            <button
              type="button"
              className="shrink-0 rounded p-0.5 transition-colors"
              style={{ color: 'var(--c-text-tertiary)' }}
              onClick={() => setShowKey(!showKey)}
              aria-label={showKey ? 'Hide API key' : 'Show API key'}
            >
              <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {showKey ? (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88" />
                ) : (
                  <>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </>
                )}
              </svg>
            </button>
          </div>

          {/* Save button */}
          <button
            type="button"
            disabled={!apiKey.trim() || status === 'saving'}
            className="shrink-0 rounded px-3 py-1.5 text-[10px] font-medium transition-colors disabled:opacity-40"
            style={{
              backgroundColor: status === 'success' ? '#1D3A2A' : 'var(--c-accent)',
              color: status === 'success' ? '#5EC269' : 'var(--c-bg-primary)',
            }}
            onClick={handleSave}
          >
            {status === 'saving' ? 'Verifying...' : status === 'success' ? 'Connected!' : 'Save'}
          </button>

          {/* Clear button (only when key is stored) */}
          {hasStoredKey && (
            <button
              type="button"
              className="shrink-0 rounded px-2 py-1.5 text-[10px] font-medium transition-colors"
              style={{ color: '#FCA5A5', backgroundColor: 'transparent' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = 'rgba(185,28,28,0.3)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'transparent';
              }}
              onClick={handleClear}
            >
              Clear
            </button>
          )}
        </div>

        {/* Error message */}
        {status === 'error' && errorMsg && (
          <p className="text-[10px]" style={{ color: '#FCA5A5' }}>
            {errorMsg}
          </p>
        )}
      </div>
    </>
  );
}

// -- Cloud Models Section ----------------------------------------------------

function CloudModelsSection({
  cloudConfigured,
  cloudModels,
  loadingCloud,
  favoritedCloudModels,
  cloudSearch,
  onSearchChange,
  onToggleFavorite,
}: {
  cloudConfigured: boolean;
  cloudModels: CloudModel[];
  loadingCloud: boolean;
  favoritedCloudModels: string[];
  cloudSearch: string;
  onSearchChange: (q: string) => void;
  onToggleFavorite: (id: string) => void;
}) {
  return (
    <>
      <div className="flex items-center gap-2">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          Cloud Models
        </h3>
        <FeatureTierTag featureId="cloud-models" />
        <span
          className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
          style={{ backgroundColor: 'rgba(96,165,250,0.15)', color: '#60A5FA' }}
        >
          OpenRouter
        </span>
      </div>

      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        {!cloudConfigured ? (
          <div className="px-4 py-6 text-center">
            {/*
              FINISH.md P3-2823 (c) -- THE SCREEN SENT THE READER SOMEWHERE ELSE
              FOR A FIELD IT ALREADY CONTAINS.

              This read *"Add your API key in Routing settings"* -- and
              `CloudAPIKeySection`, with an `OpenRouter API Key` input, is
              rendered by THIS component about eight hundred lines above, in
              the tab the reader is looking at. So the one screen held both
              the field and an instruction to go and find it elsewhere.

              It is also the owner principle in miniature: the app knows what
              needs to happen, so the app does it, behind a control that says
              what it is about to do. The sentence is now the control, which
              is the pairing WAVES.md asks for -- an imperative with nothing
              to press is the shape that keeps being filed.

              ONE STRING, NOT TWO, and deliberately: this file sits at 49 in
              `i18n-baseline.json` with no headroom, so a second sentence
              here would turn `i18n-gate` red and the only cure would be a
              regeneration of a protected baseline ([[P0-2800]]).
            */}
            <button
              type="button"
              className="text-[10px] underline underline-offset-2"
              style={{ color: 'var(--c-accent)' }}
              onClick={() => {
                const field = document.getElementById('openrouter-api-key');
                if (!field) return;
                field.scrollIntoView({ block: 'center' });
                field.focus();
              }}
            >
              OpenRouter is not configured. Add your API key above to access 300+ cloud models.
            </button>
          </div>
        ) : (
          <>
            {/* Search */}
            <div className="px-4 py-2.5" style={{ borderBottom: '1px solid var(--c-border)' }}>
              <div
                className="flex items-center gap-2 rounded-md px-3 py-1.5"
                style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
              >
                <svg
                  className="h-3 w-3 shrink-0"
                  style={{ color: 'var(--c-text-tertiary)' }}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                  />
                </svg>
                <input
                  type="text"
                  placeholder="Search cloud models..."
                  value={cloudSearch}
                  onChange={(e) => onSearchChange(e.target.value)}
                  className="flex-1 bg-transparent text-[10px] outline-none placeholder:opacity-50"
                  style={{ color: 'var(--c-text-primary)' }}
                />
              </div>
            </div>

            {/* Model list */}
            <div style={{ maxHeight: 300, overflowY: 'auto' }}>
              {loadingCloud && cloudModels.length === 0 ? (
                <div className="px-4 py-6 text-center">
                  <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                    Loading cloud models...
                  </span>
                </div>
              ) : cloudModels.length === 0 ? (
                <div className="px-4 py-6 text-center">
                  <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                    No models found.
                  </span>
                </div>
              ) : (
                cloudModels.map((model) => (
                  <CloudModelRow
                    key={model.id}
                    model={model}
                    isFavorited={favoritedCloudModels.includes(model.id)}
                    onToggleFavorite={onToggleFavorite}
                  />
                ))
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}

// -- Cloud Model Row ---------------------------------------------------------

function CloudModelRow({
  model,
  isFavorited,
  onToggleFavorite,
}: {
  model: CloudModel;
  isFavorited: boolean;
  onToggleFavorite: (id: string) => void;
}) {
  const provider = extractProvider(model.id);

  return (
    <div
      className="flex items-center gap-3 px-4 py-2"
      style={{ borderBottom: '1px solid var(--c-border)' }}
    >
      {/* Favorite star */}
      <button
        type="button"
        className="shrink-0 rounded p-0.5 transition-colors"
        style={{ color: isFavorited ? '#F59E0B' : 'var(--c-text-tertiary)' }}
        onMouseEnter={(e) => {
          if (!isFavorited) e.currentTarget.style.color = '#F59E0B';
        }}
        onMouseLeave={(e) => {
          if (!isFavorited) e.currentTarget.style.color = 'var(--c-text-tertiary)';
        }}
        onClick={() => onToggleFavorite(model.id)}
        aria-label={isFavorited ? `Remove ${model.name} from favorites` : `Add ${model.name} to favorites`}
      >
        <svg className="h-3 w-3" fill={isFavorited ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.5}
            d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
          />
        </svg>
      </button>

      {/* Model info */}
      <div className="flex flex-1 flex-col gap-0.5 min-w-0">
        <span className="text-xs font-medium truncate" style={{ color: 'var(--c-text-primary)' }}>
          {model.name}
        </span>
        <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {provider}
        </span>
      </div>

      {/* Context length */}
      {model.context_length != null && (
        <span className="text-[10px] shrink-0 tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
          {model.context_length >= 1000
            ? `${(model.context_length / 1000).toFixed(0)}k ctx`
            : `${model.context_length} ctx`}
        </span>
      )}

      {/* Price */}
      {model.pricing != null && (
        <span className="text-[10px] shrink-0 tabular-nums" style={{ color: 'var(--c-text-tertiary)' }}>
          ${((Number(model.pricing.prompt) ?? 0) * 1e6).toFixed(2)}/M
        </span>
      )}
    </div>
  );
}
