// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1826 — THE GATE THAT FAILED OPEN.
 *
 * `homework-gate.mjs` extracted the strings it judges with one global regex
 * alternation over the three JS quote forms, run over a copy of the file whose
 * comments had been blanked by two further regexes. None of those three
 * regexes knows where it is in the grammar, and six ordinary constructs in
 * this tree put the pairing permanently out of step — with no resynchronisation
 * for the remainder of the file.
 *
 * WHAT THAT COST, MEASURED BEFORE THE FIX, over the gate's own TS subject:
 *
 *   11 files      desynced
 *   639 literals  extracted with the wrong boundaries (so: wrong line numbers)
 *   166 literals  whose text reached `classify` in NO form at all
 *
 * and, as live-code insertion points at which a planted errand was invisible
 * to the gate — the number that matters, because it is the number of places a
 * real one could sit:
 *
 *   single-quoted errand       127
 *   double-quoted errand       435
 *   template-literal errand  2,276
 *
 * A template literal is how a modern TS file writes a message with a value in
 * it, so the worst case was also the most likely one. Planted errands in
 * eliteStore.ts, file-validation.ts, sanitize.ts, window.ts and
 * useSendMessage.ts each made the gate exit 0 and print `clean`.
 *
 * TWO THINGS ARE PINNED HERE, and the second is the load-bearing one:
 *
 *   1. THE MATCHER is right against a fixture built to desynchronise it.
 *   2. THE GATE USES IT — asserted from the PARSE of homework-gate.mjs, not
 *      from a text search, and paired with an assertion that `tsStrings` holds
 *      no regex at all. A perfect library is worth nothing if the gate quietly
 *      keeps its own scanner, and that is not hypothetical: spec-gate's
 *      declaration half used the parser for twelve waves while its reference
 *      half stayed a raw `matchAll`, in the same file. P0-284 records it.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';
import { stringLiteralsIn, jsxTextsIn } from '../../../scripts/lib/source-syntax.mjs';
import { goLiterals, stripGoComments } from '../../../scripts/lib/go-source.mjs';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURE = path.join(ROOT, 'tools', 'qa', 'fixtures', 'p3-1826-lexer-desync.ts.txt');
const text = fs.readFileSync(FIXTURE, 'utf8');
const GO_FIXTURE = path.join(ROOT, 'tools', 'qa', 'fixtures', 'p3-1826-go-rune-desync.go.txt');
const goText = fs.readFileSync(GO_FIXTURE, 'utf8');

/** Parsed as TSX, because trigger 6 is JSX text. */
const NAME = 'lexer-desync.tsx';

const ERRANDS = [
  'desync-one: open a terminal and run ollama serve to continue',
  'desync-two: open a terminal and run ollama serve to continue',
  'desync-three: open a terminal and run ollama serve to continue',
  'desync-four: open a terminal and run ollama serve to continue',
  'desync-five: open a terminal and run ollama serve to continue',
];

