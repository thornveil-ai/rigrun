// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import type { RoutingTierName } from '@rigrun/shared';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// RoutingSettings
//
// Desktop settings panel for the multi-factor routing engine. Controls the
// speed/cost/quality slider, tier toggles, budget limits, paranoid mode,
// and displays real-time provider health status.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Panel state. `disabled_tiers` is a UI-side representation (the switches are
 *  "on = enabled"); the wire contract is an allow-list. See toEnabledTiers. */
interface RoutingConfig {
  slider_position: number;
  disabled_tiers: string[];
  /** P0-105: the tiers this panel renders no switch for (Cache, Cloud), held
   *  exactly as the server last reported them so a save echoes them back
   *  instead of asserting them. See toEnabledTiers / toUnrenderedTiers. */
  unrendered_tiers: string[];
  daily_budget_cents: number;
  session_budget_cents: number;
  paranoid: boolean;
}

/** Exactly what PUT /api/v1/routing/config accepts. The backend now rejects
 *  unknown keys with a 400 naming them, so this type is load-bearing: an extra
 *  property here fails the save instead of being silently dropped. */
interface RoutingConfigUpdate {
  slider_position: number;
  enabled_tiers: string[];
  daily_budget_cents: number;
  session_budget_cents: number;
}

/** What GET /api/v1/routing/config returns. */
interface RoutingConfigResponse {
  slider_position: number;
  enabled_tiers?: string[];
  daily_budget_cents: number;
  daily_spent_cents?: number;
  session_budget_cents: number;
  session_spent_cents?: number;
  budget_enforced?: boolean;
  paranoid_mode?: boolean;
}

interface ProviderHealth {
  provider: string;
  status: 'healthy' | 'degraded' | 'down' | 'unknown' | 'not_configured' | 'air_gapped';
  latency_ms: number;
  latency_estimated?: boolean;
  last_check: string;
  error?: string;
}

/** Raw provider shape from the backend (may use different field names). */
interface RawProvider {
  provider?: string;
  tier?: string;
  status?: string;
  state?: string;
  latency_ms?: number;
  avg_latency_ms?: number;
  latency_estimated?: boolean;
  last_check?: string;
  error?: string;
}

interface HealthResponse {
  providers: RawProvider[];
}

type TierInfo = {
  /**
   * The exact tier name the backend accepts inside enabled_tiers.
   *
   * WAVE 36 (GATE-CONTRACT): this was `string`, and `string` is what let P1-33
   * compile -- 'local' and 'gpt-4o' sent against a backend allow-list of
   * 'Local' and 'GPT-4o'. The save returned 200 and the toggles changed
   * nothing. RoutingTierName is the GENERATED union from go-server/openapi.yaml,
   * which .github/scripts/check-contract-enums.mjs gates against
   * router.Tier.String(), so a mis-cased or invented id is now a type error
   * where it is written rather than a silent no-op at runtime.
   */
  id: RoutingTierName;
  label: string;
  description: string;
};

// P1-33: these ids are the backend's wire names, verbatim.
//
// They used to be lowercase ('local', 'gpt-4o') and were sent under the key
// disabled_tiers, which is not a field on PUT /api/v1/routing/config.
// encoding/json dropped the whole array, the save returned 200, and the
// toggles changed nothing -- then reset themselves on the next reload. The
// backend's contract is an ALLOW-list of capitalised names validated against
// routingapi.validTierNames, so the panel speaks that.
const TIERS: TierInfo[] = [
  { id: 'Local', label: 'Local', description: 'Runs on this device' },
  { id: 'Auto', label: 'Cloud auto', description: 'A cloud service picks the model (paid)' },
  { id: 'Haiku', label: 'Haiku', description: 'Fast, low-cost' },
  { id: 'Sonnet', label: 'Sonnet', description: 'Balanced quality' },
  { id: 'Opus', label: 'Opus', description: 'Maximum quality' },
  { id: 'GPT-4o', label: 'GPT-4o', description: 'OpenAI flagship' },
];

// Tiers the backend knows about that this panel deliberately renders no switch
// for. Saving the panel must not disable the semantic cache and the generic
// cloud tier as a side effect of their having no checkbox -- a control changing
// something it does not name.
//
// P0-105: that reasoning is right and this code got it half right. These two
// used to be *appended unconditionally* to every allow-list the panel sent, so
// the same rule that protected them from being switched off also switched them
// on: a profile restricted to enabled_tiers ['Local'] came back from a slider
// drag as ['Local','Cache','Cloud']. It protected the removal direction and
// created the addition direction -- and the direction it created is the one
// that turns cloud routing on behind a local-first user's back.
//
// The panel has no opinion about these tiers, so it must not form one in
// either direction. It records what the server reported (toUnrenderedTiers)
// and echoes exactly that back (toEnabledTiers). Nothing is added that the
// server did not already have on; nothing is removed that it did.
const UNRENDERED_TIERS = ['Cache', 'Cloud'] as const;

