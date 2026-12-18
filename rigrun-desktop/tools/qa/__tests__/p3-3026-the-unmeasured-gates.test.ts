// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-3026 — "zero of the five gates [[P0-296]] names use the shared
 * syntax matcher, and the adversarial fixture has never been pointed at any of
 * them."
 *
 * WHAT POINTING IT ACTUALLY PRODUCED (wave 70, measured, not inferred). The
 * P0-284 fixture was copied into apps/desktop/src as a real `.tsx`, each gate
 * run before and immediately after, and the outputs diffed:
 *
 *   i18n-gate          MEASURED CLEAN. One finding, the POSITION 7 JSX text.
 *                      Nothing from the block comment, the line comment, the
 *                      doc string, the template literal, the substring or the
 *                      split string. JSX prose IS its subject, so that one is
 *                      a true positive.
 *   mock-policy-gate   MEASURED CLEAN. walked +1, audited +0, mock(s) +0.
 *   design-token-roles PREMISE REFUTED. It reads globals.css and computes a
 *                      contrast cross-product over token NAMES; it opens no
 *                      source file, and `scripts/check.mjs` does not name it
 *                      at all. A source fixture cannot measure it, and its
 *                      zero `source-syntax` occurrences are not a gap.
 *   claims-gate        NOT MEASURED, AND THE RUN LOOKED CLEAN ANYWAY. Their
 *   address-gate       subjects are accreditation vocabulary and computed
 *                      addresses, and the P0-284 fixture plants neither, so
 *                      the diff was empty for the same reason an unrun gate
 *                      is green. That is this repository's signature defect
 *                      one level up: an instrument reporting confidently
 *                      about a region it never examined.
 *
 * THE FIRST TRAP THIS RUN WALKED INTO, recorded because it will happen again:
 * the first before/after pair showed mock-policy-gate gaining a test file and
 * a `@/lib/api` mock. Neither came from the fixture -- a PEER LANE landed a
 * test file between the two runs. Re-measured back-to-back it was +1 walked
 * and nothing else. In a six-lane wave the baseline has to be taken seconds
 * before the probe, not minutes.
 *
 * WHAT THIS FILE PINS. The second fixture, which plants what claims-gate and
 * address-gate are about so the next pointing measures something. The
 * assertions are on the SHARED MATCHER rather than on the gates, deliberately:
 * the gates are separate processes with their own regexes, and asserting the
 * defect ("claims-gate does not import source-syntax") would go red the day
 * somebody fixes it. What is pinned is the property a fixed gate would have to
 * preserve -- comments invisible, strings and JSX text visible -- so the
 * fixture is a usable target rather than an untested file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { stringLiteralsIn, jsxTextsIn } from '../../../scripts/lib/source-syntax.mjs';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURE = path.join(
  ROOT, 'tools', 'qa', 'fixtures', 'p3-3026-adversarial-claims-and-addresses.ts.txt',
);
const text = fs.readFileSync(FIXTURE, 'utf8');

/** Parsed as TSX, because the last position is JSX text. */
const NAME = 'claims-and-addresses.tsx';

/**
 * Every phantom the fixture plants in a position a gate must NOT read. None is
 * a claim RigRun makes and none of these hosts exists.
 */
// THE TEXT, NOT THE IDENTIFIER. The first draft of this list held the four
// variable NAMES, and the mutation that should have killed it -- deleting the
// `//` so the line-comment declaration becomes real code -- left all twelve
// cases green: `stringLiteralsIn` returns the string's CONTENT, which never
// contains the name of the variable it is assigned to. An assertion that
// cannot fail when the thing it forbids happens is the exact defect this file
// is about, produced while writing the file about it.
const COMMENT_PHANTOMS = [
  'phantom-block: RigRun is FIPS 140-2 validated',
  'http://phantom-block-host:',
  'phantom-line: IL5-compliant deployment',
  'http://phantom-line-host:8901',
];

describe('P3-3026 — the fixture for the gates that had never seen one', () => {
  const { literals, parseErrors } = stringLiteralsIn(NAME, text);
  const raws = literals.map((l) => l.raw);
  const jsx = jsxTextsIn(NAME, text).map((j) => j.text);

  it('the fixture parses — a fixture that does not parse proves nothing', () => {
    expect(parseErrors).toBe(0);
  });

  it('plants every phantom it claims to, so a green run is not an empty one', () => {
    // THE MUTATION-APPLIED CHECK. A fixture that lost its phantoms would make
    // every assertion below pass by measuring nothing.
    for (const p of COMMENT_PHANTOMS) expect(text).toContain(p);
    expect(text).toContain('FIPS 140-2 validated');
    expect(text).toContain('IL5-compliant');
    expect(text).toContain('http://${host}:${port}/health');
  });

  it.each(COMMENT_PHANTOMS)('a claim or address in a COMMENT is invisible: %s', (phantom) => {
    expect(raws.some((r) => r.includes(phantom))).toBe(false);
    expect(jsx.some((t) => t.includes(phantom))).toBe(false);
  });

  it('a claim inside a template literal code sample is ONE literal, not a declaration', () => {
    // The template is a single literal whose ${...} source is intact, so a
    // gate classifying whole messages sees a code sample rather than a claim
    // the product makes. It must not be split into fragments.
    const sample = raws.find((r) => r.includes("const claimInTemplate"));
    expect(sample, 'the template literal was lost or split').toBeTruthy();
    expect(sample).toContain('FedRAMP authorized');
  });

  it('a claim word inside a longer IDENTIFIER is not a string at all', () => {
    // P3-450's class: `notAnIl5CompliantThing` carries "Il5Compliant" and a
    // raw text scan reports it. It is code, in no literal and no JSX text.
    expect(raws.some((r) => r.includes('notAnIl5CompliantThing'))).toBe(false);
    expect(jsx.some((t) => t.includes('notAnIl5CompliantThing'))).toBe(false);
  });

  it('the REAL claim in a string literal IS visible', () => {
    // The other direction, and the reason this fixture is not simply a list of
    // things to ignore: a fix that blinds the gate is worse than the defect.
    expect(raws).toContain('This build is FIPS 140-2 validated.');
  });

  it('the REAL computed address IS visible, with its interpolation intact', () => {
    expect(raws.some((r) => r.includes('http://${host}:${port}/health'))).toBe(true);
  });

  it('the REAL claim in JSX TEXT is visible, and it lives in no string literal', () => {
    expect(jsx.some((t) => t.includes('RigRun is IL5-compliant'))).toBe(true);
    expect(raws.some((r) => r.includes('RigRun is IL5-compliant'))).toBe(false);
  });

  it('the split claim resolves to neither half being the claim', () => {
    // Nothing static can join 'FIPS 140' + '-2 validated', and nothing is
    // expected to. The expectation is written down rather than assumed, which
    // is the whole point of an adversarial fixture having a test.
    expect(raws).toContain('FIPS 140');
    expect(raws).toContain('-2 validated');
    expect(raws.some((r) => r === 'FIPS 140-2 validated')).toBe(false);
  });
});
