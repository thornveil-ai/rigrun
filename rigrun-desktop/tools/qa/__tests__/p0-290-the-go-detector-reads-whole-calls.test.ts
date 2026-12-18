// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-290 — the i18n gate's Go detector, given the shapes it used to
 * miss.
 *
 * THE ROW, AND THE CORRECTION IT NEEDED
 * -------------------------------------
 * The row says "1278 is an undercount". 1278 is the CEILING; the number that
 * was an undercount is the MEASURED TOTAL, which stood at 1245 when this was
 * written. Both halves of the row are still true and the distinction matters,
 * because it is the gap between them — 33 units of unnoticed headroom — that
 * had quietly stopped the ceiling from gating anything.
 *
 * The defect itself is real and was reported by the gate's own author (48A) at
 * the constant it had just raised: the three call rules were written per LINE,
 * and Go's formatter puts a long call's arguments on their own lines. So the
 * LONGEST and most user-facing messages in the tree were exactly the ones the
 * rule could not see.
 *
 * Fixing it moved the measured total 1245 -> 1266: +21 sentences across nine
 * files, four of which had never appeared in the census at all. No file's count
 * went down. The ceiling did not need raising.
 *
 * WHAT IS PINNED HERE
 * -------------------
 * The real detector, not a replica — `goCallMessages` is the function
 * `scripts/i18n-gate.mjs` calls. spec-gate's own header states the reason: "a
 * gate that reimplements the thing it is checking agrees with itself and not
 * with reality".
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { goCallMessages, goIsSentence } from '../../../scripts/lib/go-messages.mjs';
import { stripGoComments } from '../../../scripts/lib/go-source.mjs';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURE = path.join(ROOT, 'tools', 'qa', 'fixtures', 'p0-290-multiline-writeerror.go.txt');

const messages = () => {
  const raw = fs.readFileSync(FIXTURE, 'utf8').split('\r\n').join('\n');
  return goCallMessages(stripGoComments(raw)).map((m) => m.text);
};

describe('P0-290 — the Go detector reads whole calls', () => {
  it('the fixture still carries every shape, so a green run is not an empty one', () => {
    // THE MUTATION-APPLIED CHECK. Without it, a fixture that lost its content
    // would make every expectation below pass by measuring nothing.
    const raw = fs.readFileSync(FIXTURE, 'utf8');
    expect(raw).toContain('writeError');
    expect(raw).toContain('fmt.Sprintf');
    expect(raw.split('writeError').length - 1).toBeGreaterThanOrEqual(7);
  });

  it('sees a message on the SAME line as the call — the only shape it ever saw', () => {
    expect(messages()).toContain('the request body was not valid JSON');
  });

  it('sees a message WRAPPED onto the next line', () => {
    // Revert the detector to `goLiteralsOn(line)` and this is invisible. It is
    // P0-260's entropy refusal, and six of those were the reason the row exists.
    expect(messages()).toContain(
      'the system entropy source failed, so no conversation identifier could be minted; nothing was imported',
    );
  });

  it('counts a `+`-concatenated message ONCE, joined, not once per fragment', () => {
    const found = messages();
    expect(found).toContain('no parseable source files under  (set  or pass ?root=<path>)');
    // The fragments must NOT appear as messages of their own. Counting them
    // separately is how a correction turns an undercount into an overcount.
    expect(found).not.toContain('no parseable source files under ');
    expect(found).not.toContain(' (set ');
  });

  it('reads through a nested call rather than stopping at its closing paren', () => {
    expect(
      messages().some((m) => m.startsWith('Cloud transcription is unavailable for %s content')),
    ).toBe(true);
  });

  it('keeps a title and a detail as TWO messages — grouping is per argument', () => {
    const found = messages();
    expect(found).toContain('The build could not be started');
    expect(found).toContain('The server could not generate a secure identifier for it.');
  });

  it('is not ended early by a parenthesis inside a string literal', () => {
    expect(messages()).toContain('the closing bracket ) is missing from the filter expression');
  });

  it('does not count a route, a URN, or a commented-out call', () => {
    const found = messages();
    expect(found).not.toContain('/v1/chat/completions');
    expect(found).not.toContain('urn:rigrun:error:server:entropy');
    // P0-284's class, inside this gate: the fixture's last function holds
    // `s.writeError(w, 500, "this is prose, not a call")` in a comment.
    expect(found).not.toContain('this is prose, not a call');
  });

  it('does not read a func DECLARATION as a call site', () => {
    // `func (s *Server) writeError(w http.ResponseWriter, status int, message
    // string)` — reading that parameter list as an argument list yields
    // `message string`, which is two words and would pass goIsSentence.
    expect(goIsSentence('message string')).toBe(true);
    expect(messages()).not.toContain('message string');
  });

  it('the whole fixture yields exactly the seven messages it advertises', () => {
    // A count, so a future change that starts finding MORE has to say why --
    // and it earned its keep immediately: it was written as 8 and the run said
    // 7, because shape 7 contributes a route and a URN and no message at all.
    expect(messages()).toHaveLength(7);
  });
});
