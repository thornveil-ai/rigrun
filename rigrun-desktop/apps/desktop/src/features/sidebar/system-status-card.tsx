// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useModelStore } from '@/stores/modelStore';
import { useTranslation } from '@/lib/use-translation';
import { getBackendUrl } from '@/lib/api';
import { getFeatureForSurface, useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';
// P0-1644. One implementation of install / start / connect, shared with the
// chat failure surface and the models tab.
import { ChatErrorOffers } from '@/features/chat/components/chat-error-offers';
import {
  parseSandboxHealth,
  sandboxTone,
  sandboxIsPreparing,
  sandboxObservedAgeSeconds,
  sandboxReason,
  type SandboxHealth,
} from '@/lib/sandbox-posture';

// ---------------------------------------------------------------------------
// SystemStatusCard
//
// A consolidated, live "what actually works right now" surface: backend health,
// the local model engine (Ollama), installed models, the memory/embedding
// model, and cloud configuration. Gives a colleague a single place to see what
// the install can and can't do — complementing the first-run readiness gate.
// ---------------------------------------------------------------------------

// FINISH.md P3-307. Four of the eight IPC fields wiring-gate.mjs RULE 8 found
// with zero renderer readers are here, and this card is where they belong: it
// is the "what actually works right now" surface, it already calls
// backend.getHealth(), and it already threw these away on arrival. That is the
// P3-285 shape exactly — a projection that names fields by hand, where the
// field nobody thought to name is the one a user would have read.
//
// They could not simply be DELETED from the bridge instead. P3-77's fix was to
// stop electron/main/ipc/backend.ts's allow-list silently truncating /health,
// and backend-health-sanitiser.test.ts now derives its key list from
// openapi.yaml, which TestHealthSchemaMatchesTheHandler pins to the Go struct
// by reflection. The preload declaration is typed from that same list by hand.
// Removing a field from the bridge would put the truncation back with a
// different number on it.
//
// EVERY ONE OF THESE IS OPTIONAL AND NONE IS DEFAULTED. `undefined` means the
// backend did not report it — an older build, or a subsystem it does not
// measure. Rendering an unmeasured value as 0 entries, a 0% hit rate or "not
// FIPS" is the P3-22 defect, and the preload declaration says so in as many
// words: "Do NOT default these at the reading site".
interface HealthLite {
  status: string;
  ollamaStatus: string;
  cloudStatus: string;
  version?: string;
  /** SC-13. Whether the backend PROCESS runs in FIPS mode. */
  fipsMode?: boolean;
  /** Whether a FIPS-capable crypto module exists on this platform at all. */
  fipsAvailable?: boolean;
  cacheEntries?: number;
  cacheHitRate?: number;
  /**
   * FINISH.md P0-541. Whether code execution would be contained.
   *
   * `null` is the state this row exists for as much as the other two: it means
   * this backend said nothing this build recognises, and it renders as not
   * known. It is never coerced to "not isolated" — that would be a claim about
   * a machine nothing measured, in the one row where being wrong in the
   * reassuring direction has a security consequence.
   */
  sandbox: SandboxHealth | null;
  /**
   * FINISH.md P3-79 — whether memory processing is available, as reported by
   * the subsystem rather than guessed from a model NAME.
   *
   * This card used to answer the question with
   * `models.some(m => /embed/i.test(m))` over the Ollama model list, which made
   * it the THIRD independent answer in the product to "is memory working",
   * disagreeing with `memory_status` and with the :8096 probe. The other two
   * were reconciled by P3-22/P3-47 (the field survives the IPC sanitiser and is
   * read by use-backend-status) and P0-558 (the chat banner stopped calling the
   * alias a memory indicator). This was the one left.
   *
   * The states are the server's own, from `GET /health`. `null` means a
   * backend that did not report the field — older than P3-22 — and renders as
   * "Not reported", NOT as "Not installed": a claim about a subsystem nobody
   * asked is exactly the shape the sandbox field above refuses for the same
   * reason.
   */
  memoryStatus: 'ok' | 'unavailable' | 'not_configured' | null;
}

/**
 * Narrow `memory_status` to the states the server documents.
 *
 * Anything else — including the literal 'unknown' the IPC sanitiser emits when
 * the backend is unreachable — becomes `null`, which is the same answer as
 * absence and is rendered as such.
 */
function parseMemoryStatus(v: unknown): HealthLite['memoryStatus'] {
  return v === 'ok' || v === 'unavailable' || v === 'not_configured' ? v : null;
}

/** `undefined` unless the value really is a boolean — never coerced. */
const asBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
/** `undefined` unless the value really is a finite number — never coerced. */
const asNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function isElectron(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as { rigrun?: unknown }).rigrun;
}

