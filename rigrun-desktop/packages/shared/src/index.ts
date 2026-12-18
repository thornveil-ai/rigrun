// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ─── Classification (canonical, IL5) ────────────────────────────────────────
export {
  ClassificationLevel,
  ClassificationLevelSchema,
  CLASSIFICATION_ORDER,
  CLOUD_ALLOWED_LEVELS,
  LOCAL_ONLY_LEVELS,
  BLOCKED_LEVELS,
  classificationRank,
  isAtLeastAsClassified,
  isCloudAllowed,
  isLocalOnly,
  isBlocked,
  isClassificationLevel,
} from './classification';

// ─── Routing ────────────────────────────────────────────────────────────────
//
// P1-40: ./routing was deleted and the 26 symbols this block re-exported went
// with it. Nothing in the repo ever imported one of them — not the app, not a
// test, not another package — so these barrel entries were their only
// references. Built, exported, never joined.
//
// Deleted rather than adopted, because the model it described is not the one
// the server implements and wiring it in would have been a regression:
//
//   - Its TIER was numeric 0–4 (FREE/BASIC/STANDARD/PREMIUM/ULTRA). The
//     backend's tiers are the names routingapi.validTierNames validates —
//     Cache, Local, Auto, Cloud, Haiku, Sonnet, Opus, GPT-4o.
//   - Its RouterOptionsV2 carried `disabledTiers`. "The panel sends
//     disabled_tiers, the endpoint takes enabled_tiers" is precisely the
//     defect P1-33 fixed; PUT /api/v1/routing/config now 400s on that key.
//   - Its ProviderHealth shared a NAME with the Routing panel's and disagreed
//     on the fields (`state: CircuitState` vs `status: healthy|degraded|down`).
//
// The routing types that are real live next to the code that uses them and are
// shaped like the wire: apps/desktop/src/features/settings/routing-settings.tsx.
// The shared half is the generated OpenAPI types at the bottom of this file.

// ─── Sanitization & Input Validation (W7) ──────────────────────────────────
export {
  sanitizeTextInput,
  // FINISH.md P0-1681 — the chat-path filter. Narrower than sanitizeTextInput
  // on purpose; sanitize.ts carries the measurement that says why.
  sanitizeMessageText,
  encodeHtmlEntities,
  stripHtmlTags,
  validateFolderName,
  scanTemplateContent,
  verifyFileSignature,
} from './sanitize';

export type {
  FolderNameValidation,
  TemplateScanResult,
  FileSignatureResult,
} from './sanitize';

// ─── Generated API Types (from OpenAPI spec) ────────────────────────────────
export type * from './generated/api-types';

// ─── Generated wire vocabularies, at RUNTIME (GATE-CONTRACT) ────────────────
//
// api-types.ts above carries every `enum:` in the spec as a UNION TYPE, which
// is all a caller needs to be type-checked — and nothing a caller needs in
// order to RENDER one option per member, because a TypeScript union cannot be
// enumerated at runtime. That gap is why the tier names were hand-written a
// fifth time in the routing panel and the classification markings a third time
// in the reclassify control.
//
// ./generated/enums.ts closes it: the same values, from the same spec, as
// `as const` arrays. It is produced and checked by
// .github/scripts/check-contract-enums.mjs, which also gates the spec those
// values come from against the Go declarations they describe.
export {
  ROUTING_TIER_NAMES,
  STORED_CLASSIFICATIONS,
  CLASSIFICATION_MARKINGS,
  DISCOVERY_SOURCES,
  PROBE_CONTENT_FIELDS,
} from './generated/enums';

export type {
  RoutingTierName,
  StoredClassification,
  ClassificationMarking,
  DiscoverySourceName,
  ProbeContentField,
} from './generated/enums';
