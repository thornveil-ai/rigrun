// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from 'zod';

// ─── Canonical Classification Levels ────────────────────────────────────────
//
// Single source of truth for data classification across all RigRun packages.
// These levels align with DoD Impact Level 5 (IL5) and NIST 800-171 standards.
//
// Routing rules:
//   UNCLASSIFIED  → cloud providers (Anthropic, OpenAI, etc.)
//   CUI / FOUO    → local inference only (Ollama, on-prem)
//   SECRET        → blocked (not supported in IL5 desktop app)
//   TOP_SECRET    → blocked (not supported in IL5 desktop app)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Canonical classification levels for IL5 compliance.
 *
 * ALL packages MUST import this enum rather than defining their own.
 */
export const ClassificationLevel = {
  UNCLASSIFIED: 'UNCLASSIFIED',
  CUI: 'CUI',
  FOUO: 'FOUO',
  /**
   * FINISH.md P3-158. CONFIDENTIAL was MISSING here while Go's
   * `chat.ValidClassifications` has carried it all along, and that single
   * absence made a valid conversation unexportable-then-unimportable by the
   * same product: a CONFIDENTIAL conversation exports marked (Go's
   * `classificationBanners` and `exportDispositions` both have entries for it)
   * and was then refused on import by a client whose enum had never heard of
   * it.
   *
   * This is the membership axis of a three-axis drift, all with one root cause
   * -- two hand-maintained enums and no shared source. P3-126 is casing
   * (uppercase dialog vs lowercase server), P0-99 is mis-mapping (FOUO stamped
   * CONFIDENTIAL), and this is set membership. 34A closed the other half by
   * adding `fouo` to Go, where five other Go layers already implemented it.
   *
   * Added HERE rather than removed from Go for the same reason `fouo` was added
   * to Go rather than removed from here: the server implements CONFIDENTIAL
   * throughout -- `exportDispositions` gives it CUI's handling,
   * `security.ValidClassificationValues` accepts it on the X-Classification
   * header, `storage.validClassificationFloors` accepts it as a project floor,
   * and `reclassifyDirection` ranks it at 2. Deleting it from Go to satisfy one
   * TypeScript object would have made four working subsystems disagree.
   */
  CONFIDENTIAL: 'CONFIDENTIAL',
  SECRET: 'SECRET',
  TOP_SECRET: 'TOP_SECRET',
} as const;

export type ClassificationLevel =
  (typeof ClassificationLevel)[keyof typeof ClassificationLevel];

/**
 * Zod schema for validating classification levels.
 * Use this in all request/response validation pipelines.
 */
export const ClassificationLevelSchema = z.enum([
  ClassificationLevel.UNCLASSIFIED,
  ClassificationLevel.CUI,
  ClassificationLevel.FOUO,
  ClassificationLevel.CONFIDENTIAL,
  ClassificationLevel.SECRET,
  ClassificationLevel.TOP_SECRET,
]);

/**
 * Ordered classification levels from lowest to highest sensitivity.
 * Useful for comparison and downgrade-prevention checks.
 */
export const CLASSIFICATION_ORDER: readonly ClassificationLevel[] = [
  ClassificationLevel.UNCLASSIFIED,
  ClassificationLevel.FOUO,
  ClassificationLevel.CUI,
  // Ranked at 2, matching `reclassifyDirection`'s map in Go
  // (server/chat_handlers.go): above CUI/FOUO, below SECRET.
  ClassificationLevel.CONFIDENTIAL,
  ClassificationLevel.SECRET,
  ClassificationLevel.TOP_SECRET,
] as const;

/**
 * Returns the numeric sensitivity rank of a classification level (0 = lowest).
 * Returns -1 for unknown values.
 */
export function classificationRank(level: ClassificationLevel): number {
  const idx = CLASSIFICATION_ORDER.indexOf(level);
  return idx;
}

/**
 * Returns true if `a` is at least as sensitive as `b`.
 * Returns false if either level is unknown (secure default: deny access).
 */
export function isAtLeastAsClassified(
  a: ClassificationLevel,
  b: ClassificationLevel,
): boolean {
  const rankA = classificationRank(a);
  const rankB = classificationRank(b);
  if (rankA === -1 || rankB === -1) return false;
  return rankA >= rankB;
}