/** Panel state (disabled list) -> wire (allow-list).
 *
 *  `preservedUnrendered` is the server's own answer for the tiers this panel
 *  renders no switch for, from toUnrenderedTiers. It is passed explicitly, and
 *  is not optional, so that a future caller cannot silently reintroduce the
 *  "assume they're on" default that P0-105 was. */
export function toEnabledTiers(disabled: string[], preservedUnrendered: string[]): string[] {
  const off = new Set(disabled);
  const keep = new Set(preservedUnrendered);
  return [
    ...TIERS.map((t) => t.id).filter((id) => !off.has(id)),
    ...UNRENDERED_TIERS.filter((t) => keep.has(t)),
  ];
}

/** Wire (allow-list) -> panel state (disabled list).
 *  An absent or empty allow-list is the backend's "every tier is permitted". */
export function toDisabledTiers(enabled: string[] | undefined): string[] {
  if (!enabled || enabled.length === 0) return [];
  const on = new Set(enabled);
  return TIERS.map((t) => t.id).filter((id) => !on.has(id));
}

/** Wire (allow-list) -> the switch-less tiers the server currently has on.
 *  An absent or empty allow-list is the backend's "every tier is permitted",
 *  so reporting both back is a report of the server's state, not an addition. */
export function toUnrenderedTiers(enabled: string[] | undefined): string[] {
  if (!enabled || enabled.length === 0) return [...UNRENDERED_TIERS];
  const on = new Set(enabled);
  return UNRENDERED_TIERS.filter((t) => on.has(t));
}

const STATUS_DOT_CLASSES: Record<string, string> = {
  healthy: 'bg-tier-local',
  degraded: 'bg-security-consentAmber',
};

const STATUS_DOT_STYLES: Record<string, React.CSSProperties> = {
  down: { backgroundColor: 'var(--c-danger)' },
};

const STATUS_LABELS: Record<string, string> = {
  healthy: 'Healthy',
  degraded: 'Degraded',
  down: 'Down',
  unknown: 'Unknown',
  not_configured: 'Not set up',
  air_gapped: 'Off (Air-gapped)',
};

/** Normalize backend health status strings to expected values.
 *  Circuit breaker semantics: closed = healthy, half_open = degraded, open = down.
 *
 *  P3-132: this used to end `return 'down'` for everything it did not
 *  recognise, which swept up the backend's explicit "unknown". The server
 *  emits that deliberately -- when no monitor is attached nothing has observed
 *  the tier, and its own comment reads "saying closed here would be an
 *  assertion nothing backs". Rendering it as a red "Down" is that same
 *  unbacked assertion pointed the other way. Only a tripped circuit is down. */
function normalizeHealthStatus(raw: string): ProviderHealth['status'] {
  const lower = raw.toLowerCase();
  if (lower === 'healthy' || lower === 'closed') return 'healthy';
  if (lower === 'degraded' || lower === 'half_open' || lower === 'half-open') return 'degraded';
  if (lower === 'down' || lower === 'open') return 'down';
  if (lower === 'not_configured') return 'not_configured';
  if (lower === 'air_gapped') return 'air_gapped';
  return 'unknown';
}

const DEFAULT_CONFIG: RoutingConfig = {
  slider_position: 0.5,
  disabled_tiers: [],
  // P0-105: empty, not [...UNRENDERED_TIERS]. Before the server has answered
  // the panel knows nothing about these tiers, and "knows nothing" must not
  // save as "on". Every load path overwrites this from the response.
  unrendered_tiers: [],
  daily_budget_cents: 0,
  session_budget_cents: 0,
  paranoid: false,
};

/** Server-owned budget facts. Read-only here; the panel never invents them. */
interface BudgetStatus {
  dailySpentCents: number;
  sessionSpentCents: number;
  /** False means no routing engine is attached and the limits are stored
   *  preferences only. The card must not imply enforcement in that case. */
  enforced: boolean;
}

const DEFAULT_BUDGET_STATUS: BudgetStatus = {
  dailySpentCents: 0,
  sessionSpentCents: 0,
  enforced: false,
};

// ---------------------------------------------------------------------------
// Hook: useRoutingConfig
// ---------------------------------------------------------------------------

