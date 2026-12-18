// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Main-process egress policy (FINISH.md P0-96).
//
// The renderer's egress is fenced several ways over: the CSP connect-src
// allowlist, the classification guard, the CUI cloud hard-block, and the
// server's own offline/paranoid mode. Every one of those fences lives BELOW
// the main process. A `shell.openExternal()` or an `https.get()` written in
// main/ therefore steps over all of them at once, which is how a right-click
// "Search the web for ..." came to hand the user's selected text to a third
// party in a product sold for CUI handling.
//
// This module is the single place a main-process code path asks "am I allowed
// to put bytes on the wire?". It answers from two inputs:
//
//   1. AIR-GAP POSTURE. The same three environment flags the Go server reads
//      (`RIGRUN_OFFLINE` / `RIGRUN_NO_NETWORK` / `RIGRUN_PARANOID`, see
//      cmd/serve/main.go), parsed with the same truthiness rules as
//      internal/envutil.Flag. Deliberately the same names: an operator who
//      air-gaps the deployment sets one flag, not one per process.
//
//   2. CLASSIFICATION. The `rigrun.prefs.classification` encrypted preference,
//      compared against the cloud-allowed set. That set mirrors
//      packages/shared/src/classification.ts (CLOUD_ALLOWED_LEVELS =
//      UNCLASSIFIED only). It is duplicated rather than imported because
//      electron/tsconfig.json compiles this tree standalone with rootDir
//      "electron"; a cross-package import does not build. The duplication is
//      three lines and is asserted against the shared module by
//      electron/main/__tests__/egress-policy.test.ts, so a drift fails the
//      suite rather than silently widening the gate.
//
// Unknown classification values DENY. A preference we cannot interpret is not
// evidence that egress is safe.
// ---------------------------------------------------------------------------

import log from 'electron-log';
import { readPreferenceOutcome } from './ipc/preferences';

/**
 * Classification levels permitted to leave the machine.
 * MIRRORS packages/shared/src/classification.ts CLOUD_ALLOWED_LEVELS.
 */
export const EGRESS_ALLOWED_CLASSIFICATIONS: readonly string[] = ['UNCLASSIFIED'];

/**
 * Env flags that put the app in an air-gapped posture.
 * MIRRORS go-server/cmd/serve/main.go `offlineMode`.
 */
export const AIR_GAP_ENV_FLAGS: readonly string[] = [
  'RIGRUN_OFFLINE',
  'RIGRUN_NO_NETWORK',
  'RIGRUN_PARANOID',
];

/** Matches go-server/internal/envutil.Flag truthiness exactly. */
function envFlag(name: string): boolean {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/** Last Air-gapped posture observed on a 200 GET /health response, or null until answered. */
let serverAirGapped: boolean | null = null;

/** Record the Air-gapped posture reported by the backend's GET /health. */
export function recordServerAirGapped(body: unknown): void {
  serverAirGapped = Boolean(
    body && typeof body === 'object' && (body as Record<string, unknown>).air_gapped === true,
  );
}

/** True when either an env flag is set or GET /health has answered at least once. */
export function airGapKnown(): boolean {
  return AIR_GAP_ENV_FLAGS.some(envFlag) || serverAirGapped !== null;
}

/** True when the deployment is configured as air-gapped / offline / paranoid. */
export function isAirGapped(): boolean {
  return AIR_GAP_ENV_FLAGS.some(envFlag) || serverAirGapped === true;
}

/**
 * What the app is currently handling, as configured by the user.
 *
 * `null` means the preference has never been set, which is the fresh-install
 * state and is treated as UNCLASSIFIED — the same default the renderer uses.
 * A value that IS set but cannot be read, or is not a level we recognise,
 * comes back as the literal string so the caller denies on it.
 */
export function getEffectiveClassification(): string {
  const outcome = readPreferenceOutcome('rigrun.prefs.classification');
  if (outcome.status === 'absent') return 'UNCLASSIFIED';
  if (outcome.status === 'error') {
    log.error(
      `egress-policy: classification preference unreadable (${outcome.reason}); ` +
        'treating as UNKNOWN and denying egress.',
    );
    return 'UNKNOWN';
  }
  const value = outcome.value.trim().toUpperCase();
  return value.length > 0 ? value : 'UNCLASSIFIED';
}

/**
 * Kinds of main-process egress this policy covers. Named by what leaves, not
 * by which function calls it, so a new call site has to say what it is doing.
 */
export type EgressKind =
  /** App-composed request that carries document content off the machine. */
  | 'content-search'
  /** App-initiated download of a component/installer from the internet. */
  | 'component-download';

export type EgressDenyCode = 'AIR_GAPPED' | 'CLASSIFICATION';

export interface EgressDecision {
  allowed: boolean;
  /** Present when `allowed` is false. Safe to show to the user. */
  reason?: string;
  code?: EgressDenyCode;
}

const KIND_LABEL: Record<EgressKind, string> = {
  'content-search': 'Web search',
  'component-download': 'Component download',
};

/**
 * Decide whether a main-process egress may proceed.
 *
 * Both gates are hard: air-gap first (a posture the operator set), then
 * classification (what the user is currently handling).
 */
export function evaluateEgress(kind: EgressKind): EgressDecision {
  const label = KIND_LABEL[kind] ?? 'This action';

  if (isAirGapped()) {
    return {
      allowed: false,
      code: 'AIR_GAPPED',
      reason: `${label} is disabled: this deployment is configured as air-gapped.`,
    };
  }

  const classification = getEffectiveClassification();
  if (!EGRESS_ALLOWED_CLASSIFICATIONS.includes(classification)) {
    return {
      allowed: false,
      code: 'CLASSIFICATION',
      reason: `${label} is blocked at classification ${classification}.`,
    };
  }

  return { allowed: true };
}

/**
 * Evaluate and log the refusal. Call sites that deny should use this so every
 * blocked egress leaves an audit trail, not just a disabled menu item.
 */
export function evaluateEgressLogged(kind: EgressKind, callSite: string): EgressDecision {
  const decision = evaluateEgress(kind);
  if (!decision.allowed) {
    log.warn(`egress-policy: DENIED ${kind} at ${callSite} — ${decision.reason}`);
  }
  return decision;
}
