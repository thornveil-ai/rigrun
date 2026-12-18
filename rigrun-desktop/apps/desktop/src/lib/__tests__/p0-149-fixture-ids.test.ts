// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-149 -- a test fixture the product would reject.
// ---------------------------------------------------------------------------
//
// e2e/helpers/seed.ts declares itself copied from a running backend: "SHAPES
// ARE COPIED FROM THE RUNNING BACKEND, NOT INVENTED." The shapes were. The IDS
// were invented, and in a form the backend cannot produce and the app refuses:
// `conv_seed_aaaaaaaaaaaa`, against a guard that accepts a UUID or
// `conv_` + exactly sixteen hex characters. tools/qa/stub-backend.mjs had the
// same defect (`conv_stub_backend`).
//
// WHAT THAT COST, WHICH IS NOT "A FAILING TEST"
//
// sanitizeConversationIdForAPI() throws on the line ABOVE the fetch inside
// recordExport(). So every id-bearing action driven against a seeded
// conversation -- export, and share, which validates the same way -- died
// inside the client with NO REQUEST ON THE WIRE and no file written. That is
// indistinguishable from the feature being dead, and it was very nearly written
// up as "export is silently dead outside the Electron shell". It is not: given
// an id of the right shape the same click posts /export/record and downloads a
// file, proven live in Chromium under `next dev`.
//
// WHY A TEST AND NOT JUST A CORRECTED CONSTANT
//
// Because the next fixture will be invented too. Nothing else in the repository
// runs a fixture id through the product's own guard, so the rule existed only
// in a regex that fixtures never met. This is the meeting.
//
// It reads the QA stub as TEXT rather than importing it: stub-backend.mjs binds
// a socket at import time, and a test that starts a server to look at a string
// is a test that can fail because a port is busy.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { validateConversationId } from '@/lib/classification-guard';
// Type-only imports are erased, and seed.ts has no runtime import other than
// `import type { Page, Route } from '@playwright/test'` -- so this is safe to
// pull into the unit lane and does not drag Playwright in.
import { CONV_A, CONV_B } from '../../../e2e/helpers/seed';

/** apps/desktop/src/lib/__tests__ -> rigrun-desktop. */
const DESKTOP_ROOT = path.resolve(__dirname, '../../../../..');

describe('P0-149: every fixture conversation id is one the product accepts', () => {
  it('the e2e seed ids pass the app own guard', () => {
    for (const [name, id] of [['CONV_A', CONV_A], ['CONV_B', CONV_B]] as const) {
      expect(
        validateConversationId(id),
        `${name} is "${id}", which validateConversationId() rejects. ` +
          'Every export and share driven against this fixture will throw inside ' +
          'the client before any request is made, which looks exactly like the ' +
          'feature being dead. Use conv_ + 16 hex, the shape go-server mints.',
      ).toBe(true);
    }
  });

  it('the QA stub backend conversation id passes it too', () => {
    const src = readFileSync(
      path.join(DESKTOP_ROOT, 'tools/qa/stub-backend.mjs'),
      'utf8',
    );
    const m = src.match(/^\s*id:\s*'([^']+)',/m);
    expect(m, 'could not find the stub conversation id -- did the fixture move?').not.toBeNull();
    expect(
      validateConversationId(m![1]),
      `the stub backend serves id "${m![1]}", which the app refuses`,
    ).toBe(true);
  });

  it('rejects the ids this defect was made of, so the guard is doing work', () => {
    // A test that only asserts the corrected constants would also pass if
    // validateConversationId were changed to `return true`, which is the other
    // way this row could be closed and the wrong one -- the guard is the
    // path-traversal defence (SIDE-H04).
    expect(validateConversationId('conv_seed_aaaaaaaaaaaa')).toBe(false);
    expect(validateConversationId('conv_stub_backend')).toBe(false);
    expect(validateConversationId('demo-conv-1')).toBe(false);
  });
});
