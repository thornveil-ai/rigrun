// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Default classification (P3-147)
//
// Settings → Privacy → Default classification writes this key. Reading it was
// open-coded in exactly ONE conversation-creation path — the New Conversation
// button — and every other path that creates a conversation therefore created
// it UNCLASSIFIED. With the default set to CUI:
//
//   New Conversation      → classification: cui        (correct)
//   Start from Template   → classification: unclassified
//
// and the second is then shareable and exportable with no passphrase, because
// the export gate keys on the marking. That is not a template bug; it is a
// preference that had one reader in a codebase with several writers of the
// thing it governs. One reader, here, so the next creation path cannot be
// written without it — and if the storage key ever moves, it moves once.
// ---------------------------------------------------------------------------

import type { ClassificationLevel } from '@rigrun/shared';

/** The localStorage key Settings → Privacy writes. Must match
 *  STORAGE_KEY_CLASSIFICATION in settings-privacy-tab.tsx. */
export const DEFAULT_CLASSIFICATION_KEY = 'rigrun:privacy:defaultClassification';

/** Classifications the privacy tab offers as a default. Deliberately not the
 *  server's full vocabulary — SECRET and above are not a setting a desktop
 *  preference hands out. */
export const DEFAULT_CLASSIFICATIONS: readonly ClassificationLevel[] = [
  'UNCLASSIFIED',
  'CUI',
  'FOUO',
];

/**
 * Read the user's default classification, or `undefined` when none is set.
 *
 * Returns `undefined` rather than 'UNCLASSIFIED' on purpose. Omitting the field
 * lets the server apply its own default; sending 'UNCLASSIFIED' ASSERTS a
 * marking. Those are not the same request, and the second is the one that
 * launders a marking — the same rule as the omitted X-Classification header in
 * P3-164 and the omitted model in P0-104.
 */
export function readDefaultClassification(): ClassificationLevel | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const stored = localStorage.getItem(DEFAULT_CLASSIFICATION_KEY);
    if (!stored) return undefined;
    return asClassificationLevel(JSON.parse(stored));
  } catch {
    return undefined;
  }
}

/**
 * Narrow an unknown value to a ClassificationLevel, or undefined.
 *
 * The full server vocabulary is accepted here, not just the three the privacy
 * tab offers: a template made from a SECRET conversation carries SECRET, and
 * silently dropping a marking this function does not recognise would create an
 * UNMARKED conversation from marked content — the exact laundering P3-147 is
 * about, arriving through the validator instead of the caller.
 */
export function asClassificationLevel(v: unknown): ClassificationLevel | undefined {
  if (typeof v !== 'string') return undefined;
  const upper = v.trim().toUpperCase().replace(/[ -]/g, '_');
  return (ALL_CLASSIFICATION_LEVELS as readonly string[]).includes(upper)
    ? (upper as ClassificationLevel)
    : undefined;
}

const ALL_CLASSIFICATION_LEVELS: readonly ClassificationLevel[] = [
  'UNCLASSIFIED',
  'CUI',
  'FOUO',
  'SECRET',
  'TOP_SECRET',
];

/**
 * The `classification` field for a create-conversation request: the explicit
 * one when there is one, otherwise the account default, otherwise nothing.
 *
 * `explicit` wins because a template that was made from a CUI conversation
 * carries CUI, and a marking that travelled with the content is a stronger
 * statement than a preference.
 */
export function classificationForNewConversation(
  explicit?: string | null,
): { classification: ClassificationLevel } | Record<string, never> {
  const chosen = asClassificationLevel(explicit) ?? readDefaultClassification();
  return chosen ? { classification: chosen } : {};
}
