// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { SWEEP_TYPICAL_SECONDS } from './discovery-client';
import { ageOf, endpointKey, endpointLabel, secondsFromMs, type AgePart } from './format';
import {
  advertisedCount,
  allResults,
  answeredModels,
  dominantFailureReason,
  endpointVerdict,
  groupByPeer,
  isStale,
  probeAgeMs,
  unusableModels,
  type DetectedGpu,
  type DiscoverySource,
  type ProbeResult,
  type SweepResult,
} from './probe-contract';
import { useDiscovery } from './use-discovery';
import { FeatureTierTag } from '@/components/feature-tier-tag';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';

// ---------------------------------------------------------------------------
// The discovery ledger -- INFERENCE-DISCOVERY-DESIGN.md section 3.3.
//
//   > Not a spinner. A ledger. Every line is something that happened, with the
//   > time it took.
//
// The line this screen exists for is the fourth one in that section's example:
//
//   :8090  pyros proxy   3 advertised, 0 answered - 502. Not offered.
//
// An hour of this project's time went into rediscovering that fact by hand,
// over SSH, with `ss -ltnp`, because no surface in the product could state it.
// So `advertised_but_dead` and `duplicate_ids` are rendered prominently and are
// never collapsed into a count or dropped for being noise. They ARE the value.
//
// Five rules, all inherited, all with a scar behind them:
//
//   1. Nothing renders as available unless `answered === true`. The frozen
//      shape has no "available" field on purpose; availability is a conclusion
//      this file draws from a completed round-trip, via `answeredModels()`.
//   2. A stale result says it is stale, next to its own age, with a re-probe.
//   3. Unknown renders as unknown. Not "Down" (P3-132), not "Healthy"
//      (P3-166), and never with a made-up timestamp (P3-188).
//   4. The tailnet sweep is opt-in and states in one sentence what it will do
//      before it does it.
//   5. In progress is progress. The Ready screen parks a disabled
//      "Checking..." for ~25 seconds with no explanation (P3-200); the sweep
//      status here names the sources being probed, the elapsed time and the
//      expected duration while it runs.
//
// It detects nothing itself. The GPU line is whatever the backend reported
// (35.5C owns that), the probe results are whatever 35.5A's `probe()` returned.
// A renderer that detects for itself is how a machine with a 16 GB Radeon was
// told it had a Virtual Display Driver with 8 GB.
// ---------------------------------------------------------------------------

const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

/** Re-render cadence so "probed 2 min ago" does not sit at "just now" forever. */
const TICK_IDLE_MS = 30_000;
const TICK_SWEEPING_MS = 1_000;

function useNow(sweeping: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(
      () => setNow(Date.now()),
      sweeping ? TICK_SWEEPING_MS : TICK_IDLE_MS,
    );
    return () => clearInterval(id);
  }, [sweeping]);
  return now;
}

// ---------------------------------------------------------------------------
// Label helpers.
//
// Both of these are switches over string LITERALS rather than a lookup table
// indexed by a variable, and that is not style. scripts/i18n-gate.mjs resolves
// `t('...')` only when the argument is a literal, so `t(SOURCE_KEY[source])`
// typechecks, renders correctly, and makes every one of these keys read as
// "defined in en, referenced by nothing" -- which fails the gate's unused-key
// check and, worse, would let the key rot unnoticed exactly as described in
// that script's header.
// ---------------------------------------------------------------------------

function useSourceLabel(): (s: DiscoverySource) => string {
  const { t } = useTranslation('discovery');
  return (s) => {
    switch (s) {
      case 'local':
        return t('source.local');
      case 'tailscale':
        return t('source.tailscale');
      case 'lan':
        return t('source.lan');
      case 'cloud':
        return t('source.cloud');
      case 'configured':
        return t('source.configured');
    }
  };
}

function useAgoText(): (age: AgePart | null) => string | null {
  const { t } = useTranslation('discovery');
  return (age) => {
    if (age === null) return null;
    switch (age.unit) {
      case 'seconds':
        return t('age.seconds', { value: age.count });
      case 'minutes':
        return t('age.minutes', { value: age.count });
      case 'hours':
        return t('age.hours', { value: age.count });
      case 'days':
        return t('age.days', { value: age.count });
    }
  };
}