function useRoutingConfig() {
  const [config, setConfig] = useState<RoutingConfig>(DEFAULT_CONFIG);
  const [budgetStatus, setBudgetStatus] = useState<BudgetStatus>(DEFAULT_BUDGET_STATUS);
  // P3-132: null is "no health data was fetched", which is a different fact
  // from an empty list ("the backend answered, and reported nothing"). The
  // panel used to collapse both into [] and then paper over it with four
  // invented providers, all asserted Down.
  const [health, setHealth] = useState<ProviderHealth[] | null>(null);
  /**
   * P3-166: true when the last 30s health poll failed, so the numbers on screen
   * are the previous reading rather than a current one. Starts false because
   * the initial load has its own error path (`loadError`); this is specifically
   * about the refresh going quiet after a successful first fetch.
   */
  const [healthStale, setHealthStale] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  // P3-78: a failed SAVE used to set the same `error` a failed LOAD did, and
  // the panel replaces itself wholesale when that is set. A refused paranoid
  // PUT therefore blanked the entire Routing tab behind the words "Failed to
  // load routing config" -- a load message for a save failure, with the
  // air-gapped switch no longer on screen to show its real state or be
  // retried. A load that never returned means there is nothing to render; a
  // save that was refused means the panel must stay up and say so.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // P3-78: the last config the server actually confirmed. A refused save is
  // rolled back to this, so the panel never sits there displaying a setting
  // the backend rejected as though it were in force.
  const lastSavedRef = useRef<RoutingConfig>(DEFAULT_CONFIG);

  // Load config + health on mount
  useEffect(() => {
    let cancelled = false;

    async function load() {
      setIsLoading(true);
      setLoadError(null);
      try {
        const [configData, healthData] = await Promise.all([
          apiFetch<RoutingConfigResponse>('/routing/config'),
          apiFetch<HealthResponse>('/routing/health').catch(() => null),
        ]);

        if (!cancelled) {
          // P1-33: map field by field rather than spreading the response.
          // The old `...configData` spread pulled server-only fields
          // (daily_spent_cents, budget_enforced, paranoid_mode) into the form
          // state and then PUT them straight back, and it never read
          // enabled_tiers at all -- so the toggles reset on every reload.
          const loaded: RoutingConfig = {
            slider_position: configData.slider_position ?? DEFAULT_CONFIG.slider_position,
            disabled_tiers: toDisabledTiers(configData.enabled_tiers),
            unrendered_tiers: toUnrenderedTiers(configData.enabled_tiers),
            daily_budget_cents: configData.daily_budget_cents ?? 0,
            session_budget_cents: configData.session_budget_cents ?? 0,
            // Backend returns paranoid_mode, map to our paranoid field
            paranoid: configData.paranoid_mode ?? false,
          };
          lastSavedRef.current = loaded;
          setConfig(loaded);
          setBudgetStatus({
            dailySpentCents: configData.daily_spent_cents ?? 0,
            sessionSpentCents: configData.session_spent_cents ?? 0,
            enforced: configData.budget_enforced ?? false,
          });
        }

        if (healthData && !cancelled) {
          // Normalize API response fields to match ProviderHealth interface.
          // Backend returns {tier, state, avg_latency_ms} instead of
          // {provider, status, latency_ms}.
          const raw = healthData.providers ?? [];
          const normalized: ProviderHealth[] = raw.map((p) => ({
            provider: p.provider ?? p.tier ?? '',
            status: normalizeHealthStatus(p.status ?? p.state ?? 'unknown'),
            latency_ms: p.latency_ms ?? p.avg_latency_ms ?? 0,
            latency_estimated: p.latency_estimated,
            last_check: p.last_check ?? '',
            error: p.error,
          }));
          setHealth(normalized);
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshHealth = useCallback(async () => {
    const data = await apiFetch('/routing/health');
    const obj = typeof data === 'object' && data !== null ? (data as HealthResponse) : { providers: [] };
    const raw = Array.isArray(obj.providers) ? obj.providers : [];
    const normalized: ProviderHealth[] = raw.map((p) => ({
      provider: (p.provider ?? p.tier ?? '') as string,
      status: normalizeHealthStatus((p.status ?? p.state ?? 'unknown') as string),
      latency_ms: (p.latency_ms ?? p.avg_latency_ms ?? 0) as number,
      latency_estimated: p.latency_estimated,
      last_check: (p.last_check ?? '') as string,
      error: p.error as string | undefined,
    }));
    setHealth(normalized);
    setHealthStale(false);
  }, []);

  // Poll health every 30s
  useEffect(() => {
    const interval = setInterval(async () => {
      try {
        await refreshHealth();
      } catch {
        // FINISH.md P3-166. This used to read "Silently ignore health poll
        // failures", and it did exactly that: the numbers already on screen
        // stayed there, under a heading that promises "Refreshes every 30s",
        // for as long as the backend stayed unreachable. A panel whose whole
        // job is to say whether things are up cannot answer "is this current?"
        // with silence -- the failure mode looked identical to everything
        // being fine.
        //
        // The stale data is KEPT rather than cleared: the last known state is
        // more useful than an empty list, and 32F's work made this panel
        // faithful about what it does know. What it needed was to stop
        // implying the reading is fresh.
        setHealthStale(true);
      }
    }, 30_000);
    return () => clearInterval(interval);
  }, [refreshHealth]);

  // Debounced save for routing config (slider, tiers, budget — NOT paranoid)
  const saveRoutingConfig = useCallback((next: RoutingConfig) => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
    }

    debounceRef.current = setTimeout(async () => {
      setIsSaving(true);
      try {
        // P1-33: an explicit body of exactly the four keys the endpoint
        // implements. The previous rest-spread shipped whatever happened to be
        // in state, which is how disabled_tiers and session_budget_cents were
        // being sent to a decoder that had neither. The backend now 400s on an
        // unknown key, so this object is checked in both directions.
        const body: RoutingConfigUpdate = {
          slider_position: next.slider_position,
          enabled_tiers: toEnabledTiers(next.disabled_tiers, next.unrendered_tiers),
          daily_budget_cents: next.daily_budget_cents,
          session_budget_cents: next.session_budget_cents,
        };
        // Reconcile with the server's authoritative numbers instead of
        // discarding the response: the engine clamps and owns the live limits.
        const saved = await apiFetch<{ success: boolean; config: RoutingConfigResponse }>(
          '/routing/config',
          { method: 'PUT', body: JSON.stringify(body) },
        );
        if (saved?.config) {
          setBudgetStatus({
            dailySpentCents: saved.config.daily_spent_cents ?? 0,
            sessionSpentCents: saved.config.session_spent_cents ?? 0,
            enforced: saved.config.budget_enforced ?? false,
          });
        }
        lastSavedRef.current = next;
        setSaveError(null);
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
        // P3-78: roll back to the last config the server confirmed. Leaving
        // the rejected value on screen is the panel reporting a routing
        // posture the backend does not have. Paranoid is saved through a
        // different call, so its live value is kept.
        setConfig((prev) => ({ ...lastSavedRef.current, paranoid: prev.paranoid }));
      } finally {
        setIsSaving(false);
      }
    }, 500);
  }, []);

  // Save paranoid mode immediately (no debounce — it's a security toggle).
  //
  // P1-33: this used to PUT /v1/admin/config, which requires admin scope and
  // MFA, so the switch 403'd for any non-admin user -- another control in this
  // panel that did nothing. The sidebar shield toggles the same flag through
  // PUT /api/v1/routing/config, which the backend deliberately does NOT gate on
  // admin scope ("not an admin-only operation", routingapi service.go). One
  // toggle, one endpoint.
  const saveParanoid = useCallback(async (value: boolean) => {
    setIsSaving(true);
    try {
      await apiFetch<void>('/routing/config', {
        method: 'PUT',
        body: JSON.stringify({ paranoid_mode: value }),
      });
      setSaveError(null);
      await refreshHealth().catch(() => {});
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      // P3-78: revert, and tell the rest of the app. updateConfig has already
      // flipped this panel's state and dispatched paranoid-mode-changed, so
      // the sidebar shield is showing air-gapped ON for a value the server
      // just refused. The sidebar's own toggle reverts and re-broadcasts on
      // failure; this one did neither, so the app claimed a security posture
      // nothing was enforcing. Same event, same correction.
      setConfig((prev) => (prev.paranoid === value ? { ...prev, paranoid: !value } : prev));
      window.dispatchEvent(
        new CustomEvent('paranoid-mode-changed', { detail: !value }),
      );
    } finally {
      setIsSaving(false);
    }
  }, [refreshHealth]);

  // Cleanup debounce on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }
    };
  }, []);

  const updateConfig = useCallback(
    (partial: Partial<RoutingConfig>) => {
      setConfig((prev) => {
        const next = { ...prev, ...partial };
        // Route saves to the correct endpoint
        if (partial.paranoid !== undefined) {
          saveParanoid(partial.paranoid);
        }
        // Only save routing fields if non-paranoid fields changed
        const hasRoutingChanges = Object.keys(partial).some((k) => k !== 'paranoid');
        if (hasRoutingChanges) {
          saveRoutingConfig(next);
        }
        return next;
      });
      // Sync paranoid mode across components (sidebar shield, etc.)
      if (partial.paranoid !== undefined) {
        window.dispatchEvent(
          new CustomEvent('paranoid-mode-changed', { detail: partial.paranoid }),
        );
      }
    },
    [saveRoutingConfig, saveParanoid],
  );

  // Listen for paranoid mode changes from other components (e.g. sidebar shield).
  // Only update local state — the source component already persists via API.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      setConfig((prev) => {
        if (prev.paranoid === detail) return prev;
        return { ...prev, paranoid: detail };
      });
    };
    window.addEventListener('paranoid-mode-changed', handler);
    return () => window.removeEventListener('paranoid-mode-changed', handler);
  }, []);

  return { config, budgetStatus, health, healthStale, isLoading, loadError, saveError, isSaving, updateConfig };
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

