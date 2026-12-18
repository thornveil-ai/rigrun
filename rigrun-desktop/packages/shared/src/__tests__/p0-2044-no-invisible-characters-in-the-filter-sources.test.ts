// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2044 -- the bidi filter's own sources carry no invisible
 * character.
 *
 * WAVES.md, wave 63, eighth instance of the wrong-bytes family and the first
 * not caused by a shell: `\uXXXX` typed through an editing tool is DECODED and
 * lands as a literal character. What shipped before it was caught, in the
 * source of the filter whose job is to remove these characters:
 *
 *   - two literal NUL bytes in a .ts file;
 *   - a literal U+202E inside the test for U+202E, which reverses the display
 *     of its own line in every editor that opens it;
 *   - a character class with FIVE OF ITS NINE MEMBERS invisible in the source.
 *
 * All three are runtime-identical to the correct bytes, so **no behavioural
 * test can see any of it**. This one reads the files off disk as bytes.
 *
 * WHAT IT CHECKS, and the distinction is the whole design: not "no non-ASCII".
 * `sanitize.test.ts` contains literal Arabic on purpose and should -- Arabic
 * letters are VISIBLE, and a reader can see what the case is about. The class
 * refused here is exactly the one that cannot be seen: C0 controls, DEL,
 * zero-width and bidi FORMAT characters. A blanket non-ASCII ban would have
 * failed that file for being correct, which is the "exemption that makes a gate
 * correct in one direction" trap from wave 60 in its other form.
 *
 * WHAT IT DOES NOT COVER, stated rather than implied: these six files, not the
 * tree. A repo-wide scan is a different instrument with a different baseline
 * problem; this is the blast radius of [[P0-1681]] / [[P0-1750]] / [[P0-2040]],
 * which is where the defect actually happened.
 *
 * ---------------------------------------------------------------------------
 * THE SPLIT WITH `scripts/byte-gate.mjs`, WRITTEN DOWN -- FINISH.md [[P3-2102]]
 * ---------------------------------------------------------------------------
 *
 * Wave 64 shipped this file and [[P0-2100]]'s repo-wide `byte-gate.mjs` in the
 * SAME WAVE, over the SAME character class, because neither brief named the
 * other. That is one capability with two implementations -- this repository's
 * dominant defect -- and the honest resolutions are consolidate or say why not.
 *
 * MEASURED, AND THEY ARE NOT THE SAME INSTRUMENT. byte-gate.mjs scans the whole
 * tree, so all six files below are inside its subject and its CONTENT coverage
 * strictly contains this file's. What it adds is names, a CI lane, a filename
 * arm and -- the part that matters here -- AN EXCEPTION MECHANISM: a same-line
 * `allow-bytes: U+XXXX` marker exempts that codepoint on that line.
 *
 * These six files are the sources of the bidi FILTER ITSELF. An exemption
 * inside them is never right: the filter's own source is the one place where
 * "somebody typed a reason" is not good enough, because the reason would be
 * exempting the control from the thing it controls. So this file is the
 * UNEXEMPTABLE FLOOR under byte-gate's exemptible ceiling, and the last case in
 * it asserts exactly that property rather than leaving it as a claim.
 *
 * Consolidation was therefore refused, not overlooked. Deleting this file would
 * leave the filter's sources protected only by a mechanism that can be switched
 * off one line at a time.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Repo-root-relative, from `packages/shared/src/__tests__/`. */
const DESKTOP_ROOT = join(__dirname, '..', '..', '..', '..');

const GUARDED = [
  'packages/shared/src/sanitize.ts',
  'packages/shared/src/__tests__/sanitize.test.ts',
  'packages/shared/src/__tests__/p0-1681-message-bidi-filter.test.ts',
  'packages/shared/src/__tests__/p0-2044-no-invisible-characters-in-the-filter-sources.test.ts',
  'packages/chat-engine/src/types.ts',
  'packages/chat-engine/src/__tests__/p0-2040-every-content-arm-crosses-the-filter.test.ts',
] as const;

