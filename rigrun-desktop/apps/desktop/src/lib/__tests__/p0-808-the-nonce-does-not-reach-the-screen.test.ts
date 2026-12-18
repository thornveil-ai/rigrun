// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-808 -- RAW ARTIFACT MARKUP, INCLUDING A NONCE, STREAMS INTO THE
// VISIBLE ANSWER.
//
// 2026-09-15 judgement audit (in git history), shots/006. The chat
// rendered this AS BODY TEXT for tens of seconds, on the first code question a
// stranger asks -- the opening tag and the prose SPLICED, then a second, well
// formed open tag carrying a security nonce.
//
// WHAT IS NOT THE DEFECT, and this is the whole reason the fix is two lines
// rather than a deletion: keeping that markup visible is `stripArtifactMarkers`
// working. `extractAttr(tag, 'v')` reads `1To add a dark mode toggle...` rather
// than `1`, so the tag is NOT well formed, so this module refuses to hide a
// block it cannot prove is rendered somewhere else. P0-183 is the row about
// what happens when it hides one anyway: `.replace(/<artifact[\s\S]*$/g, '')`
// deleted the answer from the first marker to the end of the message.
//
// The defect is the NONCE. It is a capability token -- it is what says "this
// markup is allowed to run" -- and P0-1042 already redacts it in `lib/api.ts`
// for first-party display text, in answer to the same audit's Memory finding.
// The chat body was the surface nobody covered.
//
// THE SECOND CASE IS THE ONE THAT SAYS THE FIX IS NOT TOO WIDE. The span this
// function is handed reaches end-of-buffer on one path, so a blanket
// `nonce="..."` rule would edit an answer that merely DISCUSSES nonces. The
// redaction is anchored at `<artifact` and may not cross a `>`.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { stripArtifactMarkers } from '../artifact-markers';

/** The audit's own bytes, with the nonce it photographed. */
const NONCE = '13361cdc020a51c6cc424c38b1bce5f2';
const SPLICED = [
  '<artifact v="1To add a dark mode toggle, use a button to toggle a .dark class on the',
  'body element and save the preference in localStorage.',
  `<artifact v="1" id="art_darkmode_toggle_001" nonce="${NONCE}"`,
  '  type="html" path="settings.html" title="Dark Mode Toggle Example">',
].join('\n');

describe('P0-808 -- a kept artifact marker does not carry its nonce to the screen', () => {
  it('redacts the nonce out of the mid-stream splice the audit photographed', () => {
    const result = stripArtifactMarkers(SPLICED, { streaming: true, acceptedIds: null });

    // Verbatim the assertion that failed before the fix.
    expect(result.text).not.toContain(NONCE);
    expect(result.text).toContain('nonce="[REDACTED]"');

    // And P0-183's invariant is untouched: the answer is still there. A fix
    // that passed the line above by deleting the span would be the row this
    // module exists to prevent.
    expect(result.text).toContain('dark mode toggle');
    expect(result.text).toContain('localStorage');
    expect(result.keptMarkers).toBeGreaterThan(0);
  });

  it('redacts the nonce on a settled message too, not only mid-stream', () => {
    const result = stripArtifactMarkers(SPLICED, { streaming: false, acceptedIds: [] });
    expect(result.text).not.toContain(NONCE);
  });

  it('leaves a nonce the model is TALKING about exactly as written', () => {
    // No artifact tag anywhere. This is an answer about Content-Security-Policy
    // and every byte of it is the user's.
    const prose = [
      'Add a per-request nonce to your CSP header, like this:',
      '',
      '    Content-Security-Policy: script-src \'nonce-r4nd0mV4lu3\'',
      '',
      'and then put nonce="r4nd0mV4lu3" on each inline script tag.',
    ].join('\n');

    const result = stripArtifactMarkers(prose, { streaming: false, acceptedIds: null });
    expect(result.text).toBe(prose);
    expect(result.text).toContain('nonce="r4nd0mV4lu3"');
  });

  it('does not reach across a closed tag into the artifact body', () => {
    // A well-formed, UNACCEPTED artifact: the tag is kept as text, and the body
    // after the `>` is ordinary answer content. Only the tag's own attribute is
    // touched.
    const text = [
      '<artifact v="1" id="art_kept_01" nonce="aaaabbbbccccdddd">',
      'The server rejected this one, so it stays visible. nonce="keepme" is body.',
      '</artifact>',
    ].join('\n');

    const result = stripArtifactMarkers(text, { streaming: false, acceptedIds: [] });
    expect(result.text).not.toContain('aaaabbbbccccdddd');
    expect(result.text).toContain('nonce="keepme" is body');
  });

  it('removes an enclosing markdown code fence shell when an accepted artifact was wrapped in backticks', () => {
    const fencedAccepted = [
      '```html',
      `<artifact v="1" id="art_${NONCE}" nonce="${NONCE}" type="html" language="html" path="dice_roller.html" title="Dice Roller">`,
      '<!DOCTYPE html><html><body>Roll</body></html>',
      `</artifact id="art_${NONCE}">`,
      '```',
    ].join('\n');

    const result = stripArtifactMarkers(fencedAccepted, {
      streaming: false,
      acceptedIds: [`art_${NONCE}`],
    });
    expect(result.removedIds).toEqual([`art_${NONCE}`]);
    expect(result.text.trim()).toBe('');
  });

  it('redacts nonce without entity-escaping <artifact inside an open markdown code fence', () => {
    const fencedRejected = [
      '```html',
      `<artifact v="1" id="art_dice_001" nonce="${NONCE}" type="html" language="html" title="Dice Roller">`,
      '<!DOCTYPE html><html><body>Roll</body></html>',
      '</artifact id="art_dice_001">',
      '```',
    ].join('\n');

    const result = stripArtifactMarkers(fencedRejected, {
      streaming: false,
      acceptedIds: [],
    });
    expect(result.text).not.toContain(NONCE);
    expect(result.text).not.toContain('&lt;artifact');
    expect(result.text).toContain('<!DOCTYPE html>');
  });
});
