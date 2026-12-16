// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GENERATED FILE -- DO NOT EDIT.
//
// Regenerate:  node .github/scripts/check-contract-enums.mjs --write
// Source:      go-server/openapi.yaml
//
// packages/shared/src/generated/api-types.ts already carries these as UNION
// TYPES. This file carries the same values at RUNTIME, because a TypeScript
// union cannot be enumerated and a control that renders one option per member
// needs an array. Hand-writing that array is how this repository ended up with
// four copies of the tier names and three of the classification markings.

/**
 * router tier names, as they travel on the wire.
 *
 * Generated from go-server/openapi.yaml (RoutingConfig.enabled_tiers), which
 * .github/scripts/check-contract-enums.mjs gates against router.Tier.String().
 */
export const ROUTING_TIER_NAMES = [
  "Cache",
  "Local",
  "Auto",
  "Cloud",
  "Haiku",
  "Sonnet",
  "Opus",
  "GPT-4o",
] as const;

export type RoutingTierName = (typeof ROUTING_TIER_NAMES)[number];

/**
 * classification markings in the lowercase form the conversation store persists.
 *
 * Generated from go-server/openapi.yaml (UpdateConversationRequest.classification), which
 * .github/scripts/check-contract-enums.mjs gates against chat.ValidClassifications.
 */
export const STORED_CLASSIFICATIONS = [
  "unclassified",
  "cui",
  "fouo",
  "confidential",
  "secret",
  "top_secret",
] as const;

export type StoredClassification = (typeof STORED_CLASSIFICATIONS)[number];

/**
 * the same markings in the uppercase form the routing and auth APIs speak.
 *
 * Generated from go-server/openapi.yaml (RoutingDecisionRequest.classification), which
 * .github/scripts/check-contract-enums.mjs gates against routingapi.ValidClassificationLevels.
 */
export const CLASSIFICATION_MARKINGS = [
  "UNCLASSIFIED",
  "CUI",
  "FOUO",
  "CONFIDENTIAL",
  "SECRET",
  "TOP_SECRET",
] as const;

export type ClassificationMarking = (typeof CLASSIFICATION_MARKINGS)[number];

/**
 * where a discovered inference endpoint came from.
 *
 * Generated from go-server/openapi.yaml (DiscoverySource), which
 * .github/scripts/check-contract-enums.mjs gates against discovery.Source consts.
 */
export const DISCOVERY_SOURCES = [
  "local",
  "tailscale",
  "lan",
  "cloud",
  "configured",
] as const;

export type DiscoverySourceName = (typeof DISCOVERY_SOURCES)[number];

/**
 * which completion field carried the probe answer.
 *
 * Generated from go-server/openapi.yaml (ProbedModel.content_field), which
 * .github/scripts/check-contract-enums.mjs gates against discovery.ContentField consts.
 */
export const PROBE_CONTENT_FIELDS = [
  "content",
  "reasoning",
  "none",
] as const;

export type ProbeContentField = (typeof PROBE_CONTENT_FIELDS)[number];
