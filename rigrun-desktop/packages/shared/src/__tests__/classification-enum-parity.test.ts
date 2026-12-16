// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-158 — "One generated classification enum, both languages."
 *
 * The row's root cause is two HAND-MAINTAINED enums with no shared source, and
 * its acceptance is that the enum should be GENERATED, not diffed. Wave 36's
 * contract gate landed that generation:
 * `packages/shared/src/generated/enums.ts` produces `STORED_CLASSIFICATIONS`
 * from `go-server/openapi.yaml`, and `.github/scripts/check-contract-enums.mjs`
 * gates that spec against Go's `chat.ValidClassifications`.
 *
 * `ClassificationLevel` in ./classification.ts is still hand-written, because it
 * is the UPPERCASE client-side vocabulary and carries routing buckets the
 * generated list knows nothing about. This file is what stops it drifting again:
 * it makes the hand-written enum a CONSUMER of the generated one by asserting
 * their membership is identical modulo case. The divergence P3-158 describes --
 * Go having `confidential` and TypeScript not -- now fails here rather than
 * being discovered when a user's export refuses to re-import.
 */

import { describe, it, expect } from 'vitest';
import { STORED_CLASSIFICATIONS } from '../generated/enums';
import {
  ClassificationLevel,
  findUnbucketedLevels,
  findUnrankedLevels,
} from '../classification';

describe('classification enum parity with the generated contract', () => {
  it('has exactly the members the generated (Go-derived) list has', () => {
    const generated = [...STORED_CLASSIFICATIONS].map((c) => c.toUpperCase()).sort();
    const handWritten = Object.values(ClassificationLevel).map(String).sort();

    // A membership difference in EITHER direction is the defect. Go having a
    // level TypeScript lacks makes a valid conversation unexportable-then-
    // unimportable (that was `confidential`); TypeScript having one Go lacks
    // makes the client offer a level the server rejects (that was `fouo`,
    // fixed by 34A).
    expect(handWritten).toEqual(generated);
  });

  it('gives every member a routing bucket', () => {
    // CLOUD_ALLOWED / LOCAL_ONLY / BLOCKED are membership lists with no default
    // arm, so a member in none of them is neither permitted nor refused -- each
    // caller decides what the silence means. Adding CONFIDENTIAL is exactly
    // when that would have happened.
    expect(findUnbucketedLevels()).toEqual([]);
  });

  it('gives every member a rank', () => {
    // classificationRank returns -1 for an unknown level and
    // isAtLeastAsClassified denies on -1, so an unranked level silently fails
    // every downgrade-prevention comparison the ordering exists to perform.
    expect(findUnrankedLevels()).toEqual([]);
  });
});
