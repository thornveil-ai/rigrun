// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { SystemStatusCard } from './system-status-card';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { registerStoreReset } from '@/lib/store-registry';
import {
  CAP_CODE_EXEC_KEY,
  CAP_MAX_TOKENS_KEY,
  CAPABILITY_PREF_EVENT,
  MAX_TOKENS_NO_LIMIT,
  MAX_TOKENS_STOPS,
  writeCapability,
} from '@/lib/capability-prefs';
import { useSkillsStore } from '@/stores/skillsStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useMemoryProfileStore } from '@/stores/memoryProfileStore';
import { MemoryFactsPanel } from '@/features/settings/memory-facts-panel';
import { VoiceSettings } from '@/features/settings/voice-settings';
import { ToolApprovalSettings } from '@/features/settings/tool-approval-settings';
import { useBackendStatus } from '@/hooks/use-backend-status';
import { useTranslation } from '@/lib/use-translation';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';
import {
  sandboxTone,
  sandboxIsPreparing,
  sandboxObservedAgeSeconds,
  sandboxReason,
} from '@/lib/sandbox-posture';

// ---------------------------------------------------------------------------
// SettingsCapabilitiesTab
//
// AI capability toggles and Skills management. Sections:
//   1. Artifacts (always-on + AI-powered toggle)
//   2. Code Execution (with network egress and domain allowlist)
//   3. Memory (search/reference + generate from history + profile card)
//   4. File Analysis
//   5. Web Search
//   6. Response Length
//   7. Skills (search, tabs, CRUD, toggles)
// ---------------------------------------------------------------------------

const STORAGE_KEY_MEMORY = 'rigrun:cap:memory';
const STORAGE_KEY_MEMORY_SEARCH = 'rigrun:cap:memorySearch';
const STORAGE_KEY_MEMORY_GENERATE = 'rigrun:cap:memoryGenerate';
const STORAGE_KEY_CODE_EXEC = 'rigrun:cap:codeExec';
const STORAGE_KEY_NETWORK_EGRESS = 'rigrun:cap:networkEgress';
const STORAGE_KEY_DOMAIN_ALLOWLIST = 'rigrun:cap:domainAllowlist';
const STORAGE_KEY_CUSTOM_DOMAINS = 'rigrun:cap:customDomains';
const STORAGE_KEY_FILE_ANALYSIS = 'rigrun:cap:fileAnalysis';
const STORAGE_KEY_WEB_SEARCH = 'rigrun:cap:webSearch';
// Imported, not redeclared: useStreamingChat reads this key on every send,
// and a second spelling of it here is how a writer and a reader drift apart.
const STORAGE_KEY_MAX_TOKENS = CAP_MAX_TOKENS_KEY;
const STORAGE_KEY_AI_ARTIFACTS = 'rigrun:cap:aiArtifacts';

const CAPABILITY_STORAGE_KEYS = [
  STORAGE_KEY_MEMORY,
  STORAGE_KEY_MEMORY_SEARCH,
  STORAGE_KEY_MEMORY_GENERATE,
  STORAGE_KEY_CODE_EXEC,
  STORAGE_KEY_NETWORK_EGRESS,
  STORAGE_KEY_DOMAIN_ALLOWLIST,
  STORAGE_KEY_CUSTOM_DOMAINS,
  STORAGE_KEY_FILE_ANALYSIS,
  STORAGE_KEY_WEB_SEARCH,
  STORAGE_KEY_MAX_TOKENS,
  STORAGE_KEY_AI_ARTIFACTS,
];

function readStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const val = localStorage.getItem(key);
    if (val === null) return fallback;
    return JSON.parse(val) as T;
  } catch {
    return fallback;
  }
}

function writeStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable -- silently degrade
  }
}