const SliderCard = React.memo(function SliderCard({
  value,
  onChange,
}: {
  value: number;
  onChange: (v: number) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="rounded-lg border p-4 shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
      <h2 className="mb-1 text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
        Speed / Cost / Quality
      </h2>
      <p className="mb-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        Drag toward Speed for fast cheap responses, or Quality for maximum
        accuracy.
      </p>

      <div className="flex items-center gap-3">
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>Speed</span>
        <input
          type="range"
          aria-label={t('routing.slider.title')}
          min={0}
          max={1}
          step={0.01}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="h-2 flex-1 cursor-pointer appearance-none rounded-full"
          style={{ backgroundColor: 'var(--c-bg-secondary)', accentColor: 'var(--c-accent)' }}
        />
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>Quality</span>
      </div>

      <p className="mt-2 text-center text-xs tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
        {value < 0.33 ? 'Faster, cheaper' : value > 0.67 ? 'Higher quality' : 'Balanced'}
      </p>
    </div>
  );
});

const TierTogglesCard = React.memo(function TierTogglesCard({
  disabledTiers,
  onChange,
  paranoid,
  preservedUnrendered,
}: {
  disabledTiers: string[];
  onChange: (tiers: string[]) => void;
  paranoid: boolean;
  /** Tiers the server has on that this panel renders no switch for. They are
   *  usable, so they count towards "something can still answer" -- the same
   *  reason toEnabledTiers echoes them back rather than dropping them. */
  preservedUnrendered: string[];
}) {
  const { t } = useTranslation('settings');

  /*
   * FINISH.md P3-167: air-gapped mode plus Local switched off left NO usable
   * tier at all.
   *
   * Found by 32F, which deliberately did not force Local back on: a control
   * that silently changes a setting it does not name is the P0-105 failure mode
   * 32F had just finished removing from this file. That restraint was right,
   * and it left the product decision open: refuse, warn-and-allow, or allow
   * silently (what shipped).
   *
   * REFUSE, with the reason said out loud. Warn-and-allow leaves a reachable
   * configuration in which nothing can answer a message, and the place that
   * discovers it is the composer, not this panel. Allowing silently is what
   * this row is about. Refusing is the only option that neither lies about what
   * the switch did nor strands the user -- and unlike forcing the tier back on,
   * the refusal is visible, attributed, and leaves the stored config exactly as
   * the user last saved it.
   *
   * The invariant is general -- at least one tier must remain usable -- and
   * air-gapped mode is one way to reach it, not a special case. Note this
   * became reachable BECAUSE P3-78 was fixed: Local used to be greyed out under
   * air-gapped mode, so the state was unreachable by accident rather than
   * prevented by design.
   *
   * The switch stays clickable rather than being disabled like the tiers the
   * air-gapped override already covers. Those are OVERRIDDEN -- the setting is
   * one thing and the effective value is another, which is a state to announce.
   * This one is REFUSED: the setting does not change, and a refusal the user
   * never triggers is a refusal they never read.
   */
  const [refusal, setRefusal] = useState<string | null>(null);

  const handleToggle = useCallback(
    (tierId: string) => {
      const isDisabled = disabledTiers.includes(tierId);
      const next = isDisabled
        ? disabledTiers.filter((x) => x !== tierId)
        : [...disabledTiers, tierId];

      // Which tiers could actually serve a request under the resulting config.
      //
      // Under air-gapped mode that is Local and nothing else, whatever the
      // other switches say -- which is what the override below already renders,
      // and why the unrendered tiers do not rescue it.
      //
      // Otherwise the unrendered tiers the server has on DO count: Cache and
      // Cloud are real tiers this panel simply draws no switch for, so a
      // profile down to ['Cache','Cloud'] still has something that can answer.
      // Treating them as absent would refuse a configuration that works.
      const usable = paranoid
        ? TIERS.filter((tier) => tier.id === 'Local' && !next.includes(tier.id))
        : [
            ...TIERS.filter((tier) => !next.includes(tier.id)).map((tier) => tier.id),
            ...preservedUnrendered,
          ];
      if (usable.length === 0) {
        setRefusal(
          paranoid
            ? t('routing.tiers.refusedAirGapped')
            : t('routing.tiers.refusedLastTier'),
        );
        return;
      }

      setRefusal(null);
      onChange(next);
    },
    [disabledTiers, onChange, paranoid, preservedUnrendered, t],
  );

  return (
    <div className="rounded-lg border p-4 shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
      <div className="mb-1 flex items-center gap-2">
        <h2 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          Tier Toggles
        </h2>
        <FeatureTierTag featureId="cloud-models" />
      </div>
      <p className="mb-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        Enable or disable individual routing tiers.
      </p>

      <div className="space-y-2">
        {TIERS.map((tier) => {
          const isDisabled = disabledTiers.includes(tier.id);
          // P3-78: `tier.id !== 'local'` against ids that are the backend's
          // capitalised wire names matched every tier including Local, so
          // air-gapped mode greyed out the one tier that still works -- while
          // the note below it read "Only local models are available". The
          // same lowercase assumption is what P1-33 removed 90 lines above.
          const forceLocal = paranoid && tier.id !== 'Local';
          return (
            <label
              key={tier.id}
              className="flex items-center justify-between rounded-md px-2 py-1.5"
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--c-bg-secondary)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = ''; }}
            >
              <div>
                <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                  {tier.label}
                </span>
                <span className="ml-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  {tier.description}
                </span>
              </div>
              {/* P3-78: aria-checked and the knob report the setting this
                  switch actually holds. They used to be forced to "off" under
                  air-gapped mode, so a screen reader was told every tier was
                  disabled -- including the ones that flip straight back on the
                  moment air-gapped mode is turned off, which is proof they were
                  never off. The override is a separate fact, and it is named:
                  the control is disabled, dimmed, and says so in its label. */}
              <button
                type="button"
                role="switch"
                aria-label={
                  forceLocal
                    ? t('routing.tiers.toggleAriaAirGapped', { tier: tier.label })
                    : t('routing.tiers.toggleAria', { tier: tier.label })
                }
                aria-checked={!isDisabled}
                disabled={forceLocal}
                title={forceLocal ? t('routing.tiers.overriddenByAirGapped') : undefined}
                onClick={() => handleToggle(tier.id)}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                  forceLocal
                    ? 'cursor-not-allowed opacity-50'
                    : ''
                }`}
                style={{
                  backgroundColor: isDisabled
                    ? 'var(--c-toggle-track)'
                    : 'var(--c-accent)',
                }}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full shadow transition-transform ${
                    !isDisabled ? 'translate-x-[22px]' : 'translate-x-[3px]'
                  }`}
                  style={{ backgroundColor: 'var(--c-bg-surface)' }}
                />
              </button>
            </label>
          );
        })}
      </div>

      {refusal && (
        <p
          className="mt-2 text-xs"
          style={{ color: 'var(--c-danger, #EF5350)' }}
          role="alert"
          data-testid="tier-toggle-refused"
        >
          {refusal}
        </p>
      )}

      {paranoid && (
        <p className="mt-2 text-xs text-security-consentAmber">
          Air-gapped mode is active. Only local models are available.
        </p>
      )}
    </div>
  );
});

