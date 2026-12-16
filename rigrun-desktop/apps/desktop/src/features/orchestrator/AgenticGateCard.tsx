// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { useTranslation } from '@/lib/use-translation';
import { useBuildRunStore } from '@/stores/buildRunStore';
import {
  GATE_REMEDY,
  gateCouldNotCheck,
  gateIsReady,
  type AgenticGate,
  type GateDependency,
  type GateGroup,
} from './api';

/**
 * Settings → Agentic: can agentic build run, and if not, what to do about it.
 *
 * INFERENCE-DISCOVERY-DESIGN.md §4. Agentic build needs three DISTINCT models
 * and never stated the requirement anywhere, so a user with one local model met
 * "Build (agentic)" as a control that turned on and mysteriously did nothing.
 * The + menu now refuses to offer it; this is where the refusal is explained
 * and where the remedies are named.
 *
 * Every line here is something that HAPPENED, with the time it happened. There
 * is no "available" flag anywhere in the data this renders — `ready` is a
 * conclusion the server draws from counting models that completed a round-trip,
 * and `probed_at` travels with it so a stale verdict cannot be shown as a live
 * one. That is the whole difference between this and the A/B panel 35B deleted
 * for painting a winner green at zero requests (P3-127).
 *
 * Written through t() from the first line: it is in I18N_CONVERTED and held at
 * zero hardcoded strings.
 */
export const AgenticGateCard = React.memo(function AgenticGateCard() {
  const { t } = useTranslation('settings');
  const gate = useBuildRunStore((s) => s.agenticGate);
  const checking = useBuildRunStore((s) => s.agenticGateChecking);
  const error = useBuildRunStore((s) => s.agenticGateError);
  const refresh = useBuildRunStore((s) => s.refreshAgenticGate);

  return (
    <div
      className="rounded-lg p-3"
      style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
    >
      <div className="mb-2 flex items-center justify-between">
        <h4 className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {t('agenticGate.title')}
        </h4>
        <button
          type="button"
          onClick={() => void refresh(true)}
          disabled={checking}
          className="text-[11px] underline disabled:opacity-50"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {checking ? t('agenticGate.checking') : t('agenticGate.check')}
        </button>
      </div>

      {/* The requirement, stated whether or not it is met. It was never stated
          at all before, which is the defect this card exists for. */}
      <p className="text-[11px]" style={{ color: 'var(--c-text-primary)' }}>
        {t('agenticGate.requirement', { count: gate?.required ?? 3 })}
      </p>
      <p className="mt-0.5 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
        {t('agenticGate.whyDistinct')}
      </p>

      {error && (
        <p className="mt-2 text-[11px]" style={{ color: '#C85050' }}>
          {t('agenticGate.error', { error })}
        </p>
      )}

      {/* No verdict is NOT a yes. A capability is proven by a completed
          round-trip or it is not offered (§2), so an unprobed machine reads as
          unchecked rather than as ready. */}
      {!gate && !checking && !error && (
        <p className="mt-2 text-[11px]" style={{ color: '#D9A441' }}>
          {t('agenticGate.never')}
        </p>
      )}

      {gate && <GateVerdict gate={gate} />}
    </div>
  );
});

