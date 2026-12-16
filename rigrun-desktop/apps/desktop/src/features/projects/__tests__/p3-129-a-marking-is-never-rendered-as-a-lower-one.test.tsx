// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-129 -- a classification marking is never rendered as a LOWER one.
 *
 * WHAT WAS ON SCREEN. `project-card.tsx` looked the floor up in a four-key map
 * (`UNCLASSIFIED, CUI, FOUO, CLASSIFIED`) and, on a miss, fell back to
 * `CLASSIFICATION_COLORS.UNCLASSIFIED`. The server's valid floors are
 * `unclassified, cui, fouo, confidential, secret, top_secret`. So three real
 * floors missed and all three were painted UNCLASSIFIED GREEN, beside a label
 * printing the true word -- a SECRET project colour-marked identically to an
 * UNCLASSIFIED one. Two of the four keys corresponded to no server value.
 *
 * WHY THIS TEST AND NOT A SNAPSHOT. The defect is not "the wrong shade"; it is
 * "a lower marking's shade". The assertions below are therefore about IDENTITY
 * WITH THE UNCLASSIFIED SWATCH and about the recognised-set matching the
 * server's vocabulary -- both survive a palette change, which a snapshot would
 * not.
 *
 * THE SERVER'S LIST IS COPIED HERE ON PURPOSE. It is the sixth hand-maintained
 * copy of this enum in the product (see the P3-158 note in
 * go-server/internal/storage/projects.go). Naming it here means a floor added
 * there and not here fails a test instead of rendering as UNCLASSIFIED.
 */

import { describe, it, expect } from 'vitest';
import { classificationBadge } from '../project-card';

/** go-server/internal/storage/projects.go -> validClassificationFloors. */
const SERVER_FLOORS = [
  'unclassified',
  'cui',
  'fouo',
  'confidential',
  'secret',
  'top_secret',
] as const;

const UNCLASSIFIED = classificationBadge('unclassified').colors;

describe('P3-129 the badge never renders a marking as a lower one', () => {
  it('recognises every floor the server accepts', () => {
    for (const floor of SERVER_FLOORS) {
      expect(classificationBadge(floor).known, floor).toBe(true);
    }
  });

  it('gives no floor above UNCLASSIFIED the UNCLASSIFIED swatch', () => {
    for (const floor of SERVER_FLOORS) {
      if (floor === 'unclassified') continue;
      const { colors } = classificationBadge(floor);
      expect(colors.text, floor).not.toBe(UNCLASSIFIED.text);
      expect(colors.bg, floor).not.toBe(UNCLASSIFIED.bg);
    }
  });

  it('is case-insensitive, including the underscored floor', () => {
    // `TOP_SECRET` is the shape the old map could never have held: it
    // upper-cased the incoming value and had no such key at any casing.
    expect(classificationBadge('TOP_SECRET').known).toBe(true);
    expect(classificationBadge('Secret').colors).toEqual(classificationBadge('secret').colors);
    expect(classificationBadge('  CUI  ').known).toBe(true);
  });

  it('renders an unrecognised floor as UNKNOWN, never as UNCLASSIFIED', () => {
    for (const bogus of ['CLASSIFIED', 'banana', '', '   ', 'top secret']) {
      const { colors, known } = classificationBadge(bogus);
      expect(known, JSON.stringify(bogus)).toBe(false);
      expect(colors.text, JSON.stringify(bogus)).not.toBe(UNCLASSIFIED.text);
      expect(colors.bg, JSON.stringify(bogus)).not.toBe(UNCLASSIFIED.bg);
    }
  });

  it('treats a null or undefined floor as unknown rather than unclassified', () => {
    expect(classificationBadge(null).known).toBe(false);
    expect(classificationBadge(undefined).known).toBe(false);
    expect(classificationBadge(null).colors.text).not.toBe(UNCLASSIFIED.text);
  });
});
