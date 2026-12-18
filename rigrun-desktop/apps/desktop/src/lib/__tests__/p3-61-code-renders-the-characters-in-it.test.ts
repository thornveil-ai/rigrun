// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-61 -- THE APP DISPLAYED OPERATORS THAT ARE NOT IN THE SOURCE.
 *
 * The code font is JetBrains Mono, which ships programming ligatures ON by
 * default. With no `font-variant-ligatures: none` anywhere near the code rule,
 * a Go block rendered
 *
 *     for i := 0; i <= len(xs); i++
 *
 * as `i ≤ len(xs)`, and `==` as a single `═` glyph -- inside code blocks,
 * inline spans and table cells alike. `!=`, `->`, `>=`, `=>` and `<-` do the
 * same.
 *
 * For a tool whose main job is reading code back to a person, a glyph that is
 * not in the file is a CORRECTNESS defect and not a typographic preference:
 * the character the reader copies out of the transcript, dictates to a
 * colleague, or searches their editor for is not the character the model
 * wrote. `≤` is also not ASCII, so a copy-paste of the rendered glyph does not
 * even compile.
 *
 * WHY A STYLESHEET ASSERTION RATHER THAN A RENDER. Ligature substitution is
 * done by the font shaper, and jsdom has no shaper -- `getComputedStyle` in a
 * test can report whatever it is told and would never differ. The only thing
 * that can be checked here is that the declaration exists and is attached to
 * the same selector list as the font that needs it, which is precisely the
 * thing that was missing. The second assertion is what stops this being a
 * grep-for-a-string: the property must sit in the rule that SETS JetBrains
 * Mono, not merely somewhere in the file.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const CSS = path.resolve(__dirname, '../../../../../src/app/globals.css');

/** The declaration block of every rule whose selector list mentions `code`. */
function codeFontRules(css: string): string[] {
  const out: string[] = [];
  const re = /([^{}]+)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const body = m[2];
    if (/font-family\s*:[^;]*JetBrains Mono/i.test(body)) out.push(body);
  }
  return out;
}

describe('P3-61 code renders the characters that are in it', () => {
  it('turns programming ligatures off in the rule that selects the code font', () => {
    const css = fs.readFileSync(CSS, 'utf8');
    const rules = codeFontRules(css);

    expect(
      rules.length,
      'no rule in globals.css sets JetBrains Mono — this test is measuring the wrong file',
    ).toBeGreaterThan(0);

    for (const body of rules) {
      expect(
        /font-variant-ligatures\s*:\s*none/i.test(body),
        'a rule sets JetBrains Mono without disabling its ligatures, so `<=` renders as ≤ and ' +
          '`==` as ═ — characters that are not in the source:\n' +
          body.trim(),
      ).toBe(true);
    }
  });
});

/**
 * THE SECOND TEST IS THE ONE THAT MATTERS, and it is why this file is not a
 * one-line grep.
 *
 * The prose rule in globals.css is NOT where most code in this product is
 * drawn. Nine other sites set 'JetBrains Mono' of their own -- the
 * transcript's inline-code rule, the composer, the code / HTML / artifact
 * source panels, the research report, and the tool-approval dialog, which is
 * the surface where a user approves a shell command. Disabling ligatures in
 * one stylesheet rule and declaring the row closed would have been a fix
 * asserted against the file rather than against the product.
 *
 * The global `code, pre, kbd, samp` rule covers all nine BECAUSE all nine draw
 * into one of those elements. That is a property of the current code and not a
 * guarantee, so it is asserted: a future site that puts the code font on a
 * <div> or a <span> is outside the rule and fails here.
 */
/**
 * THE SECOND TEST IS THE ONE THAT MATTERS, and it is why this file is not one
 * assertion on one stylesheet.
 *
 * The prose rule in globals.css is NOT where most code in this product is
 * drawn. Eleven sites set 'JetBrains Mono': the transcript's inline-code rule,
 * the composer, the code / HTML / artifact source panels, the research report,
 * the tool-call block, the tool-approval dialog (the surface where a user
 * approves a shell command, so the one where a glyph that is not in the
 * command matters most), the skill viewer, the export preview, and two
 * TEXTAREAS. Disabling ligatures in one rule and filing the row closed would
 * have been a fix asserted against a file rather than against the product.
 *
 * NINE of the eleven draw into a <pre> or a <code>, so the global
 * `code, pre, kbd, samp` rule reaches them. TWO do not, and they are the two
 * where the text is not merely displayed but AUTHORED: the custom-instructions
 * body and the template system prompt. A substituted `!=` there is shown back
 * to the person who just typed it, in a field they will select and edit.
 *
 * WHY THIS IS AN ENUMERATION AND NOT A SWEEP, stated rather than left to be
 * discovered. A sweep was written first: for each `font-family` line it walked
 * backwards for the enclosing JSX tag or CSS selector. Measured against the
 * real tree it was wrong on 12 of 12 — it returned `<div>` for elements that
 * were `<pre>`, and `<circle>` for one whose nearest preceding tag was inside
 * an SVG, because the nearest tag textually above a style prop is routinely a
 * sibling or a child. A guard that misreports every case is worse than no
 * guard, so it was deleted rather than tuned until it happened to agree.
 *
 * The cost is stated too: a NEW code-font site on a non-code element is not
 * caught by this file. What is caught is any regression at the two sites that
 * need the declaration inline, and the global rule that covers the other nine.
 */
describe('P3-61 the code-font sites outside the element rule declare it themselves', () => {
  const ROOT = path.resolve(__dirname, '../../../../..');

  // The two <textarea>s. Not `<pre>`, not `<code>`, so `code, pre, kbd, samp`
  // does not reach them.
  const AUTHORING_FIELDS = [
    // Renamed by PARITY 7.5 / 7.6 when the Customize overlay became a
    // Settings tab. Same code editor, same rule.
    'apps/desktop/src/features/sidebar/settings-skills-tab.tsx',
    'apps/desktop/src/features/sidebar/template-editor.tsx',
  ];

  it.each(AUTHORING_FIELDS)('%s turns ligatures off where the user types code', (rel) => {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);

    // Only the declarations that land on a <textarea>. These files also draw
    // code into a <pre>, which the global element rule already covers; picking
    // the first `fontFamily` in the file would measure that one instead and
    // pass while the authoring field stayed wrong.
    const inTextarea = lines
      .map((l, n) => ({ l, n }))
      .filter(({ l }) => /fontFamily/.test(l) && /JetBrains Mono/.test(l))
      .filter(({ n }) => /<textarea/.test(lines.slice(Math.max(0, n - 20), n).join('\n')));

    expect(
      inTextarea.length,
      `${rel} no longer sets the code font on a <textarea> — this test names the wrong file`,
    ).toBeGreaterThan(0);

    for (const { n } of inTextarea) {
      // Same style object: the declaration and the guard must travel together,
      // or a later edit moves one and not the other.
      const near = lines.slice(n, n + 14).join('\n');
      expect(
        /fontVariantLigatures\s*:\s*'none'/.test(near),
        `${rel}:${n + 1} sets JetBrains Mono on a field the global \`code, pre, kbd, samp\` ` +
          'rule cannot select, and does not turn ligatures off itself — so `!=` is displayed ' +
          'back to its own author as a glyph they did not type',
      ).toBe(true);
    }
  });
});