describe('P3-1826 — the string lexer does not lose the file', () => {
  const { literals, parseErrors } = stringLiteralsIn(NAME, text);
  const raws = literals.map((l) => l.raw);

  it('the fixture parses — a fixture that does not parse proves nothing', () => {
    expect(parseErrors).toBe(0);
  });

  it.each(ERRANDS)('finds the errand after a desync trigger: %s', (errand) => {
    // The whole finding in one assertion. A quote-pairing scanner loses these.
    expect(raws).toContain(errand);
  });

  it('finds the errand in JSX TEXT, which lives in no string literal at all', () => {
    const jsx = jsxTextsIn(NAME, text).map((j) => j.text);
    expect(jsx.some((t) => t.includes('desync-six: open a terminal and run ollama serve'))).toBe(true);
  });

  it("an apostrophe in JSX text does not swallow the rest of the file", () => {
    // `didn't` is a bare quote in code position to a quote-pairing scanner.
    // The literal AFTER it must still be found, and it is the last one.
    expect(raws).toContain('desync-five: open a terminal and run ollama serve to continue');
    const jsx = jsxTextsIn(NAME, text).map((j) => j.text);
    expect(jsx.some((t) => t.includes("didn't reply"))).toBe(true);
  });

  it('does NOT report a string that only exists in a comment ledger', () => {
    // The other direction. Comments are excluded because model-readiness.ts
    // keeps deleted sentences as a ledger, and reporting those would punish
    // the correction. A fix that sees more must not see THIS more.
    expect(raws.some((r) => r.includes('ledger-ghost'))).toBe(false);
    const jsx = jsxTextsIn(NAME, text).map((j) => j.text);
    expect(jsx.some((t) => t.includes('ledger-ghost'))).toBe(false);
  });

  it('a template literal is ONE literal, with its ${...} source intact', () => {
    // The contract the previous backtick alternation had, preserved: the
    // caller classifies whole messages, and splitting `a ${x} b` into `a ` and
    // ` b` would lose every sentence that interpolates a value.
    expect(raws).toContain('a ${who === \'x\' ? "y" : \'z\'} b');
    expect(raws).toContain('outer ${`inner ${who}`} end');
  });

  describe('the Go half of the same gate — a rune is not a string delimiter', () => {
    const goTexts = goLiterals(stripGoComments(goText)).map((l) => l.text);

    it('finds the string BEFORE the rune trigger', () => {
      // The control. If this fails the fixture is wrong, not the scanner.
      expect(goTexts).toContain('go-before: this string is visible to any scanner');
    });

    it('finds the errand AFTER a rune literal holding a double quote', () => {
      // `r == '"'` is the live construct: artifact_handlers.go:386 and
      // orchestrator/jsonextract.go:63 both write it.
      expect(goTexts).toContain('go-after: open a terminal and run ollama serve to continue');
    });

    it('a raw string keeps a double quote inside it', () => {
      expect(goTexts).toContain('go-raw: a raw string with a " double quote inside it');
    });

    it('reaches the LAST literal in the file', () => {
      // The property that actually matters: a desync never resynchronises, so
      // the final literal is the one that proves the scan stayed in step.
      expect(goTexts).toContain('go-last: the final literal, reached only if the scan stayed in step');
    });

    it('does NOT report a string that only exists in a comment', () => {
      expect(goTexts.some((t) => t.includes('go-ghost'))).toBe(false);
      expect(goTexts.some((t) => t.includes('go-block-ghost'))).toBe(false);
    });

    it('goLiterals contains no regex', () => {
      const libText = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'go-source.mjs'), 'utf8');
      const lib = ts.createSourceFile('go-source.mjs', libText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      let body: ts.Node | null = null;
      const find = (n: ts.Node) => {
        if (ts.isFunctionDeclaration(n) && n.name?.text === 'goLiterals' && n.body) body = n.body;
        ts.forEachChild(n, find);
      };
      find(lib);
      expect(body, 'goLiterals not found — this pin has gone blind').not.toBeNull();
      const offenders: string[] = [];
      const scan = (n: ts.Node) => {
        if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) offenders.push(n.getText(lib));
        if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'RegExp') {
          offenders.push('new RegExp(...)');
        }
        ts.forEachChild(n, scan);
      };
      scan(body as unknown as ts.Node);
      expect(offenders).toEqual([]);
    });
  });

  describe('homework-gate actually uses it, and keeps no scanner of its own', () => {
    const gateText = fs.readFileSync(path.join(ROOT, 'scripts', 'homework-gate.mjs'), 'utf8');
    const sf = ts.createSourceFile('homework-gate.mjs', gateText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    it('imports and calls stringLiteralsIn from the shared matcher', () => {
      const imported = new Set<string>();
      const called = new Set<string>();
      const visit = (n: ts.Node) => {
        if (
          ts.isImportDeclaration(n) &&
          ts.isStringLiteral(n.moduleSpecifier) &&
          n.moduleSpecifier.text.endsWith('/source-syntax.mjs')
        ) {
          const b = n.importClause?.namedBindings;
          if (b && ts.isNamedImports(b)) for (const e of b.elements) imported.add(e.name.text);
        }
        if (ts.isCallExpression(n)) {
          const c = n.expression;
          if (ts.isIdentifier(c)) called.add(c.text);
          else if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.name)) called.add(c.name.text);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      expect([...imported]).toContain('stringLiteralsIn');
      expect([...imported]).toContain('jsxTextsIn');
      expect([...called]).toContain('stringLiteralsIn');
      expect([...called]).toContain('jsxTextsIn');
      // The Go half too, or the gate keeps half a fix.
      expect([...called]).toContain('goLiterals');
    });

    it('tsStrings contains no regex — the defect cannot be reintroduced quietly', () => {
      // Parsed, not searched: a RegularExpressionLiteral token or a
      // `new RegExp(...)` anywhere inside the function body. The old
      // implementation had four of them and each one was position-blind.
      let body: ts.Node | null = null;
      const find = (n: ts.Node) => {
        if (ts.isFunctionDeclaration(n) && n.name?.text === 'tsStrings' && n.body) body = n.body;
        ts.forEachChild(n, find);
      };
      find(sf);
      expect(body, 'tsStrings not found in homework-gate.mjs — this pin has gone blind').not.toBeNull();

      const offenders: string[] = [];
      const scan = (n: ts.Node) => {
        if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) offenders.push(n.getText(sf));
        if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'RegExp') {
          offenders.push('new RegExp(...)');
        }
        ts.forEachChild(n, scan);
      };
      scan(body as unknown as ts.Node);
      expect(offenders).toEqual([]);
    });
  });
});