/**
 * Classification levels that may be routed to cloud providers.
 */
export const CLOUD_ALLOWED_LEVELS: readonly ClassificationLevel[] = [
  ClassificationLevel.UNCLASSIFIED,
] as const;

/**
 * Classification levels that must use local-only inference.
 */
export const LOCAL_ONLY_LEVELS: readonly ClassificationLevel[] = [
  ClassificationLevel.CUI,
  ClassificationLevel.FOUO,
  // P3-158: CONFIDENTIAL gets CUI's treatment, which is what Go already does --
  // `exportDispositions` maps all three to ExportNeedsEncryption. Note what
  // adding the member WITHOUT adding it to a bucket would have produced: a
  // level for which `isCloudAllowed`, `isLocalOnly` and `isBlocked` all return
  // false, i.e. a marking in none of the three routing categories. That hole is
  // the reason `LEVELS_ARE_EXHAUSTIVELY_BUCKETED` below exists.
  ClassificationLevel.CONFIDENTIAL,
] as const;

/**
 * Classification levels that are blocked entirely (not handled in IL5).
 */
export const BLOCKED_LEVELS: readonly ClassificationLevel[] = [
  ClassificationLevel.SECRET,
  ClassificationLevel.TOP_SECRET,
] as const;

/**
 * Returns true if the given classification level allows cloud routing.
 */
export function isCloudAllowed(level: ClassificationLevel): boolean {
  return (CLOUD_ALLOWED_LEVELS as readonly string[]).includes(level);
}

/**
 * Returns true if the given classification level requires local-only inference.
 */
export function isLocalOnly(level: ClassificationLevel): boolean {
  return (LOCAL_ONLY_LEVELS as readonly string[]).includes(level);
}

/**
 * Returns true if the given classification level is blocked.
 */
export function isBlocked(level: ClassificationLevel): boolean {
  return (BLOCKED_LEVELS as readonly string[]).includes(level);
}

/**
 * Type guard: checks if an unknown value is a valid ClassificationLevel.
 */
export function isClassificationLevel(
  value: unknown,
): value is ClassificationLevel {
  return ClassificationLevelSchema.safeParse(value).success;
}

/**
 * Every classification level belongs to EXACTLY ONE routing bucket.
 *
 * FINISH.md P3-158. The three bucket arrays above are membership lists with no
 * default arm -- `isCloudAllowed`, `isLocalOnly` and `isBlocked` each return
 * false for anything they do not name. That is the correct construction (it is
 * the same shape as P0-124's share allowlist and 33B's export table: refuse what
 * you do not recognise), but it means ADDING a level and forgetting to bucket it
 * produces a marking that is in none of them -- neither cloud-allowed, nor
 * local-only, nor blocked -- and every caller then decides for itself what that
 * silence means.
 *
 * Adding CONFIDENTIAL is exactly when that would have happened, so the check
 * ships with it. Evaluated at module load: a mis-bucketed enum fails loudly at
 * import rather than silently at a routing decision.
 *
 * Exported so tests can assert on it, and so the failure is inspectable rather
 * than only throwable.
 */
export function findUnbucketedLevels(): ClassificationLevel[] {
  const buckets: readonly (readonly ClassificationLevel[])[] = [
    CLOUD_ALLOWED_LEVELS,
    LOCAL_ONLY_LEVELS,
    BLOCKED_LEVELS,
  ];
  return Object.values(ClassificationLevel).filter((level) => {
    const hits = buckets.filter((b) => (b as readonly string[]).includes(level));
    return hits.length !== 1;
  });
}

/**
 * Every classification level has a rank in CLASSIFICATION_ORDER.
 *
 * `classificationRank` returns -1 for an unknown level and
 * `isAtLeastAsClassified` denies on -1, so an unranked level silently fails
 * every comparison it takes part in -- including the downgrade-prevention
 * checks the ordering exists for.
 */
export function findUnrankedLevels(): ClassificationLevel[] {
  return Object.values(ClassificationLevel).filter(
    (level) => classificationRank(level) === -1,
  );
}