/**
 * FINISH.md P0-541 — where code submitted from this machine actually runs.
 *
 * The toggle beside this line is the moment a person decides to let a model
 * execute code, and until now that decision was taken with no statement about
 * isolation anywhere on the screen. On the default configuration of this
 * product — a machine with no Docker — execution falls to the host.
 *
 * THE UNKNOWN BRANCH IS FIRST AND IS NOT A FALLTHROUGH. `sandboxTone` is the
 * only thing that reads `isolated`, precisely so that the three-state answer
 * cannot be collapsed by a truthiness check written in a hurry.
 *
 * It states a posture, never an instruction. "Install Docker" would be
 * homework (P0-194), and a Docker-less machine is a legitimate degradation of
 * this product rather than a fault of the user's.
 */
interface WebSearchProviderAttempt {
  provider: string;
  status: 'ok' | 'error' | 'not_configured' | 'unavailable' | 'blocked';
  detail?: string;
  results_count?: number;
  latency_ms?: number;
}

interface WebSearchProbeResponse {
  ok: boolean;
  blocked: boolean;
  provider?: string;
  results_count: number;
  latency_ms: number;
  reason?: string;
  provider_order?: string[];
  attempts?: WebSearchProviderAttempt[];
}

/**
 * R1(d): live diagnostic check against RigRun's unified web search provider
 * chain so a user can test search directly from Settings and see which
 * provider answered or why each attempted provider failed.
 */