// ---------------------------------------------------------------------------
// Small presentational pieces
// ---------------------------------------------------------------------------

function Line({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1 text-sm">{children}</div>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <span style={{ color: 'var(--c-text-secondary)' }}>{children}</span>;
}

function Note({ children, tone }: { children: React.ReactNode; tone: 'warn' | 'plain' }) {
  return (
    <div
      className="mt-1 rounded-md px-3 py-2 text-xs"
      style={
        tone === 'warn'
          ? {
              border: '1px solid color-mix(in srgb, var(--c-danger) 35%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 8%, transparent)',
              color: 'var(--c-text-primary)',
            }
          : {
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-surface)',
              color: 'var(--c-text-secondary)',
            }
      }
    >
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// One endpoint
// ---------------------------------------------------------------------------

function EndpointRow({
  result,
  omitHost,
  now,
}: {
  result: ProbeResult;
  omitHost: boolean;
  now: number;
}) {
  const { t } = useTranslation('discovery');
  const agoText = useAgoText();
  const verdict = endpointVerdict(result);
  const answered = answeredModels(result);
  // TWO BUCKETS, because they are two different facts.
  //
  // A model that answered badly is not usable. A model whose probe was
  // CANCELLED was never asked, and saying it is not usable is a verdict
  // derived from the prober running out of time. Measured in the packaged
  // build: four models this machine chats with happily, all listed under
  // "Found but not usable" with the reason "context canceled".
  const allUnusable = unusableModels(result);
  const unusable = allUnusable.filter((d) => !d.unchecked);
  const unchecked = allUnusable.filter((d) => d.unchecked);
  const advertised = advertisedCount(result);
  const stale = isStale(result, now);
  const ageMs = probeAgeMs(result, now);
  const age = ageMs === null ? null : ageOf(ageMs);
  const key = endpointKey(result.endpoint);
  const ago = agoText(age);

  return (
    <li className="py-1.5" style={{ borderTop: '1px solid var(--c-border)' }}>
      <Line>
        <span
          className="font-medium"
          style={{ fontFamily: MONO, color: 'var(--c-text-primary)' }}
        >
          {endpointLabel(result.endpoint, omitHost)}
        </span>

        {/* Rule 1: the only models named on this line are the ones that
            completed a round-trip. `answered: false` never reaches here. */}
        {verdict === 'serving' && (
          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            {answered.map((m) => (
              <span key={m.id} className="inline-flex items-baseline gap-2">
                <span style={{ fontFamily: MONO, color: 'var(--c-text-primary)' }}>{m.id}</span>
                <span style={{ color: 'var(--c-success)' }}>{t('model.answered')}</span>
                {m.completion_ms !== null && m.completion_ms > 0 && (
                  <Muted>{t('model.time', { seconds: secondsFromMs(m.completion_ms) })}</Muted>
                )}
                {/* Keyed off `reasoning_model`, NEVER off `content_field`.
                    Section 9's example shows qwen3.8-27b answering with
                    content_field: "reasoning", but that is what a STARVED token
                    budget produces. At the contract's own max_tokens of 256 the
                    same model returns BOTH a populated `content` and a
                    populated `reasoning`, so the live value is
                    content_field: "content" with reasoning_model: true. A badge
                    keyed off the field would vanish from every reasoning model
                    at the real budget -- which is the exact class of failure
                    this wave exists to prevent. */}
                {m.reasoning_model && (
                  <span
                    className="rounded px-1.5 py-0.5 text-xs"
                    style={{
                      border: '1px solid var(--c-border)',
                      color: 'var(--c-text-secondary)',
                    }}
                    title={t('model.viaReasoning')}
                    data-testid={`reasoning-${key}-${m.id}`}
                  >
                    {t('model.reasoning')}
                  </span>
                )}
                {/* usage.completion_tokens. Zero means the server reported no
                    usage, not that no tokens were spent, and printing "0
                    tokens" would state a measurement nobody made. */}
                {m.probe_tokens !== null &&
                  (m.probe_tokens > 0 ? (
                    <Muted>{t('model.tokens', { value: m.probe_tokens })}</Muted>
                  ) : (
                    <Muted>{t('model.tokensUnreported')}</Muted>
                  ))}
              </span>
            ))}
          </span>
        )}

        {/* THE :8090 LINE. Advertised three, served none, 502 on every one. */}
        {verdict === 'advertising-nothing-usable' && (
          <span style={{ color: 'var(--c-danger)' }} data-testid={`advertised-dead-${key}`}>
            {dominantFailureReason(result)
              ? t('verdict.deadLine', {
                  advertised,
                  answered: 0,
                  reason: dominantFailureReason(result),
                })
              : t('verdict.deadLineNoReason', { advertised, answered: 0 })}
          </span>
        )}

        {verdict === 'reachable-not-serving' && (
          <Muted>{t('verdict.reachable', { reason: result.reachable_not_serving?.reason })}</Muted>
        )}

        {verdict === 'refused' && (
          <Muted>{t('verdict.refused', { reason: result.refused?.reason })}</Muted>
        )}

        {verdict === 'unknown' && (
          <span style={{ color: 'var(--c-text-secondary)' }} data-testid={`unknown-${key}`}>
            {t('verdict.unknown')}
          </span>
        )}

        {/* Rule 2. The age is printed on every line, and a line past
            STALE_AFTER_MS says the word "stale" rather than being quietly
            presented as the present. An unparseable timestamp says that too --
            the absence of a time is not "now" (P3-188). */}
        <span className="ml-auto text-xs">
          {ago === null ? (
            <Muted>{t('probedAt.unreadable')}</Muted>
          ) : stale ? (
            <span style={{ color: 'var(--c-warning)' }} data-testid={`stale-${key}`}>
              {t('probedAt.stale', { ago })}
            </span>
          ) : (
            <Muted>{t('probedAt.fresh', { ago })}</Muted>
          )}
        </span>
      </Line>

      {verdict === 'unknown' && <Note tone="plain">{t('verdict.unknownWhy')}</Note>}

      {/* Not checked: listed separately, and the note says why the list is not
          an accusation. Three verdicts, not two. */}
      {verdict !== 'unknown' && unchecked.length > 0 && (
        <div className="mt-1 pl-4">
          <div className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('unchecked.heading')}
          </div>
          <ul className="mt-0.5">
            {unchecked.map((d) => (
              <li key={d.id} className="text-xs" style={{ fontFamily: MONO, color: 'var(--c-text-secondary)' }}>
                {d.id}
              </li>
            ))}
          </ul>
          <Note tone="plain">{t('unchecked.note')}</Note>
        </div>
      )}

      {/* Rule: found-but-not-usable is listed WITH the reason, never collapsed. */}
      {verdict !== 'unknown' && unusable.length > 0 && (
        <div className="mt-1 pl-4">
          <div className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('dead.heading')}
          </div>
          <ul className="mt-0.5">
            {unusable.map((d) => (
              <li key={d.id} className="text-xs" style={{ fontFamily: MONO }}>
                {/* The server's own message, verbatim. :8090 answered 502 on
                    one run and 503 on the next; normalising both into "the
                    proxy is down" would throw away the only diagnostic in the
                    line. */}
                <span style={{ color: 'var(--c-text-primary)' }}>
                  {d.reason
                    ? t('dead.entry', { id: d.id, reason: d.reason })
                    : t('dead.entryNoReason', { id: d.id })}
                </span>
                {/* "Spent 256 tokens and said nothing" is a different failure
                    from "refused in no tokens at all", and at max_tokens: 16
                    two working models looked exactly like the second. */}
                {d.probe_tokens !== null && d.probe_tokens > 0 && (
                  <span> <Muted>{t('dead.spent', { value: d.probe_tokens })}</Muted></span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* An upstream defect, reported. `/v1/models` returned llama4-maverick
          twice; silently deduping would hide it. */}
      {verdict !== 'unknown' && result.serving && result.serving.duplicate_ids.length > 0 && (
        <div className="mt-1 pl-4" data-testid={`duplicates-${key}`}>
          <div className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('duplicate.heading')}
          </div>
          <Note tone="plain">
            {t('duplicate.body', { ids: result.serving.duplicate_ids.join(', ') })}
          </Note>
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// GPU -- whatever the backend said, and nothing else
// ---------------------------------------------------------------------------

function GpuLines({ gpus }: { gpus: DetectedGpu[] | null }) {
  const { t } = useTranslation('discovery');

  if (gpus === null || gpus.length === 0) {
    return (
      <li className="py-1.5" style={{ borderTop: '1px solid var(--c-border)' }}>
        <Line>
          <span className="font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('gpu.label')}
          </span>
          <Muted>{t('gpu.unknown')}</Muted>
        </Line>
        <Note tone="plain">{t('gpu.unknownWhy')}</Note>
      </li>
    );
  }

  return (
    <>
      {gpus.map((g, i) => (
        <li
          key={`${g.name}:${i}`}
          className="py-1.5"
          style={{ borderTop: '1px solid var(--c-border)' }}
        >
          <Line>
            <span className="font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {t('gpu.label')}
            </span>
            <span style={{ color: 'var(--c-text-primary)' }}>
              {/* Detection that RAN AND FAILED is its own line. Folding it into
                  "no GPU reported" turns a diagnosable error into a shrug. */}
              {g.error !== null
                ? t('gpu.failed', { error: g.error })
                : !g.vram_known || g.vram_gb === null
                  ? t('gpu.noVram', { name: g.name })
                  : t('gpu.withVram', { name: g.name, vram: g.vram_gb })}
            </span>
            <span className="ml-auto text-xs">
              {/*
                WHICH PROBE, not which process. This read
                `detected by {source}` where source was always the constant
                string "backend detector (internal/detect)" -- so a fabricated
                4 GB arrived wearing a provenance label, and a label on a
                constant is worse than no label: it converts a guess into
                evidence. `vram_source` names the probe that produced the
                figure, or the one that came back empty.
              */}
              <Muted>
                {g.vram_source !== null
                  ? t('gpu.detectedBy', { source: g.vram_source })
                  : g.source !== null
                    ? t('gpu.detectedBy', { source: g.source })
                    : t('gpu.fromBackend')}
              </Muted>
            </span>
          </Line>
        </li>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Source group
// ---------------------------------------------------------------------------

function SweepGroup({
  sweep,
  gpus,
  now,
}: {
  sweep: SweepResult;
  gpus: DetectedGpu[] | null;
  now: number;
}) {
  const { t } = useTranslation('discovery');
  const sourceLabel = useSourceLabel();
  const byPeer = groupByPeer(sweep.results);
  const source = sweep.source;

  return (
    <section className="mt-4" data-testid={`sweep-${source}`}>
      {/* SCOPE, before results. A sweep of eighteen speculative ports reports
          what answered rather than one refusal per closed port -- so without
          this number an omission looks exactly like an absence, which is the
          reading that sent a user with a 96 GB rig to a 3.3 GB model. */}
      {sweep.endpoints_scanned !== null && (
        <div className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {t('sweep.scanned', {
            source: sourceLabel(source),
            count: sweep.endpoints_scanned,
            answered: sweep.results.length,
          })}
        </div>
      )}

      {/* The source itself failing -- tailscale not installed, daemon stopped.
          Never a silent empty success. */}
      {sweep.refused !== null && (
        <Note tone="warn">
          {t('sweep.refused', { source: sourceLabel(source), reason: sweep.refused.reason })}
        </Note>
      )}

      {/* "not probed, reported offline by tailscale: [...]" -- verbatim.
          An omission nobody can see is indistinguishable from an absence. */}
      {sweep.notes.length > 0 && (
        <ul className="mt-1" data-testid={`notes-${source}`}>
          {sweep.notes.map((note) => (
            <li key={note} className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {t('sweep.note', { note })}
            </li>
          ))}
        </ul>
      )}

      {byPeer.map(({ peer, results: peerResults }) => {
        // Go emits latency_ms as a plain int64, so an unmeasured latency
        // arrives as 0. Printing "(0 ms)" would state a measurement nobody
        // took, so the heading simply drops it.
        const latency =
          peerResults.find((r) => r.latency_ms !== null && r.latency_ms > 0)?.latency_ms ?? null;
        const heading =
          peer === null
            ? sourceLabel(source)
            : latency === null
              ? t('peerHeading', { source: sourceLabel(source), peer })
              : t('peerHeadingLatency', {
                  source: sourceLabel(source),
                  peer,
                  ms: latency,
                });
        return (
          <div key={`${source}:${peer ?? ''}`} className="mt-2">
            <h4
              className="text-xs font-semibold uppercase tracking-wide"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              {heading}
            </h4>
            <ul className="mt-1">
              {peerResults.map((r) => (
                <EndpointRow key={r.endpoint} result={r} omitHost={peer !== null} now={now} />
              ))}
              {/* Section 3.3 places the GPU under Local, because that is what
                  it describes: this computer. */}
              {source === 'local' && peer === null && <GpuLines gpus={gpus} />}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Tailnet consent -- rule 4
// ---------------------------------------------------------------------------

function TailscalePanel({
  consent,
  onChange,
}: {
  consent: boolean | null;
  onChange: (v: boolean) => void;
}) {
  const { t } = useTranslation('discovery');

  return (
    <section
      className="mt-4 rounded-lg p-3"
      style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
    >
      <h4 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
        {t('tailscale.heading')}
      </h4>
      {/* The sentence, before the thing it describes happens. */}
      <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {t('tailscale.sentence')}
      </p>
      <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {t('tailscale.localFirst')}
      </p>

      {consent === true ? (
        <div className="mt-2 flex items-center gap-3">
          <span className="text-xs" style={{ color: 'var(--c-success)' }}>
            {t('tailscale.on')}
          </span>
          <button
            type="button"
            className="text-xs font-medium underline"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={() => onChange(false)}
          >
            {t('tailscale.turnOff')}
          </button>
        </div>
      ) : consent === false ? (
        <div className="mt-2 flex items-center gap-3">
          <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('tailscale.declined')}
          </span>
          <button
            type="button"
            className="text-xs font-medium underline"
            style={{ color: 'var(--c-accent)' }}
            onClick={() => onChange(true)}
          >
            {t('tailscale.turnOn')}
          </button>
        </div>
      ) : (
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            className="rounded-md px-3 py-1.5 text-xs font-medium"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            onClick={() => onChange(true)}
          >
            {t('tailscale.enable')}
          </button>
          <button
            type="button"
            className="rounded-md px-3 py-1.5 text-xs font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
            onClick={() => onChange(false)}
          >
            {t('tailscale.decline')}
          </button>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/**
 * FINISH.md P0-303 — a raw HTTP verb on the first-run screen.
 *
 * The panel printed the server's `not_swept_reason` verbatim, and the only
 * sentence the HTTP server can put there is:
 *
 *   "discovery has not run on this server since it started;
 *    POST /v1/discovery/probe to sweep"
 *
 * Wave 45 filed this as a Settings item. It is not: 49A found this panel on
 * the ONBOARDING Ready step, so every new user is shown a raw HTTP method and
 * route within minutes of installing a desktop app.
 *
 * WHY THIS IS A MATCH AND NOT A SECOND COPY OF THE SENTENCE. The row calls it
 * a two-consumer design question because the string is "shared with the CLI".
 * It is not shared. Measured across `go-server`, every producer of a not-swept
 * report is one of five call sites, and the split is already clean:
 *
 *   internal/server/discovery_handlers.go:115   the ONLY HTTP one   <- this
 *   internal/cli/doctor.go:399, :405            CLI only
 *   internal/cli/doctor_inference.go:94, :97    CLI only
 *
 * and the CLI's four are rendered by `doctor_inference.go:133` into terminal
 * output, which no renderer ever sees. So a report that reaches this component
 * with `swept === false` has exactly ONE possible meaning, and the panel can
 * state it in its own words — next to the Probe button that is already on this
 * screen and does the very thing the server's sentence describes as an HTTP
 * call.
 *
 * THE ASSUMPTION IS GATED, not assumed (P3-361). An unrecognised reason still
 * renders verbatim — a new server state must not be swallowed — and
 * `__tests__/p0-303-no-http-verbs-on-first-run.test.tsx` reads
 * `discovery_handlers.go` itself and fails when this literal stops matching,
 * so the day the server switches to a URN (which is the right upstream fix,
 * and is 50B's to make) this stops silently passing.
 */
const NEVER_PROBED_MARK = 'discovery has not run on this server since it started';

export interface DiscoveryLedgerProps {
  /** Settings renders its own heading; onboarding embeds this under one. */
  showHeading?: boolean;
}

export function DiscoveryLedger({ showHeading = true }: DiscoveryLedgerProps) {
  const { t } = useTranslation('discovery');
  const sourceLabel = useSourceLabel();
  const agoText = useAgoText();
  const {
    phase,
    report,
    failure,
    sweeping,
    sweepStartedAt,
    tailscaleConsent,
    sweep,
    setTailscaleConsent,
  } = useDiscovery();

  const isSweeping = phase === 'sweeping';
  const now = useNow(isSweeping);

  const results = report ? allResults(report) : [];
  const hasLocalSweep = report?.sweeps.some((s) => s.source === 'local') ?? false;
  const anyStale = results.some((r) => isStale(r, now));
  const elapsedSeconds =
    sweepStartedAt === null ? 0 : Math.max(0, Math.floor((now - sweepStartedAt) / 1000));

  // FINISH.md 45E. "Last swept {ago}" is a claim that a sweep HAPPENED, and it
  // was gated only on the report carrying a `generated_at` -- which every
  // report carries, including one that swept nothing. On a server that has
  // never probed, the panel rendered "Last swept 0 sec ago." directly above
  // its own "No sweep has run" block. The timestamp says when the REPORT was
  // generated; only `report.swept` says whether anything was looked at, and
  // that is the field this sentence is about.
  const generatedMs = report === null || !report.swept ? NaN : Date.parse(report.generated_at);
  const generatedText = Number.isNaN(generatedMs)
    ? null
    : agoText(ageOf(Math.max(0, now - generatedMs)));

  const [showExperimental] = useShowExperimentalFeatures();
  return (
    <div className="flex flex-col">
      {showHeading && (
        <>
          <div className="flex items-center gap-2">
            <h3 className="text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>
              {t('title')}
            </h3>
            <FeatureTierTag featureId="discovery-probes" />
          </div>
          <p className="mt-1 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            {t('subtitle')}
          </p>
        </>
      )}

      {/* Control + the state of the last sweep, in one row. */}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={sweep}
          disabled={isSweeping}
          className="rounded-md px-3 py-1.5 text-sm font-medium"
          style={{
            backgroundColor: isSweeping ? 'var(--c-bg-surface)' : 'var(--c-accent)',
            color: isSweeping ? 'var(--c-text-secondary)' : 'var(--c-bg-primary)',
            border: '1px solid var(--c-border)',
          }}
        >
          {/* P0-303. "Re-probe" was gated on the report EXISTING, and a
              never-probed server returns a report like any other — so the one
              control on a screen that also says "No sweep has run" was labelled
              as though a sweep had. Exactly P3-393's predicate, one element
              across: only `swept` says anything was looked at. */}
          {isSweeping
            ? t('sweeping.title')
            : report?.swept
              ? t('reprobe')
              : t('probeNow')}
        </button>

        {!isSweeping && generatedText !== null && (
          <Muted>{t('sweptAt', { ago: generatedText })}</Muted>
        )}
        {!isSweeping && report === null && failure === null && phase === 'settled' && (
          <Muted>{t('neverSwept')}</Muted>
        )}
      </div>

      {/* Rule 5. A disabled control is not the message; this is. */}
      {isSweeping && (
        <div
          role="status"
          aria-live="polite"
          className="mt-2 rounded-md px-3 py-2 text-xs"
          style={{
            border: '1px solid var(--c-border)',
            backgroundColor: 'var(--c-bg-surface)',
            color: 'var(--c-text-secondary)',
          }}
        >
          <div style={{ color: 'var(--c-text-primary)' }}>
            {t('sweeping.sources', {
              sources: sweeping.map(sourceLabel).join(', '),
            })}
          </div>
          <div className="mt-0.5">{t('sweeping.detail')}</div>
          <div className="mt-0.5">
            {t('sweeping.howLong', { seconds: SWEEP_TYPICAL_SECONDS })}
          </div>
          <div className="mt-0.5">{t('sweeping.elapsed', { seconds: elapsedSeconds })}</div>
        </div>
      )}

      {phase === 'loading' && (
        <div role="status" aria-live="polite" className="mt-2">
          <Muted>{t('loading')}</Muted>
        </div>
      )}

      {/* A backend with no discovery endpoint is NOT an empty ledger. */}
      {failure?.kind === 'unsupported' && (
        <div className="mt-3">
          <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('unsupported.heading')}
          </div>
          <Note tone="plain">{t('unsupported.body', { url: failure.url })}</Note>
        </div>
      )}
      {failure?.kind === 'unreadable' && (
        <div className="mt-3">
          <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('unreadable.heading')}
          </div>
          <Note tone="warn">{t('unreadable.body', { url: failure.url })}</Note>
        </div>
      )}
      {/* FINISH.md P0-1657 — A 401 IS NOT AN UNREACHABLE HOST.
          This used to fall through to the transport arm below, which says the
          backend could not be reached and did not answer. A refusal is proof
          of the opposite: the host is up, and it answered. The detail for a
          401 is "Authentication required. Please sign in again.", which the
          transport arm then stapled onto a contradictory heading — and on the
          setup wizard, where this ledger renders, there is nothing to sign in
          to, so the remedy was wrong as well as the diagnosis. */}
      {failure?.kind === 'unauthorized' && (
        <div className="mt-3">
          <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('unauthorized.heading')}
          </div>
          <Note tone="warn">{t('unauthorized.body', { url: failure.url })}</Note>
        </div>
      )}
      {failure?.kind === 'transport' && (
        <div className="mt-3">
          <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('transport.heading')}
          </div>
          <Note tone="warn">
            {failure.detail
              ? t('transport.body', { url: failure.url, detail: failure.detail })
              : t('transport.bodyNoDetail', { url: failure.url })}
          </Note>
        </div>
      )}

      {anyStale && !isSweeping && <Note tone="plain">{t('staleNote')}</Note>}

      {/* THE anti-empty-ledger guard, and the reason `swept` is a field rather
          than something inferred from an empty list. A report that never
          looked and a report that looked and found nothing are different
          facts, and they are exactly the two that were confused for an hour. */}
      {report && !report.swept && (
        <div className="mt-3" data-testid="not-swept">
          <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('notSwept.heading')}
          </div>
          <Note tone="plain">
            {!report.not_swept_reason
              ? t('notSwept.bodyNoReason')
              : report.not_swept_reason.includes(NEVER_PROBED_MARK)
                ? t('notSwept.bodyNeverProbed')
                : t('notSwept.body', { reason: report.not_swept_reason })}
          </Note>
        </div>
      )}

      {report && report.swept && results.length === 0 && (
        <div className="mt-3">
          <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('empty.heading')}
          </div>
          <Note tone="plain">{t('empty.body')}</Note>
        </div>
      )}

      {report?.sweeps.map((s) => (
        <SweepGroup key={s.source} sweep={s} gpus={report.gpus} now={now} />
      ))}

      {/* When no local sweep ran there is still a GPU fact to state, and "the
          backend did not say" is a fact. */}
      {report && !hasLocalSweep && (
        <section className="mt-4">
          <h4
            className="text-xs font-semibold uppercase tracking-wide"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {t('source.local')}
          </h4>
          <ul className="mt-1">
            <GpuLines gpus={report.gpus} />
          </ul>
        </section>
      )}

      {/* Sources that were NOT swept, by name, with a reason. A ledger that
          lists only what it looked at reads as a complete answer. */}
      {report && report.sources_skipped.length > 0 && (
        <section className="mt-4" data-testid="sources-skipped">
          <h4
            className="text-xs font-semibold uppercase tracking-wide"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {t('skipped.heading')}
          </h4>
          <ul className="mt-1">
            {report.sources_skipped.map((s, i) => (
              <li
                key={`${s.source}:${s.reason}:${i}`}
                className="text-xs"
                style={{ color: 'var(--c-text-secondary)' }}
              >
                {t('skipped.entry', { source: s.source, reason: s.reason })}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Which ports were tried. The original session guessed five ports, found
          nothing, and concluded the machine was empty; the three live servers
          were on ports it never tried. */}
      {report && report.ports_probed.length > 0 && (
        <Note tone="plain">
          {t('ports.body', { ports: report.ports_probed.join(', ') })}
        </Note>
      )}

      {showExperimental && (
        <TailscalePanel consent={tailscaleConsent} onChange={setTailscaleConsent} />
      )}
    </div>
  );
}