function GateVerdict({ gate }: { gate: AgenticGate }) {
  const { t } = useTranslation('settings');
  // FINISH.md P0-407. `gate.ready` is NOT read here. The verdict is re-derived
  // from the dependency list it carries, so a backend that predates that list
  // -- and therefore predates the architect check -- cannot hand this card a
  // `true` it has no evidence for. Reading the server's conclusion instead of
  // its working is how this card came to paint READY over a 412.
  const ready = gateIsReady(gate);
  const unknown = gateCouldNotCheck(gate);
  const have = gate.have ?? [];
  const modelsUnknown = (gate.dependencies ?? []).some(
    (d) => d.name === 'models' && d.state === 'unknown',
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <div className="space-y-0.5">
          {have.length === 0 ? (
            !modelsUnknown ? (
              <p className="text-[11px] font-mono" style={{ color: 'var(--c-text-secondary)' }}>
                {t('agenticGate.haveNone')}
              </p>
            ) : null
          ) : (
            have.map((g) => <HaveLine key={`${g.source}:${g.label}`} group={g} />)
          )}
        </div>
        <span
          className="shrink-0 text-[11px] font-medium"
          style={{ color: ready ? 'var(--c-accent, #4DACB0)' : '#D9A441' }}
        >
          {ready
            ? t('agenticGate.ready')
            : unknown
              ? t('agenticGate.couldNotCheck')
              : t('agenticGate.notReady')}
        </span>
      </div>

      {/* EVERY DEPENDENCY, IN THE STATE IT WAS FOUND IN -- not only the failing
          one. P0-407: the architect was a dependency this card never mentioned,
          so a user could not tell "it has not been checked" from "it passed",
          and the first they heard of it was a 412 whose text never reached them
          either ([[P0-403]]). A dependency named only when it fails is a
          dependency people learn about from an error. */}
      <ul className="space-y-0.5">
        {(gate.dependencies ?? []).map((d) => (
          <DependencyLine key={d.name} dep={d} />
        ))}
        {(!gate.dependencies || gate.dependencies.length === 0) && (
          <li className="text-[11px]" style={{ color: '#D9A441' }}>
            {t('agenticGate.depListMissing')}
          </li>
        )}
      </ul>

      {/* Remedies. Local first, always — a rig on your tailnet is your machine,
          your weights, your network (§6). Cloud is a real answer and is never
          omitted, but it is never selected from here either: this names the
          control, it does not operate it (P0-105). */}
      {gate.remedies && gate.remedies.length > 0 && (
        <ul className="space-y-0.5">
          {gate.remedies.map((r, i) => (
            <li key={r.kind} className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
              <span style={{ color: 'var(--c-text-tertiary)' }}>
                {i === 0 ? t('agenticGate.either') : t('agenticGate.or')}
              </span>{' '}
              {/* Every branch names its key as a LITERAL: i18n-gate reads t()'s
                  first argument as a string literal, and a key chosen inside
                  the call reads as defined-but-rendered-by-nothing. */}
              {r.kind === GATE_REMEDY.MULTI_MODEL_SERVER
                ? t('agenticGate.remedy.multiModelServer')
                : r.kind === GATE_REMEDY.ENABLE_CLOUD_ROLES
                  ? t('agenticGate.remedy.enableCloudRoles')
                  : r.kind === GATE_REMEDY.CONFIGURE_ARCHITECT
                    ? t('agenticGate.remedy.configureArchitect')
                    : t('agenticGate.remedy.cloudRoles')}
            </li>
          ))}
        </ul>
      )}

      {/* The automatic assignment, WITH its reasons. Automatic with an explicit
          override (§9 decision 3): a user who disagrees has to know what the
          assignment was for before changing it, and the roles below this card
          are where they change it. */}
      {gate.roles && gate.roles.length > 0 && (
        <div className="space-y-1 rounded p-2" style={{ backgroundColor: 'var(--c-bg-hover)' }}>
          <p className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {t('agenticGate.overrideHint')}
          </p>
          {gate.roles.map((a) => (
            <div key={a.role} className="text-[11px]">
              <span className="inline-block w-16" style={{ color: 'var(--c-text-secondary)' }}>
                {a.role}
              </span>
              <span className="font-mono" style={{ color: 'var(--c-text-primary)' }}>
                {a.model}
              </span>
              <div className="ml-16 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {a.why}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Found and not usable, WITH the reason.
          "0 models found" and "3 found, none answered" are different problems.
          The pyros proxy on the reference rig advertises three models and
          answers 502 for every one; an hour was spent on that because nothing
          could say it. */}
      {gate.not_offered && gate.not_offered.length > 0 && (
        <div>
          <p className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {t('agenticGate.notOffered')}
          </p>
          <ul className="space-y-0.5">
            {gate.not_offered.map((m, i) => (
              <li
                key={`${m.endpoint}:${m.id}:${i}`}
                className="text-[10px] font-mono"
                style={{ color: 'var(--c-text-tertiary)' }}
              >
                {t('agenticGate.notOfferedLine', {
                  endpoint: m.endpoint,
                  model: m.id,
                  reason: m.reason ?? '',
                })}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* When, not whether. §2 rule 4: never present a stale answer as a live
          one, and the only way to keep that promise is to say which it is. */}
      <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
        {t('agenticGate.probedAt', { when: formatProbedAt(gate.probed_at) })}
      </p>
    </div>
  );
}

/**
 * One dependency, in the state it was found in.
 *
 * Three states, rendered as three different sentences. `unknown` is NOT
 * collapsed into `missing`: "you have not configured a planning model" sends
 * someone to a form, and "we could not find out" sends them nowhere useful, so
 * saying the first when the second is true wastes their time on something that
 * may already be correct.
 */
function DependencyLine({ dep }: { dep: GateDependency }) {
  const { t } = useTranslation('settings');
  const label =
    dep.name === 'architect' ? t('agenticGate.dep.architect') : t('agenticGate.dep.models');
  const state =
    dep.state === 'satisfied'
      ? t('agenticGate.depState.satisfied')
      : dep.state === 'unknown'
        ? t('agenticGate.depState.unknown')
        : t('agenticGate.depState.missing');
  const colour =
    dep.state === 'satisfied' ? 'var(--c-text-secondary)' : dep.state === 'unknown' ? '#8A8F98' : '#D9A441';
  return (
    <li className="flex items-baseline justify-between gap-2 text-[11px]" style={{ color: colour }}>
      <span>
        {label}
        {dep.detail ? <span className="ml-1 font-mono text-[10px]">{dep.detail}</span> : null}
      </span>
      <span className="shrink-0 font-medium">{state}</span>
    </li>
  );
}

function HaveLine({ group }: { group: GateGroup }) {
  const { t } = useTranslation('settings');
  return (
    <p className="text-[11px] font-mono" style={{ color: 'var(--c-text-primary)' }}>
      {t('agenticGate.have', {
        count: group.count,
        where: group.label,
        source: group.source,
      })}
    </p>
  );
}

/**
 * Render the probe timestamp in the viewer's own locale.
 *
 * Falls back to the raw string rather than throwing or printing "Invalid Date":
 * the timestamp exists to stop a stale verdict passing as a live one, and a
 * card that crashes on an unexpected format takes the whole verdict with it.
 */
function formatProbedAt(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString();
}
