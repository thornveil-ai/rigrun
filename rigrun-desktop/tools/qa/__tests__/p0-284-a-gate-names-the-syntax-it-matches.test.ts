// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-284 — give the gates an input built to fool them.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Nine vacuous gates have been found in this effort and EVERY ONE was found by
 * reverting a fix, never by running the gate. `wiring-gate.mjs`,
 * `orphan-check.mjs` and `spec-gate.mjs` had simply never been given an input
 * designed to fool them. When they were, all three failed:
 *
 *   wiring-gate RULE 3   `default: // TODO: console.warn one day` counted as a
 *                        LOUD sink. That is a BUILD-FAILING rule, and the
 *                        apology for the bug satisfied the gate that forbids
 *                        the bug — a false NEGATIVE on the silent discard.
 *   spec-gate CHECK 2    five phantom locators out of a fixture containing no
 *                        real locator: block comment, line comment, doc string,
 *                        JSX text, and a substring of `wrappergetByTestId`.
 *   orphan-check         `isTypeOnly` read `export const` out of a block
 *                        comment and out of a template literal.
 *
 * TWO THINGS ARE PINNED HERE, AND BOTH ARE NEEDED
 * -----------------------------------------------
 * 1. THE MATCHERS behave correctly against the adversarial fixture. Revert
 *    scripts/lib/source-syntax.mjs to a text scan and these fail.
 * 2. EACH GATE ACTUALLY USES THEM. A perfect library is worth nothing if a gate
 *    quietly keeps its own regex, and that is not hypothetical — spec-gate's
 *    DECLARATION half has used the parser since P4-10 while its REFERENCE half
 *    stayed a raw `matchAll` for twelve more waves, in the same file. So each
 *    gate's source is PARSED (not searched) and asserted to import the shared
 *    matcher and to call it. P3-361 is the model for a cross-module pin.
 *
 * The second kind of assertion is itself the class this file is about, so it
 * names its own syntax: an ImportDeclaration and a CallExpression from the
 * parse, never `toContain`.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';
import {
  calleeTextsIn,
  isTypeOnlySource,
  testidReferencesIn,
} from '../../../scripts/lib/source-syntax.mjs';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES = path.join(ROOT, 'tools', 'qa', 'fixtures');

const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

const ADVERSARIAL = 'p0-284-adversarial-source.ts.txt';

/** Every phantom the fixture plants. None of these exists in the product. */
const PHANTOMS = [
  'phantom-block',
  'phantom-block-attr',
  'phantom-line',
  'phantom-line-attr',
  'phantom-string',
  'phantom-substring',
  'phantom-split',
  'phantom-jsx',
  'phantom-jsx-attr',
];

