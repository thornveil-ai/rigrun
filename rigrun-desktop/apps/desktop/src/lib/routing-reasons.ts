// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The four stable tokens the server emits on `X-Routing-Reason` and in the
 * `routing_info` SSE event when a request did NOT get the tier it asked for.
 *
 * They are declared in one place in the backend too
 * (`go-server/internal/router/router_v2.go` and the aliases in
 * `internal/server/server.go`), for the same reason they are declared once
 * here: a routing decision that is named differently in two places is a
 * decision the user cannot learn to recognise.
 */
export const ROUTING_REASON = {
  /** AC-4: the content is CUI or higher, so cloud was refused. */
  CLASSIFICATION: 'classification_override',
  /** SC-7: air-gapped / paranoid mode blocks all egress. */
  PARANOID: 'paranoid_mode',
  /** AC-4 fail-closed: the flow decision could not be audited, so it was denied. */
  AUDIT_UNAVAILABLE: 'audit_unavailable',
  /** The router picked a cloud tier and no cloud provider is configured. */
  CLOUD_NOT_CONFIGURED: 'cloud_not_configured',
} as const;

/**
 * What each override actually MEANT, in the user's words.
 *
 * P0-90: the routing toast used to map `classification_override` to a sentence
 * and every other token to "Cloud unavailable, using local model" — which is
 * false for three of the four. `paranoid_mode` is the user's own setting doing
 * exactly what they asked, not an outage. `audit_unavailable` is the AC-4
 * fail-closed path: cloud was REFUSED because the tamper-evident logger is
 * down, so the request would have run unaudited — a compliance event reported
 * to the user as a network hiccup. Only `cloud_not_configured` is anything
 * like "unavailable", and even then the fix is a setting, not waiting.
 *
 * An unknown token gets the tier it landed on rather than a guess: a new
 * backend reason must not silently inherit a sentence written for a different
 * one.
 */
/**
 * The one table. Each recognised reason has an i18n key AND the English text,
 * because it has two consumers that cannot share a rendering path: the toast in
 * src/app/page.tsx renders plain strings, and the per-message routing line in
 * MetadataFooter renders through t(). Splitting them into two switch statements
 * is how the same decision ends up worded two ways -- the defect P0-90 fixed
 * once already. Add a reason here and both surfaces learn it.
 */
const ROUTING_REASON_COPY: Record<string, { key: string; en: string }> = {
  [ROUTING_REASON.CLASSIFICATION]: {
    key: 'routing.classification',
    en: 'Classified content — answered on-device, cloud models were not used',
  },
  [ROUTING_REASON.PARANOID]: {
    key: 'routing.paranoid',
    en: 'Air-gapped mode is on — answered on-device',
  },
  [ROUTING_REASON.AUDIT_UNAVAILABLE]: {
    key: 'routing.auditUnavailable',
    en: 'Audit log unavailable — cloud was refused rather than run unaudited',
  },
  [ROUTING_REASON.CLOUD_NOT_CONFIGURED]: {
    key: 'routing.cloudNotConfigured',
    en: 'No cloud provider configured — answered on-device',
  },
};

export function routingOverrideMessage(reason: string, tier?: string): string {
  const copy = ROUTING_REASON_COPY[reason];
  if (copy) return copy.en;
  return tier ? `Answered by ${tier} (${reason})` : `Routing changed: ${reason}`;
}

/**
 * The i18n key and English fallback for a routing reason, for callers that
 * render through t().
 *
 * FINISH.md P0-104. An unrecognised token gets the GENERIC key and carries the
 * raw reason through as an interpolation value, so a reason the backend adds
 * tomorrow renders as itself rather than silently inheriting a sentence written
 * for a different decision.
 */
/**
 * Every i18n key routingReasonCopy can return.
 *
 * P0-104. Exported so the component that renders them can be checked against
 * it: the i18n gate needs literal `t('…')` calls in the .tsx, which means the
 * key list exists in two places, and this is the one that is authoritative.
 */
export const ROUTING_REASON_KEYS: readonly string[] = [
  ...Object.values(ROUTING_REASON_COPY).map((c) => c.key),
  'routing.unknownWithTier',
  'routing.unknown',
];

export function routingReasonCopy(
  reason: string,
  tier?: string,
): { key: string; fallback: string; values: { tier: string; reason: string } } {
  const values = { tier: tier ?? '', reason };
  const copy = ROUTING_REASON_COPY[reason];
  if (copy) return { key: copy.key, fallback: copy.en, values };
  return {
    key: tier ? 'routing.unknownWithTier' : 'routing.unknown',
    fallback: routingOverrideMessage(reason, tier),
    values,
  };
}
