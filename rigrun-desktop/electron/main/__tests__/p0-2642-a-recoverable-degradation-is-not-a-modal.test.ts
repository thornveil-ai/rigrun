// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2642 -- the second half.
//
// 67A captured one screenshot of one packaged launch holding both of these at
// once: a native modal saying "Rolling Memory features will not work", and,
// behind it, an in-app banner saying "your conversations, memory and search are
// unaffected". The banner was the true one -- the server answered /health,
// /api/v1/folders and /api/v1/models/local 200 through the whole episode.
//
// The sentence was repaired (backend-port.ts, `held-by-other`), and that closed
// the contradiction. It did not close the row, whose acceptance is TWO clauses:
// the surfaces agree, AND a degradation the product recovers from is not raised
// as a modal. After the repair they agreed by saying the same thing twice, the
// second time in a window a first-time user has to dismiss.
//
// So the dialog is now reserved for the failures the banner cannot report:
// `explicit-busy` and `invalid-env` both mean the operator set
// RIGRUN_ROLLING_MEMORY_PORT and was silently overruled, and
// rolling-memory-degraded-banner.tsx reads the server's RESOLVED state and
// knows nothing about what was asked for.
//
// WHAT THE SECOND TEST HERE CANNOT SEE. It reads backend-process.ts as text,
// so it proves the raise is written inside the guard -- a NAME, not a
// behaviour. It would not catch the guard being made vacuous (`if (true &&
// ...)`), and it would not catch a second raise site added elsewhere. The first
// test is the behavioural half; the predicate is where the decision lives.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { aliasFailureNeedsDialog, isAliasUsable } from '../backend-port';
import type { AliasResolution } from '../backend-port';

describe('P0-2642 the alias notice interrupts only where the banner is mute', () => {
  it('does not raise a dialog when something else holds the default port', () => {
    const r: AliasResolution = { outcome: 'held-by-other', port: 8096 };
    expect(isAliasUsable(r)).toBe(false);
    expect(aliasFailureNeedsDialog(r)).toBe(false);
  });

  it('raises a dialog when the operator pinned a port and it is held', () => {
    expect(aliasFailureNeedsDialog({ outcome: 'explicit-busy', port: 9999 })).toBe(true);
  });

  it('raises a dialog when the operator pinned something that is not a port', () => {
    expect(aliasFailureNeedsDialog({ outcome: 'invalid-env', raw: 'not-a-port' })).toBe(true);
  });

  it('never raises a dialog when the alias bound', () => {
    expect(aliasFailureNeedsDialog({ outcome: 'default', port: 8096 })).toBe(false);
    expect(aliasFailureNeedsDialog({ outcome: 'explicit', port: 9100 })).toBe(false);
  });

  it('the only alias raise site in backend-process.ts sits inside the guard', () => {
    const src = readFileSync(join(__dirname, '..', 'backend-process.ts'), 'utf8');
    const title = "title: 'RigRun \u2014 Rolling Memory port unavailable',";
    expect(src.split(title).length - 1).toBe(1);

    const guard = 'if (aliasFailureNeedsDialog(aliasResolution)) {';
    const g = src.indexOf(guard);
    const t = src.indexOf(title);
    expect(g).toBeGreaterThan(-1);
    expect(t).toBeGreaterThan(g);

    // ...and the guard's block has not closed before the raise.
    const between = src.slice(g + guard.length, t);
    let depth = 1;
    for (const ch of between) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
    }
    expect(depth).toBeGreaterThan(0);
  });
});