interface StatusRow {
  label: string;
  ok: boolean;
  text: string;
  hint?: string;
  /**
   * FINISH.md P0-1644. Offer tokens for `ChatErrorOffers` — the buttons that
   * REPAIR this row, rather than a sentence telling the reader to go and do it.
   *
   * `hint` was the only affordance this card had, and every hint on it is an
   * instruction: "Install/start Ollama in Backend settings", "Pull a model
   * from the Models tab", "Add an API key in Routing settings". Only the first
   * names a ledger dependency, so only the first is visible to
   * `homework-gate`; the other three are the same defect wearing a word the
   * gate has no vocabulary for. See the report for the follow-on row.
   */
  offers?: string[];
  /** Optional feature-registry id when the status row belongs to a non-Core tier (M9). */
  featureId?: string;
}

export const SystemStatusCard = React.memo(function SystemStatusCard() {
  const { t } = useTranslation('sidebar');
  const [showExperimental] = useShowExperimentalFeatures();
  const fipsFeature = getFeatureForSurface('settings:capabilities:fips-status');
  const showFipsRow = !fipsFeature || showExperimental || fipsFeature.tier !== 'experimental';
  const [health, setHealth] = useState<HealthLite | null>(null);
  const [chatModelCount, setChatModelCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const cloudConfigured = useModelStore((s) => s.cloudConfigured);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // Backend health
      let h: HealthLite | null = null;
      const w = window as unknown as {
        rigrun?: {
          backend?: { getHealth?: () => Promise<Record<string, unknown>> };
          setup?: { listModels?: () => Promise<{ models?: Array<string | { name?: string }> }> };
        };
      };
      if (isElectron() && typeof w.rigrun?.backend?.getHealth === 'function') {
        const r = await w.rigrun.backend.getHealth();
        h = {
          status: String(r.status ?? ''),
          ollamaStatus: String(r.ollamaStatus ?? r.ollama_status ?? 'unknown'),
          cloudStatus: String(r.cloudStatus ?? r.cloud_status ?? 'unknown'),
          version: r.version ? String(r.version) : undefined,
          // The IPC branch receives the main-process sanitiser's camelCase
          // projection; the browser branch below receives the server's raw
          // snake_case. Both are read, because both genuinely arrive — and a
          // field that crossed one transport and not the other is the whole of
          // P3-285.
          fipsMode: asBool(r.fipsMode),
          fipsAvailable: asBool(r.fipsAvailable),
          cacheEntries: asNum(r.cacheEntries),
          cacheHitRate: asNum(r.cacheHitRate),
          // P0-541. The main-process sanitiser already narrows this block
          // (electron/main/ipc/backend.ts parseSandbox) and this card threw it
          // away on arrival — the same P3-285 shape as the four fields above.
          sandbox: parseSandboxHealth(r.sandbox),
          // P3-79. The main-process sanitiser projects this as camelCase;
          // electron/main/ipc/backend.ts carries it deliberately (P3-47).
          memoryStatus: parseMemoryStatus(r.memoryStatus ?? r.memory_status),
        };
      } else {
        // FINISH.md P0-205. This line read `http://localhost:8787/health`.
        //
        // It is the same class as P3-307's rolling alias, one level up: an
        // address COMPUTED by the client that the server also REPORTS, where a
        // successful probe is the failure mode. The port is not fixed --
        // electron/main/backend-port.ts moves the backend to 8800-8809 when
        // 8787 is taken, and index.ts rewrites the `backend_url` preference to
        // match -- so on exactly the machine that had to move, this card probed
        // 8787, and if anything at all answered there it rendered that
        // stranger's status, version and FIPS mode as this install's. Green
        // badge, wrong process. next.config.mjs states the rule for this whole
        // tree at its rewrites: "Silently reaching the default backend is the
        // behaviour that has to stay impossible."
        //
        // `getBackendUrl()` is the one derivation: the stored preference when
        // there is one, and SAME_ORIGIN ('') in the browser, which makes this
        // `/health` -- a relative path the dev server's `/health` rewrite
        // routes to whichever backend that server was pointed at. Every other
        // call in this file already goes through IPC or apiFetch; this was the
        // one that did not.
        const resp = await fetch(`${getBackendUrl()}/health`, { signal: AbortSignal.timeout(5000) });
        const d = (await resp.json()) as Record<string, unknown>;
        h = {
          status: String(d.status ?? ''),
          ollamaStatus: String(d.ollama_status ?? 'unknown'),
          cloudStatus: String(d.cloud_status ?? 'unknown'),
          version: d.version ? String(d.version) : undefined,
          fipsMode: asBool(d.fips_mode),
          fipsAvailable: asBool(d.fips_available),
          cacheEntries: asNum(d.cache_entries),
          cacheHitRate: asNum(d.cache_hit_rate),
          // The browser branch sees the server's raw snake_case; parseSandboxHealth
          // reads both spellings for exactly this reason.
          sandbox: parseSandboxHealth(d.sandbox),
          // P3-79. Raw snake_case here, straight off the wire.
          memoryStatus: parseMemoryStatus(d.memory_status),
        };
      }
      setHealth(h);

      // Installed models
      if (isElectron() && typeof w.rigrun?.setup?.listModels === 'function') {
        const res = await w.rigrun.setup.listModels();
        const models = (res?.models ?? [])
          .map((m) => (typeof m === 'string' ? m : m?.name ?? ''))
          .filter(Boolean);
        // P3-79: the embedding half of this line is gone. `models.some(m =>
        // /embed/i.test(m))` answered "is memory working" from a NAME, in a
        // branch that only runs under Electron — so in browser mode it stayed
        // at its initial `false` and the row claimed "Not installed" about a
        // question nobody had put. The server reports the real answer in the
        // same /health response this card already holds.
        setChatModelCount(models.filter((m) => !/embed/i.test(m)).length);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Status check failed');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const backendOk = health?.status === 'ok';
  const engineOk = !!health && /connect|ok|ready|running/i.test(health.ollamaStatus);
  const rows: StatusRow[] = [
    {
      label: t('systemStatus.backend'),
      ok: backendOk,
      text: backendOk
        ? health?.version
          ? t('systemStatus.runningVersion', { version: health.version })
          : t('systemStatus.running')
        : t('systemStatus.notReachable'),
    },
    {
      label: t('systemStatus.modelEngine'),
      ok: engineOk,
      text: health?.ollamaStatus ?? '—',
      hint: engineOk ? undefined : t('systemStatus.modelEngineHint'),
      offers: engineOk ? undefined : ['install-ollama', 'start-ollama', 'connect-server'],
    },
    {
      label: t('systemStatus.installedModels'),
      // P3-2802. THREE states, and `null` is one of them. `(chatModelCount ??
      // 0) > 0` collapsed "nobody counted" into "the count is zero": in
      // browser mode the isElectron() branch that fetches the model list never
      // runs, so the row rendered an em dash in words -- correctly saying it
      // does not know -- and then offered a remedy for a fault nothing had
      // established. Same rule the memory row below already states.
      //
      // MEASURED, and narrower than the row that filed it: `ok: false` and an
      // unmeasured row paint the SAME colour today (`--c-text-secondary`, no
      // tick); the only thing that differs is the tick and the hint. So the
      // live defect is the REMEDY, not a red dot -- there is no red dot.
      ok: chatModelCount != null && chatModelCount > 0,
      text: chatModelCount == null ? '—' : t('systemStatus.chatModelCount', { count: chatModelCount }),
      // P3-1851. The hint used to be an errand -- go to another tab and pull
      // something -- which is the defect P0-1644 fixed one row above and which
      // RULE 0b could not see here because this sentence names a TAB rather
      // than a named dependency. It states the fact now, and the button that
      // repairs it sits beside it.
      hint: chatModelCount != null && chatModelCount === 0 ? t('systemStatus.installedModelsHint') : undefined,
      offers: chatModelCount != null && chatModelCount === 0 ? ['download-model'] : undefined,
    },
    {
      label: t('systemStatus.memory'),
      // P3-79. Three states, and `null` is one of them. Reporting an
      // unmeasured subsystem as "Not installed" is a claim, and it came with a
      // REMEDY — "Pull nomic-embed-text from the Models tab" — for a fault
      // that had not been established. The row above already treats an unknown
      // count as an em dash rather than zero; this one is now consistent with
      // it and with the sandbox row's stated rule.
      ok: health?.memoryStatus === 'ok',
      text:
        health?.memoryStatus == null
          ? t('systemStatus.notReported')
          : health.memoryStatus === 'ok'
            ? t('systemStatus.ready')
            : t('systemStatus.notInstalled'),
      // No hint when nothing is known: an instruction is an assertion that
      // following it would help.
      //
      // P3-1851: and when something IS known, the repair is a button rather
      // than the name of a tab to go and find. `download-model` opens
      // RigRun's own model browser, which is where nomic-embed-text is.
      hint:
        health?.memoryStatus === 'unavailable' || health?.memoryStatus === 'not_configured'
          ? t('systemStatus.memoryHint')
          : undefined,
      offers:
        health?.memoryStatus === 'unavailable' || health?.memoryStatus === 'not_configured'
          ? ['download-model']
          : undefined,
    },
    {
      label: t('systemStatus.cloud'),
      ok: cloudConfigured,
      text: cloudConfigured ? t('systemStatus.configured') : t('systemStatus.notConfigured'),
      // P3-1851. `add-cloud-key` lands on the key field itself and
      // `open-routing-settings` on the tier and budget controls the old
      // sentence named by tab. Both are in-app destinations, which is the one
      // legitimate exception to the no-homework rule: which provider to pay
      // for is a choice only the user can make.
      hint: cloudConfigured ? undefined : t('systemStatus.cloudHint'),
      offers: cloudConfigured ? undefined : ['add-cloud-key', 'open-routing-settings'],
    },
    // P3-307 / M9. Three states, not two, and gated under compliance-toolkit's
    // Experimental entry so everyday users do not see "FIPS mode: Not available
    // on this platform" when Experimental features are switched off.
    ...(showFipsRow
      ? [
          {
            label: t('systemStatus.fips'),
            featureId: fipsFeature?.id,
            ok: health?.fipsMode === true,
            text:
              health?.fipsMode === undefined
                ? t('systemStatus.notReported')
                : health.fipsMode
                  ? t('systemStatus.fipsOn')
                  : health.fipsAvailable === false
                    ? t('systemStatus.fipsUnavailable')
                    : t('systemStatus.fipsOff'),
          },
        ]
      : []),
    // A cache with 0 entries and a 0% hit rate is a REAL measurement and reads
    // as bad news; a backend that never reported either is not the same fact,
    // so it gets its own text and is not coloured green.
    //
    // FINISH.md P3-1037 — A ZERO PRESENTED AS A PASS.
    //
    // The audit measured this row reading `✓ 3 entries · 0% hits`, in
    // success green. `ok` was `cacheEntries !== undefined`, i.e. "the backend
    // answered" — but in THIS component `ok` is not "measured", it is the
    // verdict: it is what paints the row green and puts a tick in front of it
    // (see the render below, and every other row here, where `ok` is
    // `fipsMode === true`, `sandbox isolated`, and so on). So the one number
    // on that line which is not a success was the number wearing the tick.
    //
    // Three states now, and they are different facts:
    //   - nothing reported          -> unchanged, and not green
    //   - reported, no hits yet     -> said in words, and not green. A fresh
    //                                  cache has not failed; it has not been
    //                                  asked the same question twice. `0%` in
    //                                  green asserted otherwise.
    //   - reported, hits            -> the rate, green, ticked. This is the
    //                                  only arm that is a pass, and it is the
    //                                  only arm that claims to be one.
    //
    // A hit rate the backend did not report is also no longer ticked: the row
    // printed '—' for it and took the tick anyway.
    {
      label: t('systemStatus.cache'),
      ok: (health?.cacheHitRate ?? 0) > 0,
      text:
        health?.cacheEntries === undefined
          ? t('systemStatus.notReported')
          : // A backend that reports entries but not a hit rate exists; '—'
            // says so instead of printing a 0% it never measured. It must not
            // fall into the "no hits yet" arm either — that arm asserts a
            // measured zero, which is a different claim from silence.
            health.cacheHitRate === undefined
            ? t('systemStatus.cacheStats', { entries: health.cacheEntries, rate: '—' })
            : health.cacheHitRate <= 0
              ? t('systemStatus.cacheStatsNoHits', { entries: health.cacheEntries })
              : t('systemStatus.cacheStats', {
                  entries: health.cacheEntries,
                  rate: Math.round(health.cacheHitRate * 100),
                }),
    },
    // -----------------------------------------------------------------------
    // FINISH.md P0-541 — CODE EXECUTION ISOLATION.
    //
    // The server has published this since P0-353 and nothing read it, so on a
    // machine with no Docker — the default configuration of this product — the
    // "what actually works right now" card was silent about the fact that code
    // execution would run outside any container.
    //
    // THE ORDER OF THE BRANCHES IS THE FIX. The unknown case is written first
    // and is NOT reachable by falling off the end of a truthiness test, because
    // `isolated` is `boolean | null | undefined` and a falsy check turns two of
    // those three into "not isolated".
    //
    // `ok` is a green tick only for 'isolated', and the text carries the AGE:
    // the server measures container availability lazily, so this is a claim
    // about a FUTURE execution taken at a KNOWN past moment and no refresh
    // interval can make it otherwise (P0-409). What ACTUALLY happened to a
    // given run is reported per-execution on the codegen block (P0-540), and
    // that is the authoritative one.
    // -----------------------------------------------------------------------
    {
      label: t('systemStatus.sandbox'),
      ok: sandboxTone(health?.sandbox) === 'isolated',
      // FINISH.md P0-1641. 'isolated' is now an OBSERVATION (a container ran
      // code) rather than a dependency probe, and the age quoted beside it is
      // that observation's age. Preparing is called out separately because a
      // ~91 s one-off image build is not the same situation as a machine that
      // cannot run containers, and this row would otherwise describe both as
      // "Not known".
      text:
        sandboxTone(health?.sandbox) === 'unknown'
          ? sandboxIsPreparing(health?.sandbox)
            ? t('systemStatus.sandboxPreparing')
            : t('systemStatus.sandboxUnknown')
          : sandboxTone(health?.sandbox) === 'isolated'
            ? sandboxObservedAgeSeconds(health?.sandbox) === undefined
              ? t('systemStatus.sandboxIsolated')
              : t('systemStatus.sandboxIsolatedAge', {
                  seconds: sandboxObservedAgeSeconds(health?.sandbox),
                })
            : t('systemStatus.sandboxHost'),
      // The server's own reason when it gave one -- it is written to state a
      // fact without sending anybody to a terminal or a website (P0-194), so
      // it is rendered rather than paraphrased. The hint for the unknown case
      // is this app's own words, because there is no server sentence to quote.
      hint:
        sandboxTone(health?.sandbox) === 'isolated'
          ? undefined
          : (sandboxReason(health?.sandbox) ?? t('systemStatus.sandboxHint')),
    },
  ];

  return (
    <section
      className="mb-6 rounded-lg p-4"
      style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      aria-label={t('systemStatus.title')}
    >
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          {t('systemStatus.title')}
        </h3>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="onboard-btn text-xs font-medium disabled:opacity-50"
          style={{ color: 'var(--c-accent)' }}
        >
          {loading ? t('systemStatus.checking') : t('systemStatus.refresh')}
        </button>
      </div>

      {error && !loading ? (
        <p className="text-xs" style={{ color: 'var(--c-danger)' }}>
          {t('systemStatus.errorSuffix', { error })}
        </p>
      ) : (
        <div className="space-y-2">
          {rows.map((r) => (
            <div key={r.label} className="flex items-start justify-between gap-3 text-sm">
              <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--c-text-secondary)' }}>
                {r.label}
                {r.featureId && <FeatureTierTag featureId={r.featureId} />}
              </span>
              <span className="flex flex-col items-end text-right">
                <span className="font-medium" style={{ color: r.ok ? 'var(--c-success)' : 'var(--c-text-secondary)' }}>
                  {r.ok ? `✓ ${r.text}` : r.text}
                </span>
                {r.hint && (
                  <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
                    {r.hint}
                  </span>
                )}
                {/* P0-1644. The repair, beside the diagnosis. `ChatErrorOffers`
                    renders nothing at all when it has no offer it can act on
                    (a browser has no bridge), so this adds no empty box. */}
                {r.offers && (
                  <ChatErrorOffers offers={r.offers} onRepaired={() => void refresh()} />
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
});