describe('P0-284 — a gate must name the syntax it matches', () => {
  describe('the fixture itself', () => {
    it('plants every phantom it claims to, so a green run is not an empty one', () => {
      const text = fixture(ADVERSARIAL);
      // THE MUTATION-APPLIED CHECK. A fixture that lost its phantoms would make
      // every assertion below pass by measuring nothing — which is the exact
      // failure (a mutation that silently did not apply produced a false CLEAN
      // two waves ago) these tests exist to prevent.
      for (const p of PHANTOMS) expect(text).toContain(p);
      expect(PHANTOMS).toHaveLength(9);
      // The one construct the fixture plants that IS expected to match.
      expect(text).toContain('counted-template-selector');
    });
  });

  describe('spec-gate CHECK 2 — testid references', () => {
    const refs = () => testidReferencesIn('adversarial.tsx', fixture(ADVERSARIAL));

    it('finds no locator in a comment, a string, JSX text, or a longer identifier', () => {
      const found = refs();
      const phantomsFound = found.filter((r) => r.includes('phantom'));
      // Revert testidReferencesIn to `text.matchAll(/getByTestId\(\s*['"]...)/g)`
      // and this is ['phantom-block','phantom-line','phantom-string',
      // 'phantom-substring','phantom-jsx'] plus four selector phantoms.
      expect(phantomsFound).toEqual([]);
    });

    it('still finds the four real locators — a blinded gate is worse than the defect', () => {
      const found = refs();
      expect(found).toContain('real-call');
      expect(found).toContain('real-selector');
      expect(found).toContain('^real-prefix');
      // Template arguments are reconstructed with their spans, so an
      // interpolated locator reaches the gate's counted-and-skipped bucket
      // rather than vanishing. The old `['"]`-only regex could not see these
      // at all.
      expect(found.some((r) => r.startsWith('real-interpolated-${'))).toBe(true);
      // A selector inside a string or template IS a reference, by design and
      // not by accident: that is where a CSS selector lives, and narrowing the
      // rule to argument position would lose `const SEL = '[data-testid="x"]'`.
      // The fixture asserted the opposite when it was first written and the
      // fixture was wrong — recorded here because the asymmetry with
      // `getByTestId` (a call, so unambiguous) is the interesting part.
      expect(found).toContain('counted-template-selector');
    });

    it('reads `getByTestId` as a CALLEE, so a longer identifier is not a match', () => {
      // The P3-450 shape, stated as its own case: `src={srcDoc}` satisfied
      // `toContain('srcDoc')`. Here `wrappergetByTestId('phantom-substring')`
      // must not satisfy a rule about `getByTestId`.
      expect(testidReferencesIn('x.ts', `wrappergetByTestId('nope')`)).toEqual([]);
      expect(testidReferencesIn('x.ts', `page.getByTestId('yes')`)).toEqual(['yes']);
    });
  });

  describe('wiring-gate RULE 3 — the loud default arm', () => {
    /** The rule's own sink list, mirrored so a change here fails visibly. */
    const LOUD = [/^console\./, /(^|\.)reportUnhandledSSEEvent$/];
    const armIsLoud = (fnName: string) => {
      const text = fixture(ADVERSARIAL);
      const sf = ts.createSourceFile('adversarial.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      let found: string[] | null = null;
      const visit = (n: ts.Node) => {
        if (ts.isFunctionDeclaration(n) && n.name?.text === fnName && n.body) {
          const inner = (m: ts.Node) => {
            if (ts.isSwitchStatement(m)) {
              for (const c of m.caseBlock.clauses) {
                if (ts.isDefaultClause(c)) found = calleeTextsIn(c);
              }
            }
            ts.forEachChild(m, inner);
          };
          inner(n.body);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      expect(found, `no default arm found in ${fnName} — the fixture changed`).not.toBeNull();
      return (found as unknown as string[]).some((c) => LOUD.some((re) => re.test(c)));
    };

    it('a `// TODO: console.warn` comment is NOT a loud sink', () => {
      // The old rule ran its regexes over `clause.getText()`, so this was true
      // and `default: break;` shipped with an apology attached.
      expect(armIsLoud('quietDispatch')).toBe(false);
    });

    it("a string holding 'console.warn' is NOT a loud sink", () => {
      expect(armIsLoud('quietDispatchString')).toBe(false);
    });

    it('a real console.warn call IS a loud sink', () => {
      expect(armIsLoud('loudDispatch')).toBe(true);
    });
  });

  describe('orphan-check — isTypeOnly', () => {
    it('is not fooled by `export const` inside a block comment', () => {
      expect(isTypeOnlySource('m.ts', fixture('p0-284-type-only-in-a-comment.ts.txt'))).toBe(true);
    });

    it('is not fooled by `export const` inside a template literal', () => {
      expect(isTypeOnlySource('m.ts', fixture('p0-284-type-only-in-a-template.ts.txt'))).toBe(true);
    });

    it('still says NO to a module with a real runtime export', () => {
      // `export { Button, buttonVariants }` — the four-components-dropped case
      // from the rule's own history.
      expect(isTypeOnlySource('m.ts', fixture('p0-284-runtime-module.ts.txt'))).toBe(false);
    });

    it('a module with no exports at all is not type-only', () => {
      expect(isTypeOnlySource('m.ts', 'const x = 1;\n')).toBe(false);
    });
  });

  describe('each gate actually uses the shared matcher', () => {
    /**
     * Parsed, not searched. Returns the names a file imports from
     * `./lib/source-syntax.mjs` and every callee name it calls, both from the
     * AST — so this assertion cannot itself be satisfied by a comment.
     */
    const gateUsage = (script: string) => {
      const text = fs.readFileSync(path.join(ROOT, 'scripts', script), 'utf8');
      const sf = ts.createSourceFile(script, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const imported = new Set<string>();
      const called = new Set<string>();
      const visit = (n: ts.Node) => {
        if (
          ts.isImportDeclaration(n) &&
          ts.isStringLiteral(n.moduleSpecifier) &&
          n.moduleSpecifier.text.endsWith('/source-syntax.mjs')
        ) {
          const bindings = n.importClause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            for (const e of bindings.elements) imported.add(e.name.text);
          }
        }
        if (ts.isCallExpression(n)) {
          const c = n.expression;
          if (ts.isIdentifier(c)) called.add(c.text);
          else if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.name)) called.add(c.name.text);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      return { imported, called };
    };

    it.each([
      ['wiring-gate.mjs', 'calleeTextsIn'],
      ['spec-gate.mjs', 'testidReferencesIn'],
      ['orphan-check.mjs', 'isTypeOnlySource'],
    ])('%s imports and calls %s', (script, name) => {
      const { imported, called } = gateUsage(script);
      expect([...imported]).toContain(name);
      expect([...called]).toContain(name);
    });
  });
});