/**
 * Codepoints that are invisible or that change the direction of the text
 * around them. Spelled as NUMERIC RANGES, never as literals -- a table of
 * literals is the defect this file exists to catch.
 */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number, string]> = [
  [0x00, 0x08, 'C0 control'],
  [0x0b, 0x0c, 'C0 control'],
  [0x0e, 0x1f, 'C0 control'],
  [0x7f, 0x7f, 'DEL'],
  [0x061c, 0x061c, 'ARABIC LETTER MARK'],
  [0x200b, 0x200f, 'zero-width / directional mark'],
  [0x202a, 0x202e, 'bidi embedding or OVERRIDE'],
  [0x2060, 0x206f, 'word joiner / invisible operator / deprecated format'],
  [0xfeff, 0xfeff, 'BOM / zero-width no-break space'],
];

function classify(code: number): string | null {
  for (const [lo, hi, name] of INVISIBLE_RANGES) {
    if (code >= lo && code <= hi) return name;
  }
  return null;
}

describe('P0-2044 -- the sources of the bidi filter contain nothing invisible', () => {
  it('guards the files it claims to guard, and they all exist', () => {
    for (const rel of GUARDED) {
      expect(() => readFileSync(join(DESKTOP_ROOT, rel))).not.toThrow();
    }
    expect(GUARDED).toHaveLength(6);
  });

  for (const rel of GUARDED) {
    it('has no invisible or direction-changing character: ' + rel, () => {
      const raw = readFileSync(join(DESKTOP_ROOT, rel));
      const text = raw.toString('utf8');
      const found: string[] = [];
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        for (const ch of lines[i]) {
          const code = ch.codePointAt(0);
          if (code === undefined) continue;
          const why = classify(code);
          if (why !== null) {
            found.push(
              rel + ':' + (i + 1) + ' U+' + code.toString(16).toUpperCase().padStart(4, '0') + ' (' + why + ')',
            );
          }
        }
      }
      expect(found).toEqual([]);
    });
  }

  it('the scanner is not vacuous: it finds a planted override in a synthetic string', () => {
    // Built from a codepoint, never typed, so this file stays clean.
    const planted = 'invoice' + String.fromCodePoint(0x202e) + 'gnp.exe';
    const hits = Array.from(planted).filter((c) => classify(c.codePointAt(0) as number) !== null);
    expect(hits).toHaveLength(1);
    expect(classify(0x202e)).toBe('bidi embedding or OVERRIDE');
    // ...and it does NOT fire on the Arabic that sanitize.test.ts legitimately
    // contains, which is what separates this gate from a non-ASCII ban.
    expect(classify(0x0645)).toBeNull();
    expect(classify(0x2014)).toBeNull();
  });

  it('carries no byte-gate exemption -- this file is the UNEXEMPTABLE floor', () => {
    // [[P3-2102]]. byte-gate.mjs's content coverage strictly contains this
    // file's, so the only thing keeping both is that byte-gate can be switched
    // off one line at a time with a same-line `allow-bytes: U+XXXX` marker.
    // Inside the sources of the bidi FILTER, that exemption is never right --
    // it would be exempting the control from the thing it controls.
    //
    // Built from pieces rather than typed, for the same reason the planted
    // override above is built from a codepoint: writing the marker literally
    // here would put one IN a guarded file.
    // byte-gate.mjs:228's own rule, restated: a marker is only a marker when it
    // NAMES A CODEPOINT in hex. This prose -- and the header above -- write the
    // shape as `U+XXXX`, which is not hex and is therefore not a marker, to
    // byte-gate or to this. Matching on the bare word instead would make this
    // assertion fire on its own explanation, which is the trap WAVES.md names.
    const MARKER_RE = /\allow-bytes:\s*(?:U\+[0-9A-Fa-f]{4,6}[,\s]*)+/;
    const offenders: string[] = [];
    for (const rel of GUARDED) {
      const text = readFileSync(join(DESKTOP_ROOT, rel), 'utf8');
      if (MARKER_RE.test(text)) offenders.push(rel);
    }
    expect(
      offenders,
      "a byte-gate exemption marker appears in the bidi filter's own sources. " +
        'byte-gate would then pass over exactly the bytes this file exists to refuse.',
    ).toEqual([]);
  });
});
