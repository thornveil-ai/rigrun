// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import * as shared from '../index';

// P1-40. packages/shared/src/routing.ts defined a camelCase RouterOptionsV2,
// eleven zod schemas and numeric TIER constants, re-exported all 26 symbols
// through the barrel, and was imported by nothing — not the Routing panel it
// was evidently written for, not a test, not another package. The same
// built-but-never-joined shape as TruncateForContext.
//
// It was deleted rather than wired in, and this test is the guard on that
// decision rather than on the deletion itself. Asserting "the file is gone"
// alone would be circular; what matters is that a SECOND routing domain model
// does not reappear in the shared package disagreeing with the server, because
// that is what made the original harmful rather than merely unused:
//
//   - TIER was numeric 0–4 (FREE/BASIC/STANDARD/PREMIUM/ULTRA); the backend
//     validates the names Cache/Local/Auto/Cloud/Haiku/Sonnet/Opus/GPT-4o.
//   - RouterOptionsV2 carried `disabledTiers`; the endpoint takes
//     enabled_tiers and now 400s on disabled_tiers (P1-33).
//   - ProviderHealth collided by name with the Routing panel's and disagreed
//     on the fields.
//
// Anyone re-adding those names to @rigrun/shared has to come here and say why.

const SHARED_SRC = path.resolve(__dirname, '..');

/** Symbols the deleted module exported. None had a caller. */
const DELETED_ROUTING_EXPORTS = [
  'TIER',
  'TIER_NAMES',
  'TIER_COLORS',
  'isTier',
  'isRoutingDecision',
  'isRoutingExplanation',
  'isProviderHealth',
  'isAnalyticsSummary',
  'isModelCapabilities',
  'isQueryMetadata',
  'isRouterOptions',
  'tierName',
  'tierColor',
  'formatCostCents',
  'formatLatency',
] as const;

describe('P1-40: the shared package carries one routing model, not two', () => {
  it('does not re-export the hand-written routing runtime symbols', () => {
    const stillExported = DELETED_ROUTING_EXPORTS.filter((name) => name in shared);

    expect(
      stillExported,
      `@rigrun/shared re-exports ${stillExported.join(', ')}. These came from a parallel ` +
        'routing model that no caller ever imported and that contradicted the wire contract ' +
        '(numeric tiers, disabledTiers, a colliding ProviderHealth). The routing types the app ' +
        'uses live in apps/desktop/src/features/settings/routing-settings.tsx; the shared ones ' +
        'are generated from openapi.yaml.',
    ).toEqual([]);
  });

  it('has no routing.ts module in packages/shared/src', () => {
    expect(
      existsSync(path.join(SHARED_SRC, 'routing.ts')),
      'packages/shared/src/routing.ts is back. If a shared routing model is genuinely needed, ' +
        'generate it from openapi.yaml so it cannot drift from the handler, and give it a caller ' +
        'in the same change.',
    ).toBe(false);
  });

  it('does not advertise a ./routing subpath that resolves to nothing', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(SHARED_SRC, '..', 'package.json'), 'utf8'),
    ) as { exports?: Record<string, string> };

    expect(Object.keys(pkg.exports ?? {})).not.toContain('./routing');
  });

  it('still exports the shared surface that does have callers', () => {
    // The deletion has to be surgical: classification and sanitize are
    // imported from @rigrun/shared in seventeen files.
    for (const name of [
      'classificationRank',
      'isCloudAllowed',
      'sanitizeTextInput',
      'validateFolderName',
      'verifyFileSignature',
    ]) {
      expect(shared, `@rigrun/shared no longer exports ${name}`).toHaveProperty(name);
    }
  });
});