function formatSpentDollars(cents: number): string {
  if (cents > 0 && cents < 1) return 'less than $0.01';
  return `$${(cents / 100).toFixed(2)}`;
}

const BudgetCard = React.memo(function BudgetCard({
  dailyBudget,
  sessionBudget,
  status,
  onDailyChange,
  onSessionChange,
}: {
  dailyBudget: number;
  sessionBudget: number;
  status: BudgetStatus;
  onDailyChange: (v: number) => void;
  onSessionChange: (v: number) => void;
}) {
  return (
    <div className="rounded-lg border p-4 shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
      <h2 className="mb-1 text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
        Budget Limits
      </h2>
      {/* P1-33: the backend reports whether a routing engine is attached. When
          it is not, these numbers are stored preferences and nothing refuses a
          request past them, so the card must not claim otherwise. */}
      <p className="mb-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {status.enforced
          ? 'Set spending limits in dollars. Use 0 for unlimited. Requests past a limit are refused, never downgraded to a cheaper model.'
          : 'Set spending limits in dollars. Use 0 for unlimited. No routing engine is attached, so these are saved preferences only — nothing is enforced yet.'}
      </p>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label
            htmlFor="daily-budget"
            className="mb-1 block text-xs font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Daily limit (US dollars)
          </label>
          <input
            id="daily-budget"
            type="number"
            min={0}
            step={0.01}
            value={dailyBudget / 100}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              onDailyChange(Number.isNaN(v) ? 0 : Math.max(0, Math.round(v * 100)));
            }}
            className="w-full rounded-md border px-3 py-1.5 text-sm tabular-nums shadow-sm focus:outline-none"
            style={{ borderColor: 'var(--c-border)', color: 'var(--c-text-primary)' }}
          />
          <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {dailyBudget === 0 ? 'Unlimited' : `$${(dailyBudget / 100).toFixed(2)}/day`}
            {status.enforced && ` · ${formatSpentDollars(status.dailySpentCents)} spent today`}
          </p>
        </div>

        <div>
          <label
            htmlFor="session-budget"
            className="mb-1 block text-xs font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Session limit (US dollars)
          </label>
          <input
            id="session-budget"
            type="number"
            min={0}
            step={0.01}
            value={sessionBudget / 100}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              onSessionChange(Number.isNaN(v) ? 0 : Math.max(0, Math.round(v * 100)));
            }}
            className="w-full rounded-md border px-3 py-1.5 text-sm tabular-nums shadow-sm focus:outline-none"
            style={{ borderColor: 'var(--c-border)', color: 'var(--c-text-primary)' }}
          />
          <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {sessionBudget === 0 ? 'Unlimited' : `$${(sessionBudget / 100).toFixed(2)}/session`}
            {status.enforced && ` · ${formatSpentDollars(status.sessionSpentCents)} spent this session`}
          </p>
        </div>
      </div>
    </div>
  );
});

