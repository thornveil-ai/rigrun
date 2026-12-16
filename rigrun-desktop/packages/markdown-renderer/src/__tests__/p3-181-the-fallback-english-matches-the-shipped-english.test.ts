// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-181 -- the fallback English and the shipped English are claimed
 * to agree word for word, and nothing checked.
 *
 * `citation-strings.ts` carries a comment: "Copied from
 * apps/desktop/src/locales/en/chat.json:222-224 so the two agree word for
 * word." Its reasoning is right -- a fallback that says something DIFFERENT
 * from the shipped English would make "did i18next initialise?" visible to the
 * reader, which is the opposite of the point. But the two files are maintained
 * independently, so the comment is a claim about the future of a file it does
 * not control. **A comment is not a mechanism.**
 *
 * WHY THIS TEST MAY CROSS THE LAYER AND THE SHIPPED PACKAGE MAY NOT. P3-181
 * exists so `markdown-renderer` renders without the consuming app, which means
 * the shipped code must never import from apps/desktop. A test is not shipped.
 * It is the one place the two sides can be compared, which is where the
 * comparison belongs -- and the reason the duplication is acceptable at all.
 *
 * If this fails, the two have drifted. Decide which wording is right and
 * change BOTH; do not edit this test to agree with whichever you touched last.
 */

import { describe, it, expect } from 'vitest';

import { CITATION_FALLBACKS } from '../citation-strings';
import enChat from '../../../../apps/desktop/src/locales/en/chat.json';

const shipped = enChat as Record<string, string>;

describe('P3-181 the package fallback English matches the shipped English', () => {
  it('every fallback key exists in the app locale', () => {
    for (const key of Object.keys(CITATION_FALLBACKS)) {
      expect(
        Object.prototype.hasOwnProperty.call(shipped, key),
        `${key} is a fallback in citation-strings.ts but no longer exists in ` +
          'en/chat.json, so the app can never override it and every user sees ' +
          'the package English regardless of language',
      ).toBe(true);
    }
  });

  it('every fallback string is byte-identical to the shipped one', () => {
    for (const [key, fallback] of Object.entries(CITATION_FALLBACKS)) {
      expect(fallback, `${key} has drifted from en/chat.json`).toBe(shipped[key]);
    }
  });

  // The control. If the fixture stopped resolving -- a moved locale file, a
  // JSON import returning {} -- both assertions above would pass vacuously for
  // an empty table. This fails in that case and is the reason they can be
  // believed.
  it('the fixture actually loaded, so the assertions above are not vacuous', () => {
    expect(Object.keys(CITATION_FALLBACKS).length).toBeGreaterThan(0);
    expect(Object.keys(shipped).length).toBeGreaterThan(100);
    expect(shipped['citation.unresolvedText']).toBeTruthy();
  });
});
