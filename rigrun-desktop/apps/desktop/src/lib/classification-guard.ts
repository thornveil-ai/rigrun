// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// classification-guard
//
// Shared classification-level security utilities for export and share flows.
// Enforces IL5 policy: CUI requires encryption on export, SECRET+ blocks
// export entirely, and sharing of CUI+ content is always blocked.
//
// W5-ExportShare: SIDE-C01, SIDE-C02, CHAT-C02
// ---------------------------------------------------------------------------

// VAL-C01 FIX: Import canonical ClassificationLevel from @rigrun/shared.
import {
  type ClassificationLevel,
  ClassificationLevel as CL,
} from '@rigrun/shared';

// Backward compat alias so existing consumers keep working.
type Classification = ClassificationLevel;

// ---------------------------------------------------------------------------
// Classification ordering (lower = less restrictive)
// Uses the canonical classificationRank from @rigrun/shared.
// ---------------------------------------------------------------------------

// FINISH.md P3-158. Adding CONFIDENTIAL to the shared enum broke this map's
// compile, which is the whole argument for typing it as
// `Record<ClassificationLevel, number>` rather than a plain object: a rank table
// keyed by a partial enum is how a level ends up unranked, and an unranked level
// scores `undefined` in every comparison below.
//
// CONFIDENTIAL ranks between CUI and SECRET, matching Go's `reclassifyDirection`
// map (server/chat_handlers.go). Note this table's own ordering already differs
// from Go's in one place -- Go gives FOUO and CUI the SAME rank (1), because
// FOUO is CUI Basic under a legacy name, while this map ranks FOUO below CUI.
// That divergence is pre-existing, is not a membership defect, and is left
// alone rather than changed silently in a row about membership: flagged for the
// contract gate.
const CLASSIFICATION_RANK: Record<ClassificationLevel, number> = {
  [CL.UNCLASSIFIED]: 0,
  [CL.FOUO]: 1,
  [CL.CUI]: 2,
  [CL.CONFIDENTIAL]: 3,
  [CL.SECRET]: 4,
  [CL.TOP_SECRET]: 5,
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ClassificationCheckResult {
  allowed: boolean;
  requiresEncryption: boolean;
  reason?: string;
}

export type UserRole = 'admin' | 'user' | 'viewer';

export interface UserPermissions {
  role: UserRole;
  userId: string;
  clearance?: string;
}

// ---------------------------------------------------------------------------
// Export classification check
// ---------------------------------------------------------------------------

/**
 * Check whether an export operation is permitted given the conversation's
 * classification level.
 *
 * Policy:
 * - UNCLASSIFIED: export allowed, no encryption required
 * - CUI: export allowed, encryption REQUIRED (passphrase must be provided)
 * - CONFIDENTIAL: export allowed, encryption REQUIRED
 * - SECRET / TOP_SECRET: export BLOCKED entirely
 */
export function classificationCheckForExport(
  classification: Classification,
): ClassificationCheckResult {
  // BUG FIX (BUG #2): Normalize classification to uppercase before lookup.
  // The Go backend returns lowercase values (e.g. "unclassified") while
  // CLASSIFICATION_RANK keys are uppercase (e.g. "UNCLASSIFIED"). Without
  // normalization, the lookup misses and falls through to the TOP_SECRET
  // default, incorrectly blocking UNCLASSIFIED content from export.
  const normalized = (classification?.toUpperCase() ?? '') as ClassificationLevel;
  // Default to highest rank (TOP_SECRET = 4) for genuinely unknown classification
  // values. Defense in depth: treat unknown as most restrictive.
  const rank = CLASSIFICATION_RANK[normalized] ?? CLASSIFICATION_RANK[CL.TOP_SECRET];

  if (rank >= CLASSIFICATION_RANK[CL.SECRET]) {
    console.warn(
      `[AUDIT] Export blocked: classification level "${normalized}" (raw: "${classification}") does not permit export.`,
    );
    return {
      allowed: false,
      requiresEncryption: false,
      reason: `Export is not permitted for ${normalized} content. Classification level: ${normalized}`,
    };
  }

  if (rank >= CLASSIFICATION_RANK[CL.CUI]) {
    return {
      allowed: true,
      requiresEncryption: true,
      reason: `${normalized} content requires encryption for export. A passphrase is mandatory.`,
    };
  }

  return {
    allowed: true,
    requiresEncryption: false,
  };
}

// ---------------------------------------------------------------------------
// Share classification check
// ---------------------------------------------------------------------------

/**
 * Check whether a share operation is permitted given the conversation's
 * classification level.
 *
 * Policy:
 * - UNCLASSIFIED: share allowed
 * - CUI and above: share BLOCKED (CUI spillage prevention)
 */
export function classificationCheckForShare(
  classification: Classification,
): ClassificationCheckResult {
  // BUG FIX (BUG #2): Normalize classification to uppercase before lookup.
  // Same case-mismatch issue as classificationCheckForExport — the Go backend
  // sends lowercase classification values that don't match the uppercase keys
  // in CLASSIFICATION_RANK, causing UNCLASSIFIED content to be blocked.
  const normalized = (classification?.toUpperCase() ?? '') as ClassificationLevel;
  // Default to most restrictive rank for genuinely unknown values to prevent CUI spillage.
  const rank = CLASSIFICATION_RANK[normalized] ?? CLASSIFICATION_RANK[CL.TOP_SECRET];

  if (rank >= CLASSIFICATION_RANK[CL.CUI]) {
    console.warn(
      `[AUDIT] Share blocked: classification level "${normalized}" (raw: "${classification}") does not permit sharing. ` +
      `Sharing classified content is prohibited to prevent CUI spillage.`,
    );
    return {
      allowed: false,
      requiresEncryption: false,
      reason: `Cannot share classified content. Classification level: ${normalized}. Sharing CUI or higher content is prohibited.`,
    };
  }

  return {
    allowed: true,
    requiresEncryption: false,
  };
}

// ---------------------------------------------------------------------------
// UUID validation (SIDE-H04)
// ---------------------------------------------------------------------------

// SIDE-H04: Accept any well-formed UUID (v1-v5 and nil), not just v4.
// This prevents false rejections of server-generated UUIDs that may be v1/v5.
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Accept conv_ prefixed hex IDs (e.g. conv_b48192f4ca3c9245) generated by
// the Go backend's conversation store.
const CONV_PREFIX_REGEX = /^conv_[0-9a-f]{16}$/i;

// Share IDs are 32-character hex strings generated by the Go backend.
const SHARE_ID_REGEX = /^[0-9a-f]{32}$/i;

/**
 * Validate that a conversationId is a well-formed UUID or conv_-prefixed ID.
 * Prevents path traversal via crafted IDs injected into API URL paths.
 */
export function validateConversationId(conversationId: string): boolean {
  return UUID_REGEX.test(conversationId) || CONV_PREFIX_REGEX.test(conversationId);
}

/**
 * Validate that a share link ID is a well-formed 32-char hex string.
 */
export function validateShareId(shareId: string): boolean {
  return SHARE_ID_REGEX.test(shareId);
}

/**
 * Sanitize and validate a conversation ID for use in API URLs.
 * Returns the encoded ID or throws if invalid.
 */
export function sanitizeConversationIdForAPI(conversationId: string): string {
  if (!validateConversationId(conversationId)) {
    throw new Error(
      `Invalid conversation ID format: "${conversationId}". Expected UUID or conv_ prefix.`,
    );
  }
  // Defense in depth: always encode even after validation
  return encodeURIComponent(conversationId);
}

/**
 * Sanitize and validate a share link ID for use in API URLs.
 * Returns the encoded ID or throws if invalid.
 */
export function sanitizeShareIdForAPI(shareId: string): string {
  if (!validateShareId(shareId)) {
    throw new Error(
      `Invalid share ID format: "${shareId}". Expected 32-character hex string.`,
    );
  }
  return encodeURIComponent(shareId);
}

// ---------------------------------------------------------------------------
// Client-side password hashing (SIDE-H05) -- REMOVED, P0-108
//
// hashSharePassword() lived here and returned
// SHA-256(SHA-256(conversationId) + password) as hex. createShareLink() put
// that digest in the request body, the server bcrypted it, and
// handlePublicShareView compared the raw X-Share-Password header against it.
// Nothing anywhere else computed the digest, so the only value that opened a
// password-protected link was one the product never displayed and no person
// could type -- verified live, the typed password returned 401 and the digest
// returned 200.
//
// It is deleted rather than left unused so nobody reintroduces it as "the
// hardening that was there before". The stated rationale was preventing
// plaintext transmission "even over TLS", but the salt was a public identifier,
// the hop is loopback, and bcrypt already runs server-side; it hardened nothing
// and broke the feature. The password now travels as typed and is hashed once,
// where the comparison happens.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// RBAC permission checks (SIDE-H01)
// ---------------------------------------------------------------------------

/**
 * Check whether a user has permission to perform an export operation.
 *
 * - admin: can export any conversation
 * - user: can export own conversations only
 * - viewer: cannot export
 */
export function canExport(
  userPermissions: UserPermissions,
  conversationOwnerId?: string,
): boolean {
  switch (userPermissions.role) {
    case 'admin':
      return true;
    case 'user':
      return conversationOwnerId === undefined || conversationOwnerId === userPermissions.userId;
    case 'viewer':
      return false;
    default:
      return false;
  }
}

/**
 * Check whether a user has permission to perform a share operation.
 *
 * - admin: can share any conversation
 * - user: can share own conversations only
 * - viewer: cannot share
 */
export function canShare(
  userPermissions: UserPermissions,
  conversationOwnerId?: string,
): boolean {
  switch (userPermissions.role) {
    case 'admin':
      return true;
    case 'user':
      return conversationOwnerId === undefined || conversationOwnerId === userPermissions.userId;
    case 'viewer':
      return false;
    default:
      return false;
  }
}

/**
 * Check whether a user has permission to delete content.
 *
 * - admin: can delete anything
 * - user: can delete own content only
 * - viewer: cannot delete
 */
export function canDelete(
  userPermissions: UserPermissions,
  contentOwnerId?: string,
): boolean {
  switch (userPermissions.role) {
    case 'admin':
      return true;
    case 'user':
      return contentOwnerId === undefined || contentOwnerId === userPermissions.userId;
    case 'viewer':
      return false;
    default:
      return false;
  }
}

/**
 * Check whether a user can use a conversation as a template.
 *
 * - admin: always
 * - user: own conversations only
 * - viewer: cannot
 */
export function canUseAsTemplate(
  userPermissions: UserPermissions,
  conversationOwnerId?: string,
): boolean {
  switch (userPermissions.role) {
    case 'admin':
      return true;
    case 'user':
      return conversationOwnerId === undefined || conversationOwnerId === userPermissions.userId;
    case 'viewer':
      return false;
    default:
      return false;
  }
}