const HealthCard = React.memo(function HealthCard({
  providers,
  stale,
}: {
  /** null means no health data was fetched. See useRoutingConfig. */
  providers: ProviderHealth[] | null;
  /** P3-166: the last 30s refresh failed, so what is shown is a previous reading. */
  stale?: boolean;
}) {
  const { t } = useTranslation('settings');
  // P3-132: this card used to substitute a hardcoded Local/Haiku/Sonnet/Opus
  // list, every one of them marked Down, whenever it had no data -- under a
  // heading promising "real-time status ... refreshes every 30s". A request
  // that never returned was rendered as four confirmed failures, two of them
  // for providers the user has never configured. The Budget card three
  // components up already refuses to claim facts the server did not give it;
  // this one now holds the same line. Nothing is listed that was not fetched.
  if (providers === null) {
    return (
      <div className="rounded-lg border p-4 shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
        <h2 className="mb-1 text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          {t('routing.health.title')}
        </h2>
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {t('routing.health.unavailable')}
        </p>
      </div>
    );
  }

  const visibleProviders = providers.filter((entry) => entry.status !== 'not_configured');
  const hasUnconfiguredCloud = visibleProviders.length < providers.length;

  return (
    <div className="rounded-lg border p-4 shadow-sm" style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
      <h2 className="mb-1 text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
        {t('routing.health.title')}
      </h2>
      <p className="mb-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {t('routing.health.description')}
      </p>

      {providers.length === 0 && (
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {t('routing.health.none')}
        </p>
      )}

      {/* P3-166: say so when the 30s refresh stopped landing. */}
      {stale && providers.length > 0 && (
        <p
          className="mb-2 text-xs"
          data-testid="routing-health-stale"
          style={{ color: 'var(--c-security-consentAmber, var(--c-text-secondary))' }}
        >
          {t('routing.health.stale')}
        </p>
      )}

      <div className="space-y-2">
        {visibleProviders.map((entry) => {
          const name = entry.provider;
          const status = entry.status ?? 'unknown';
          const latency = entry.latency_ms;
          const errorMsg = entry.error;

          return (
            <div
              key={name}
              className="flex items-center justify-between rounded-md px-2 py-1.5"
            >
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-full ${STATUS_DOT_CLASSES[status] ?? ''}`}
                  style={STATUS_DOT_STYLES[status] ?? (!STATUS_DOT_CLASSES[status] ? { backgroundColor: 'var(--c-text-secondary)' } : undefined)}
                  title={STATUS_LABELS[status] ?? status}
                />
                <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                  {name}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {latency != null && latency > 0 && status !== 'not_configured' && status !== 'air_gapped' && (
                  <span className="text-xs tabular-nums" style={{ color: 'var(--c-text-secondary)' }}>
                    {entry.latency_estimated ? '~' : ''}{latency}ms{entry.latency_estimated ? ' (est.)' : ''}
                  </span>
                )}
                <span
                  className={`text-xs font-medium ${
                    status === 'healthy'
                      ? 'text-tier-local'
                      : status === 'degraded'
                        ? 'text-security-consentAmber'
                        : ''
                  }`}
                  // P3-132: only a tripped circuit is danger red. "Unknown" is
                  // the absence of a measurement, not a failure, and colouring
                  // it as one is the panel asserting what the server declined
                  // to.
                  style={
                    status === 'down'
                      ? { color: 'var(--c-danger)' }
                      : status === 'unknown' || status === 'not_configured' || status === 'air_gapped'
                        ? { color: 'var(--c-text-secondary)' }
                        : undefined
                  }
                >
                  {STATUS_LABELS[status] ?? 'Unknown'}
                </span>
              </div>
              {errorMsg && (
                <p className="mt-0.5 w-full text-xs" style={{ color: 'var(--c-danger)' }}>
                  {errorMsg}
                </p>
              )}
            </div>
          );
        })}
        {hasUnconfiguredCloud && (
          <p className="px-2 py-1.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('routing.health.cloudNotSetUp')}
          </p>
        )}
      </div>
    </div>
  );
});

const ParanoidCard = React.memo(function ParanoidCard({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div
      className={`rounded-lg border p-4 shadow-sm ${
        enabled
          ? 'border-security-consentAmber/40 bg-security-consentAmber/10'
          : ''
      }`}
      style={!enabled ? { borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' } : undefined}
    >
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            Air-gapped Mode
          </h2>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            Forces all traffic through local models only. No data leaves your
            machine.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Toggle Air-gapped Mode"
          onClick={() => onChange(!enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
            enabled ? 'bg-security-consentAmber' : ''
          }`}
          style={!enabled ? { backgroundColor: 'var(--c-toggle-track)' } : undefined}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full shadow transition-transform ${
              enabled ? 'translate-x-[22px]' : 'translate-x-[3px]'
            }`}
            style={{ backgroundColor: 'var(--c-bg-surface)' }}
          />
        </button>
      </div>
      {enabled && (
        <p className="mt-2 text-xs font-medium text-security-consentAmberDark">
          Active -- all cloud tiers are disabled. Only local inference is used.
        </p>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

export const RoutingSettings = React.memo(function RoutingSettings() {
  const { t } = useTranslation('settings');
  const { config, budgetStatus, health, healthStale, isLoading, loadError, saveError, isSaving, updateConfig } =
    useRoutingConfig();

  const handleSliderChange = useCallback(
    (v: number) => updateConfig({ slider_position: v }),
    [updateConfig],
  );

  const handleTiersChange = useCallback(
    (tiers: string[]) => updateConfig({ disabled_tiers: tiers }),
    [updateConfig],
  );

  const handleDailyBudgetChange = useCallback(
    (v: number) => updateConfig({ daily_budget_cents: v }),
    [updateConfig],
  );

  const handleSessionBudgetChange = useCallback(
    (v: number) => updateConfig({ session_budget_cents: v }),
    [updateConfig],
  );

  const handleParanoidChange = useCallback(
    (v: boolean) => updateConfig({ paranoid: v }),
    [updateConfig],
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <svg
          className="h-6 w-6 animate-spin"
          style={{ color: 'var(--c-text-secondary)' }}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
          />
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
          />
        </svg>
        <span className="ml-2 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          Loading routing config...
        </span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="rounded-md p-4 text-sm" style={{ backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)', color: 'var(--c-danger)' }}>
        Failed to load routing config: {loadError}
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          Routing Settings
        </h1>
        {isSaving && (
          <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>Saving...</span>
        )}
      </div>

      {/* P3-78: a refused save leaves the panel on screen, showing the state
          the server actually holds, and says which way it went. */}
      {saveError && (
        <div
          role="alert"
          className="rounded-md p-3 text-sm"
          style={{ backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)', color: 'var(--c-danger)' }}
        >
          {t('routing.saveReverted', { error: saveError })}
        </div>
      )}

      {/* Air-gapped Mode (top-level, prominent) */}
      <ParanoidCard
        enabled={config.paranoid}
        onChange={handleParanoidChange}
      />

      {/* Speed / Quality slider */}
      <SliderCard
        value={config.slider_position}
        onChange={handleSliderChange}
      />

      {/* Two-column grid: tiers + budget */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TierTogglesCard
          disabledTiers={config.disabled_tiers}
          onChange={handleTiersChange}
          paranoid={config.paranoid}
          preservedUnrendered={config.unrendered_tiers}
        />

        <BudgetCard
          dailyBudget={config.daily_budget_cents}
          sessionBudget={config.session_budget_cents}
          status={budgetStatus}
          onDailyChange={handleDailyBudgetChange}
          onSessionChange={handleSessionBudgetChange}
        />
      </div>

      {/* Provider Health */}
      <HealthCard providers={health} stale={healthStale} />
    </div>
  );
});

export default RoutingSettings;