function WebSearchProviderCheck() {
  const { t } = useTranslation('sidebar');
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<WebSearchProbeResponse | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const handleTest = useCallback(async () => {
    setTesting(true);
    setRequestError(null);
    try {
      const raw = await apiFetch('/web-search/test', {
        method: 'POST',
      });
      const rec = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const res: WebSearchProbeResponse = {
        ok: Boolean(rec.ok),
        blocked: Boolean(rec.blocked),
        provider: typeof rec.provider === 'string' ? rec.provider : undefined,
        results_count: typeof rec.results_count === 'number' ? rec.results_count : 0,
        latency_ms: typeof rec.latency_ms === 'number' ? rec.latency_ms : 0,
        reason: typeof rec.reason === 'string' ? rec.reason : undefined,
        provider_order: Array.isArray(rec.provider_order)
          ? rec.provider_order.filter((v): v is string => typeof v === 'string')
          : undefined,
        attempts: Array.isArray(rec.attempts)
          ? (rec.attempts as WebSearchProviderAttempt[])
          : undefined,
      };
      setProbe(res);
    } catch (err) {
      setProbe(null);
      setRequestError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }, []);

  const visibleAttempts = (probe?.attempts ?? []).filter(
    (a) => a.status === 'ok' || a.status === 'error' || a.status === 'blocked',
  );

  return (
    <div
      className="flex flex-col gap-2 px-4 py-3"
      style={{ borderTop: '1px solid var(--c-border)' }}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('capabilities.webSearch.checkLabel')}
          </span>
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('capabilities.webSearch.checkDescription')}
          </span>
        </div>
        <button
          type="button"
          disabled={testing}
          onClick={handleTest}
          data-testid="web-search-test-button"
          className="shrink-0 cursor-pointer rounded px-3 py-1.5 text-[11px] font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          style={{
            backgroundColor: 'var(--c-bg-hover)',
            color: 'var(--c-text-primary)',
            border: '1px solid var(--c-border)',
          }}
        >
          {testing ? t('capabilities.webSearch.testing') : t('capabilities.webSearch.testButton')}
        </button>
      </div>

      {(probe !== null || requestError !== null) && (
        <div
          role="status"
          aria-live="polite"
          data-testid="web-search-test-result"
          className="rounded-md px-3 py-2 text-[11px] leading-relaxed"
          style={{
            backgroundColor:
              probe?.ok
                ? 'color-mix(in srgb, var(--c-success) 12%, transparent)'
                : 'color-mix(in srgb, var(--c-warning, #f59e0b) 12%, transparent)',
            border:
              probe?.ok
                ? '1px solid color-mix(in srgb, var(--c-success) 35%, transparent)'
                : '1px solid color-mix(in srgb, var(--c-warning, #f59e0b) 35%, transparent)',
            color: 'var(--c-text-primary)',
          }}
        >
          {requestError !== null ? (
            <span>{t('capabilities.webSearch.requestFailed', { error: requestError })}</span>
          ) : probe?.ok ? (
            <span className="font-medium">
              {t('capabilities.webSearch.resultOk', {
                provider: probe.provider || 'Web Search',
                count: probe.results_count,
                ms: probe.latency_ms,
              })}
            </span>
          ) : probe?.blocked ? (
            <span>
              {probe.reason === 'air_gapped'
                ? t('capabilities.webSearch.airGappedBlocked')
                : t('capabilities.webSearch.resultBlocked', {
                    reason: probe.reason || '',
                  })}
            </span>
          ) : (
            <span>
              {t('capabilities.webSearch.resultFailed', {
                reason: probe?.reason || '',
              })}
            </span>
          )}

          {visibleAttempts.length > 0 && (
            <ul className="mt-1.5 flex flex-col gap-0.5 font-mono text-[10px] opacity-80">
              {visibleAttempts.map((a, idx) => (
                <li key={`${a.provider}-${idx}`}>
                  {a.provider}:{' '}
                  {a.status === 'ok'
                    ? t('capabilities.webSearch.attemptOk', {
                        count: a.results_count ?? 0,
                        ms: a.latency_ms ?? 0,
                      })
                    : a.detail === 'air_gapped'
                      ? t('capabilities.webSearch.airGappedBlocked')
                      : a.detail || a.status}
                </li>
              ))}
            </ul>
          )}

          {probe?.provider_order && probe.provider_order.length > 0 && (
            <div className="mt-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('capabilities.webSearch.orderLabel', {
                order: probe.provider_order.join(' -> '),
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SandboxPostureLine() {
  const { t } = useTranslation('sidebar');
  const { sandbox, loading } = useBackendStatus();
  const tone = sandboxTone(sandbox);

  // Nothing has been measured yet this session. Saying "not known" while the
  // first poll is still in flight would be true but would flicker into a
  // different answer a second later, so the line says it is still asking.
  // FINISH.md P0-1641. The 'isolated' branch is now reachable only when the
  // server has OBSERVED a container run code (see sandboxTone), and the age it
  // quotes is the age of that observation rather than of a `docker version`
  // probe. This line used to read "[check] Isolated in a container (checked 17s
  // ago)" on a box where the same run's log said `docker run failed ... pull
  // access denied for rigrun-sandbox`.
  const observedAge = sandboxObservedAgeSeconds(sandbox);
  const text = loading
    ? t('capabilities.sandbox.checking')
    : tone === 'isolated'
      ? observedAge === undefined
        ? t('capabilities.sandbox.isolated')
        : t('capabilities.sandbox.isolatedAge', { seconds: observedAge })
      : tone === 'host'
        ? t('capabilities.sandbox.host')
        : sandboxIsPreparing(sandbox)
          ? t('capabilities.sandbox.preparing')
          : t('capabilities.sandbox.unknown');

  return (
    <div
      className="px-4 py-2"
      data-testid="capabilities-sandbox-posture"
      data-sandbox-tone={loading ? 'checking' : tone}
      style={{ borderTop: '1px solid var(--c-border)' }}
    >
      <p className="ml-4 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
        {text}
      </p>
      {/*
        The server's own reason, verbatim, when it sent one. It is written to
        state a fact and to name no terminal and no website, so quoting it is
        safe and paraphrasing it would put this component in the business of
        re-deciding something the server decided.
      */}
      {!loading && tone !== 'isolated' && sandboxReason(sandbox) && (
        <p className="ml-4 mt-0.5 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {sandboxReason(sandbox)}
        </p>
      )}
    </div>
  );
}

export const SettingsCapabilitiesTab = React.memo(function SettingsCapabilitiesTab() {
  const { t } = useTranslation('sidebar');
  const [showExperimental, setShowExperimental] = useShowExperimentalFeatures();
  /*
    P0-1045 -- a switch the product admits is inert must not ship saying "on".

    Both of the toggles changed here sit directly under a PreviewNote reading
    "Saved as a preference, but not yet wired to the runtime — it does not
    change behavior in this build." That banner is the most honest thing in
    the repository and it stays exactly as it is. The defect is underneath it:
    "AI-powered artifacts" and "Allow file content analysis" both rendered
    TEAL AND ON. A toggle in the on position states a fact about the product,
    the banner 25 px above states the opposite, and the on-position one is the
    one a person reads first.

    `false` is also the only truthful default: it is what the runtime actually
    does. `webSearch` five lines below is already written this way, for the
    same reason (P3-64 / P3-134) -- a tab must not show a state nothing acts
    on. The hydrate below matches, so an existing user's saved choice is
    untouched; only the never-chosen default moves.
  */
  // Code Execution
  const [codeExec, setCodeExec] = useState(false);
  // FINISH.md P3-64 / P3-134: off unless asked for. This has to match
  // lib/capability-prefs readCapability(CAP_WEB_SEARCH_KEY, false) in the
  // composer, or the tab shows a state nothing acts on.
  const [webSearch, setWebSearch] = useState(false);
  // PARITY 8.10. The default is NO LIMIT because that is what the product did
  // for as long as this slider was a preference nothing read. Now that it
  // reaches the model, defaulting to a number would turn fixing the control
  // into a silent ceiling on every answer.
  const [maxTokens, setMaxTokens] = useState<number>(MAX_TOKENS_NO_LIMIT);

  // Hydrate from localStorage
  useEffect(() => {
    setCodeExec(readStorage(STORAGE_KEY_CODE_EXEC, false));
    setWebSearch(readStorage(STORAGE_KEY_WEB_SEARCH, false));
    {
      // A value off the stops was stored by the old free-range slider during
      // the period when nothing honoured it. It is a number the product never
      // acted on, so it is read as no choice rather than snapped to a stop.
      const stored = readStorage<number>(STORAGE_KEY_MAX_TOKENS, MAX_TOKENS_NO_LIMIT);
      setMaxTokens(MAX_TOKENS_STOPS.includes(stored) ? stored : MAX_TOKENS_NO_LIMIT);
    }
  }, []);

  useEffect(() => {
    const onPrefChange = (e: Event) => {
      const detail = (e as CustomEvent<{ key?: string; value?: boolean }>).detail;
      if (detail?.key === CAP_CODE_EXEC_KEY && typeof detail.value === 'boolean') {
        setCodeExec(detail.value);
      }
    };
    window.addEventListener(CAPABILITY_PREF_EVENT, onPrefChange);
    return () => window.removeEventListener(CAPABILITY_PREF_EVENT, onPrefChange);
  }, []);

  // Toggles
  const toggleCodeExec = useCallback(() => {
    setCodeExec((prev) => {
      const next = !prev;
      writeCapability(CAP_CODE_EXEC_KEY, next);
      return next;
    });
  }, []);









  const toggleWebSearch = useCallback(() => {
    setWebSearch((prev) => { const next = !prev; writeStorage(STORAGE_KEY_WEB_SEARCH, next); return next; });
  }, []);

  // The slider runs over the INDEX of a stop, not over a token count: the
  // useful values are far apart and the ones in between are not intentions
  // anyone has. Keyboard and screen-reader users get the same discrete list a
  // menu would give, which a 256-step range over 16k could not offer.
  const maxTokensIndex = Math.max(0, MAX_TOKENS_STOPS.indexOf(maxTokens));
  const maxTokensLabel =
    maxTokens === MAX_TOKENS_NO_LIMIT
      ? t('capabilities.maxLength.noLimit')
      : t('capabilities.maxLength.tokens', { count: maxTokens });

  const handleMaxTokensChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const idx = Number(e.target.value);
    const val = MAX_TOKENS_STOPS[idx] ?? MAX_TOKENS_NO_LIMIT;
    setMaxTokens(val);
    writeStorage(STORAGE_KEY_MAX_TOKENS, val);
  }, []);

  const [memoryCleared, setMemoryCleared] = useState(false);
  const memoryClearedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clean up memory-cleared feedback timer on unmount
  useEffect(() => {
    return () => {
      if (memoryClearedTimerRef.current) clearTimeout(memoryClearedTimerRef.current);
    };
  }, []);

  const resetProfile = useMemoryProfileStore((s) => s.resetProfile);

  const handleClearMemory = useCallback(() => {
    if (typeof window === 'undefined') return;
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && (key.startsWith('rigrun:memory:') || key.startsWith('rigrun:context:'))) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
    // Also reset the memory profile via API
    resetProfile();
    setMemoryCleared(true);
    if (memoryClearedTimerRef.current) clearTimeout(memoryClearedTimerRef.current);
    memoryClearedTimerRef.current = setTimeout(() => {
      memoryClearedTimerRef.current = null;
      setMemoryCleared(false);
    }, 2000);
  }, [resetProfile]);

  return (
    <div className="flex flex-col gap-6">
      {/* Live "what actually works" status, above the capability toggles. */}
      <SystemStatusCard />

      {/* ── Artifacts ── */}
      <CapSection title="Artifacts">
        <CapRow
          label="Artifacts"
          description="Generate content like code snippets, text documents, or website designs in a dedicated panel"
        >
          {/* DUMB-USER D9: Was a disabled ToggleSwitch — looked like the user
              could flip it. Replaced with a clearer static "Always on" pill. */}
          <span
            className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-success) 15%, transparent)',
              color: 'var(--c-success)',
            }}
          >
            Always on
          </span>
        </CapRow>
        {/* "AI-powered artifacts" -- an inert switch offering "apps, prototypes,
            and interactive documents that use AI inside the artifact". RigRun
            has no such feature to enable, so the switch was not unwired pending
            work; it described a product that does not exist. Removed. */}
      </CapSection>

      {/* ── Code Execution ── */}
      <CapSection title="Code Execution">
        <CapRow
          label="Code execution and file creation"
          description="Default for new conversations — the composer's Tools toggle overrides per message"
        >
          <ToggleSwitch checked={codeExec} onChange={toggleCodeExec} ariaLabel="Toggle code execution" />
        </CapRow>
        {/* P0-541. Shown whether or not the toggle is on: the posture is a fact
            about this machine, and a person deciding whether to switch code
            execution ON is exactly who needs it. */}
        <SandboxPostureLine />
        {/* An "Allow network egress" switch and a domain allowlist editor used
            to appear here when code execution was on, under a banner saying
            neither was wired. Of the seven inert controls in this tab these two
            were the ones worth being uneasy about: a switch labelled network
            egress, and a list of domains, describe a security boundary. Reading
            them as enforcement -- which is the only reason to read them -- got
            the boundary wrong.

            The Go sandbox derives network policy from CLASSIFICATION (bridge for
            UNCLASS, none for CUI), and SandboxPostureLine above states what this
            machine actually does. That line is the whole truth available here,
            so it is now the only thing claimed. */}
      </CapSection>

      {/* ── Tool approvals (W6) ── */}
      <ToolApprovalSettings />

      {/* ── Memory ── */}
      <CapSection title="Memory">
        {/* Three switches used to sit here -- "Search and reference chats",
            "Generate memory from chat history", "Remember conversation context"
            -- under a banner admitting none of them were wired. They are gone
            rather than wired, for two reasons.

            Memory is SERVER state. Whether it works is decided by whether an
            embedding service and a vector store are both present, which is why
            /health reports memory_status with three values (ok, unavailable,
            not_configured) and why P3-22 moved that judgement out of the client
            in the first place. A local switch cannot make it true.

            And the truth is already on this screen: SystemStatusCard, rendered
            at the top of this tab, reports memory_status. The switches were not
            just inert, they were inert next to a working indicator. */}

        {/* Memory Profile Card */}
        <MemoryProfileCard />

        {/*
          What the assistant has actually remembered, one fact at a time.

          The profile card above is the context a user WRITES. This is the set
          the app EXTRACTED on its own, and until now the only thing a person
          could do about a wrong or private one was "Reset" below, which throws
          away all of them. GET /v1/memory and DELETE /v1/memory/{id} were
          already served and already had a panel; nothing rendered it.
        */}
        <div className="px-4 pb-3">
          <MemoryFactsPanel />
        </div>

        <div
          className="flex items-center justify-between px-4 py-3"
          style={{ borderTop: '1px solid var(--c-border)' }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              Reset memory
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              Remove all stored conversation context and memory
            </span>
          </div>
          <button
            type="button"
            className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
            style={{ backgroundColor: 'color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))', color: 'var(--c-danger)' }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--c-danger)';
              e.currentTarget.style.color = 'var(--c-text-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 20%, var(--c-bg-primary))';
              e.currentTarget.style.color = 'var(--c-danger)';
            }}
            onClick={handleClearMemory}
            aria-label="Reset all memory"
          >
            {memoryCleared ? 'Cleared' : 'Reset'}
          </button>
        </div>
      </CapSection>

      {/* File Analysis was one inert switch, "Allow file content analysis",
          under a Preview banner. Removed rather than wired: with it off the
          honest behaviour is not to send an attachment's contents, which is
          what not attaching the file already does. A second way to express
          the same intention is not a capability. */}

      {/* ── Voice input ──
          FINISH.md P3-73. It lives here, among the capability toggles, because
          that is what it is -- and NOT as a fourteenth top-level tab, which
          would be a bigger claim on the settings surface than a dictation
          switch earns. Its own component, fully translated, so the section
          does not add English to a file that is still carrying a hardcoded
          -string budget. */}
      {showExperimental && <VoiceSettings />}

      {/* ── Experimental features (L7) ── */}
      <CapSection title={t('capabilities.experimental.sectionTitle')}>
        <p
          className="px-4 pt-3 text-[11px] leading-relaxed"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {t('capabilities.experimental.explanation')}
        </p>
        <CapRow
          label={t('capabilities.experimental.toggleLabel')}
          description={t('capabilities.experimental.toggleDescription')}
        >
          <ToggleSwitch
            checked={showExperimental}
            onChange={() => setShowExperimental(!showExperimental)}
            ariaLabel={t('capabilities.experimental.toggleLabel')}
          />
        </CapRow>
      </CapSection>

      {/* ── Web Search ── */}
      <CapSection title="Web Search">
        <CapRow
          label="Enable web search by default"
          description="Default for new conversations — the composer's Web Search toggle overrides per message"
        >
          <ToggleSwitch checked={webSearch} onChange={toggleWebSearch} ariaLabel="Toggle web search" />
        </CapRow>
        <WebSearchProviderCheck />
      </CapSection>

      {/* ── Response Length ──
          PARITY 8.10. The Preview banner is gone because the control works:
          the value reaches the model as `max_tokens`, which the server has
          always accepted, range-checked and applied to NumPredict. */}
      <CapSection title="Response Length">
        <div className="flex flex-col gap-3 px-4 py-3">
          <div className="flex items-center justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {t('capabilities.maxLength.label')}
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                {t('capabilities.maxLength.description')}
              </span>
            </div>
            <span
              className="rounded px-2 py-0.5 text-[10px] font-medium tabular-nums"
              style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
              data-testid="max-tokens-value"
            >
              {maxTokensLabel}
            </span>
          </div>
          {/* The range runs over the stop INDEX. aria-valuetext is what makes
              that legible: without it a screen reader announces "3 of 5", a
              number that appears nowhere on screen and means nothing. */}
          <input
            type="range"
            min={0}
            max={MAX_TOKENS_STOPS.length - 1}
            step={1}
            value={maxTokensIndex}
            onChange={handleMaxTokensChange}
            className="w-full cursor-pointer"
            aria-label={t('capabilities.maxLength.label')}
            aria-valuemin={0}
            aria-valuemax={MAX_TOKENS_STOPS.length - 1}
            aria-valuenow={maxTokensIndex}
            aria-valuetext={maxTokensLabel}
            style={{ accentColor: 'var(--c-accent)' }}
          />
          <div className="flex items-center justify-between">
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('capabilities.maxLength.noLimit')}
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {MAX_TOKENS_STOPS[MAX_TOKENS_STOPS.length - 1].toLocaleString()}
            </span>
          </div>
        </div>
      </CapSection>

      {/* ── Skills ── */}
      <SkillsSection />
    </div>
  );
});

// ---------------------------------------------------------------------------
// Memory Profile Card
// ---------------------------------------------------------------------------

const MemoryProfileCard = React.memo(function MemoryProfileCard() {
  const sections = useMemoryProfileStore((s) => s.sections);
  const isEditing = useMemoryProfileStore((s) => s.isEditing);
  const fetchProfile = useMemoryProfileStore((s) => s.fetchProfile);
  const updateSection = useMemoryProfileStore((s) => s.updateSection);
  const setEditing = useMemoryProfileStore((s) => s.setEditing);

  // Fetch profile from API on mount
  useEffect(() => { fetchProfile(); }, [fetchProfile]);

  const filledSections = sections.filter((s) => s.content.trim().length > 0);
  const hasContent = filledSections.length > 0;

  return (
    <div
      className="flex flex-col gap-3 px-4 py-3"
      style={{ borderTop: '1px solid var(--c-border)' }}
    >
      {/* Header with edit link */}
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          Memory profile
        </span>
        <button
          type="button"
          className="text-[10px] font-medium transition-colors hover:underline"
          style={{ color: 'var(--c-accent)' }}
          onClick={() => setEditing(!isEditing)}
        >
          {isEditing ? 'Done' : 'View and edit'}
        </button>
      </div>

      {/* Read-only summary */}
      {!isEditing && (
        <div
          className="flex flex-col gap-2 rounded-md px-3 py-2.5"
          style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
        >
          {hasContent ? (
            filledSections.map((section) => (
              <div key={section.key} className="flex flex-col gap-0.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                  {section.label}
                </span>
                <span className="line-clamp-2 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                  {section.content}
                </span>
              </div>
            ))
          ) : (
            /*
              FINISH.md P0-805 -- THE SAME PAGE SAID IT HAD NO MEMORY AND
              LISTED THREE MEMORIES.

              This sentence read "No memory saved yet", an unqualified claim
              about MEMORY, and it is rendered six lines above
              `MemoryFactsPanel`, whose header says "Extracted Facts -- N facts
              extracted from your conversations." On the 2026-09-15 packaged
              build N was 3, so one card in one scroll position asserted both.

              The two are genuinely different things and the fix is to say
              which one is empty, not to hide either: this card is the profile
              a person WRITES (its own header two rows up says "Memory
              profile"), and the panel below is what the app EXTRACTED. Only
              the noun changes -- the emptiness was never wrong, the scope was.
            */
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              No profile saved yet. Click &ldquo;View and edit&rdquo; to add context about yourself.
            </span>
          )}
        </div>
      )}

      {/* Editable sections */}
      {isEditing && (
        <div className="flex flex-col gap-3">
          {sections.map((section) => (
            <MemoryProfileField
              key={section.key}
              section={section}
              onUpdate={updateSection}
            />
          ))}
        </div>
      )}
    </div>
  );
});

/** Editable field for a single memory profile section. */
function MemoryProfileField({
  section,
  onUpdate,
}: {
  section: { key: string; label: string; placeholder: string; content: string };
  onUpdate: (key: string, content: string) => void;
}) {
  const [value, setValue] = useState(section.content);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Sync from store on content change
  useEffect(() => { setValue(section.content); }, [section.content]);

  // Cleanup debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const newVal = e.target.value;
      setValue(newVal);
      // Debounce API call
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        onUpdate(section.key, newVal);
      }, 600);
    },
    [section.key, onUpdate],
  );

  return (
    <div className="flex flex-col gap-1">
      <label className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
        {section.label}
      </label>
      <textarea
        value={value}
        onChange={handleChange}
        placeholder={section.placeholder}
        className="w-full resize-none rounded-md px-3 py-2 text-[10px] leading-relaxed outline-none"
        style={{
          backgroundColor: 'var(--c-bg-primary)',
          color: 'var(--c-text-primary)',
          border: '1px solid var(--c-border)',
          minHeight: 60,
        }}
        rows={3}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skills Section
// ---------------------------------------------------------------------------

const SkillsSection = React.memo(function SkillsSection() {
  const skills = useSkillsStore((s) => s.skills);
  const enabledCount = skills.filter((s) => s.enabled).length;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          Skills
        </h3>
        <FeatureTierTag featureId="skills" />
      </div>
      <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
        Repeatable, customizable instructions that the AI can follow in any chat.
      </p>

      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        <button
          type="button"
          aria-label={`Manage skills, ${enabledCount} active`}
          className="flex items-center justify-between px-4 py-3 text-left transition-colors rr-hover-bg"
          style={{ color: 'var(--c-text-primary)' }}
          onClick={() => {
            useSidebarStore.getState().closeSettings();
            // PARITY 7.5 / 7.6: Skills is a tab in this same dialog now, so
            // this changes tab instead of raising a second full-screen surface
            // on top of the one the user is already in.
            useSidebarStore.getState().openSettings('skills');
          }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium">Manage skills</span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {enabledCount} skill{enabledCount !== 1 ? 's' : ''} active
            </span>
          </div>
          <svg className="h-4 w-4" fill="none" stroke="var(--c-text-tertiary)" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Shared sub-components
// ---------------------------------------------------------------------------

function CapSection({ title, children }: { title: string; children: React.ReactNode }) {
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

function CapRow({
  label,
  description,
  children,
}: {
  label: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className="flex items-center justify-between px-4 py-3"
      style={{ borderColor: 'var(--c-border)' }}
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {label}
        </span>
        <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {description}
        </span>
      </div>
      {children}
    </div>
  );
}

function ToggleSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled,
}: {
  checked: boolean;
  onChange?: () => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={onChange}
      disabled={disabled}
      className="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors"
      style={{
        backgroundColor: checked ? 'var(--c-accent)' : 'var(--c-toggle-track)',
        opacity: disabled ? 0.6 : 1,
        cursor: disabled ? 'not-allowed' : 'pointer',
      }}
    >
      <span
        className="pointer-events-none inline-block h-4 w-4 rounded-full shadow-sm transition-transform"
        style={{
          // FINISH.md P3-3221, the same defect P3-120 measured on the settings
          // toggle. `--c-text-primary` in BOTH states puts a dark knob on the
          // accent fill when the switch is ON: 2.51:1 light, 2.21:1 dark,
          // under WCAG 1.4.11's 3:1 and FAINTER than the same knob in the OFF
          // state, so an engaged switch scans as disengaged.
          // `--c-accent-foreground` is the token for whatever sits on an
          // accent fill: 5.92:1 and 6.56:1.
          backgroundColor: checked ? 'var(--c-accent-foreground)' : 'var(--c-text-primary)',
          // FINISH.md P3-117. A PHYSICAL anchor, deliberately, and it is the
          // whole fix for the RTL half of that row. The knob is `absolute`
          // with no inset, so its static position is the CONTENT START -- the
          // track's RIGHT edge under dir="rtl" -- and `translateX(+22px)` then
          // pushes it clear of the pill. Every switch in Settings rendered its
          // knob outside its track in Arabic.
          //
          // `insetInlineStart` would reproduce the bug exactly: it IS the
          // content start. `left: 0` pins both directions to the same origin,
          // which the positive transform is written against.
          //
          // WHAT THIS DOES NOT DO: make the ON position idiomatic for RTL. The
          // knob travels left-to-right in both directions, i.e. it is inside
          // the track and readable but still moves the LTR way. Flipping the
          // travel needs a direction-aware transform, and the transform string
          // is the marker p3-3221-*.test.tsx enumerates knobs by, so that is a
          // change for whoever owns both rows at once.
          left: 0,
          transform: checked ? 'translateX(22px)' : 'translateX(3px)',
        }}
      />
    </button>
  );
}

// ---------------------------------------------------------------------------
// FIX(T-40): Register capability localStorage keys for cleanup on logout.
// ---------------------------------------------------------------------------
registerStoreReset('settingsCapabilities', () => {
  if (typeof window === 'undefined') return;
  CAPABILITY_STORAGE_KEYS.forEach((key) => {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  });
});
