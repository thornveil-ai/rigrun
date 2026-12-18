// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AN ASSERTION OVER SOURCE TEXT MUST NAME THE SYNTAX IT MATCHES.
 *
 * FINISH.md P0-284, and the rule earned by [[P3-450]]. This module exists so
 * that the three long-standing gates stop asking source code the wrong
 * question, and so the next gate has somewhere to get the right answer from.
 *
 * ===========================================================================
 * THE CLASS, AS MEASURED RATHER THAN ASSERTED
 * ===========================================================================
 * Nine vacuous gates have been found in this effort and EVERY ONE was found by
 * reverting a fix, never by running the gate. They are all the same shape: a
 * `toContain`, an `includes`, a `matchAll` or a `RegExp.test` over a range of
 * source text, answering "do these characters occur somewhere in here" when
 * the question was "does this code do that thing". The difference between the
 * two questions is every comment, every string literal, every piece of JSX
 * text and every longer identifier in the range.
 *
 *   p0-241   an `<img>` gate matched a WRAPPED BLOCK COMMENT whose
 *            continuation line began with `<img>` — a sentence ABOUT the
 *            defect, reported as the defect.
 *   47F      an e2e gate matched the words "page.route()" in three FILE
 *            HEADERS.
 *   47H      a mock gate matched comment prose.
 *   P0-249   an iframe scan matched a comment containing the word `<iframe>`.
 *   P3-450   `toContain('srcDoc')` PASSED for `src={srcDoc}` — the exact
 *            regression the gate existed to catch, waved through because the
 *            variable name carries the substring.
 *   P3-428   a blocklist matched `at ` inside `cat`.
 *
 * Wave 49 measured the three gates that had never been given an input built to
 * fool them — `wiring-gate.mjs`, `orphan-check.mjs`, `spec-gate.mjs`. A single
 * fixture putting one construct in seven syntactic positions (block comment,
 * line comment, string literal, template literal, JSX text, a substring of a
 * longer identifier, and split across a line break) fooled all three:
 *
 *   wiring-gate RULE 3   `default: // TODO: console.warn one day` counted as a
 *                        LOUD sink, and so did `const label = 'console.warn'`.
 *                        This is a BUILD-FAILING rule, and the thing it exists
 *                        to make uncreatable is the silent discard — so the
 *                        apology for the bug satisfied the gate that forbids
 *                        the bug. Worst of the three: a false NEGATIVE.
 *   spec-gate CHECK 2    five phantom locators out of a fixture with no real
 *                        locator in it — one per comment, one in a doc string,
 *                        one in JSX text, and one that was a substring of the
 *                        identifier `wrappergetByTestId`. Each becomes a
 *                        "locator with no markup behind it": the gate exits 1
 *                        and names prose as a product defect. Note the irony —
 *                        this gate's DECLARATION half has used the parser
 *                        since P4-10 for exactly this reason, and its
 *                        REFERENCE half never did.
 *   orphan-check         `isTypeOnly` read `export const` out of a block
 *                        comment and out of a template literal, costing a
 *                        type-only module its documented skip.
 *
 * `orphan-check`'s load-bearing matcher — the import edge — came back CLEAN,
 * because it goes through `ts.preProcessFile`. That is the whole argument in
 * one line: the gate that used the parser was not fooled.
 *
 * ===========================================================================
 * THE RULE
 * ===========================================================================
 * Before writing a matcher over source text, say which syntactic position the
 * thing you are looking for occupies, and match THAT:
 *
 *   an attribute   a JSX attribute node, or a property in an attributes object
 *   a call         a CallExpression whose CALLEE is the name (not a substring)
 *   an identifier  an identifier TOKEN, which cannot be part of a longer name
 *   a selector     a string or template literal, because selectors live in
 *                  strings — and a regex applied to the TOKEN is fine
 *   a declaration  the statement, from the parse
 *
 * A bare `toContain` of a string that can occur in more than one syntactic
 * position is a vacuous gate waiting to be discovered.
 *
 * AND: prove it with an input built to fool it. The fixture these functions are
 * tested against is `tools/qa/fixtures/p0-284-adversarial-source.ts.txt`, and
 * `tools/qa/__tests__/p0-284-a-gate-names-the-syntax-it-matches.test.ts` runs
 * every function here against it. Add a position to the fixture when you find
 * a new one; it is deliberately NOT a `.ts` file, so no gate reads it as source
 * and it can hold constructs that would not compile.
 */

import ts from 'typescript';

/** `.tsx`/`.jsx` get the JSX parser; everything else is read as plain script. */
const JSX_CAPABLE = /\.[jt]sx$/;

/**
 * One parse, one place. `setParentNodes` is true because every consumer below
 * calls `getText()` on a nested node, which needs the parent chain to find its
 * own source file.
 */
export function parseSource(file, text) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    JSX_CAPABLE.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/**
 * A template literal's source text with its `${...}` spans intact.
 *
 * Needed because a caller that drops the spans turns
 * `[data-testid="folder-node-${id}"]` into a string that matches nothing, and
 * the reference disappears instead of being counted as interpolated. Losing a
 * reference silently is the failure mode a gate fix must never introduce.
 */
export function templateSource(node) {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  let out = node.head.text;
  for (const span of node.templateSpans) {
    out += '${' + span.expression.getText() + '}' + span.literal.text;
  }
  return out;
}

/**
 * Every CALLEE reached inside `node`, as source text — `console.warn(x)` yields
 * `console.warn`, `sse.reportUnhandledSSEEvent(e)` yields
 * `sse.reportUnhandledSSEEvent`.
 *
 * This is how a rule asks "does this code CALL something" instead of "do these
 * characters appear in this range". A callee list cannot contain a sentence.
 *
 * Nested calls count: a `console.warn` inside an `if`, or inside a callback, is
 * still a call this node reaches. A call reached through a HELPER does not
 * count — state that limit wherever this is used, because it is real.
 */
export function calleeTextsIn(node) {
  const out = [];
  const visit = (n) => {
    if (ts.isCallExpression(n)) out.push(n.expression.getText());
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/**
 * The `[data-testid="x"]` / `[data-testid^="x"]` CSS selector form.
 *
 * Unchanged from the regex spec-gate has always used. What changed is that it
 * is applied to string and template literal TOKENS rather than to a whole file,
 * which is the entire fix: a selector lives in a string, and a selector written
 * in a comment is a sentence.
 */
export const TESTID_SELECTOR = /\[data-testid(\^?)=["']([^"']+)["']\]/g;

/**
 * Every testid a file ASSERTS, as `id` or `^id` for the prefix form.
 *
 * Two syntactic positions, each named:
 *
 *   getByTestId('id')   a CALL whose callee IDENTIFIER is `getByTestId` — so
 *                       `wrappergetByTestId('x')` is not one, and neither is
 *                       the same characters in a comment — with a string or
 *                       template first argument.
 *   [data-testid="id"]  a selector inside a STRING or TEMPLATE literal.
 *
 * What this deliberately cannot see, stated rather than left to be discovered:
 * an id built by concatenation (`'[data-testid="' + id + '"]'`). The raw-text
 * regex could not see that either, so nothing regressed; it is simply still
 * out of reach, and an interpolated id is the supported way to write one.
 */
export function testidReferencesIn(file, text) {
  const sf = parseSource(file, text);
  const out = [];
  const selectorsIn = (s) => {
    for (const m of s.matchAll(TESTID_SELECTOR)) out.push((m[1] ? '^' : '') + m[2]);
  };
  const visit = (n) => {
    if (ts.isCallExpression(n) && n.arguments.length) {
      const callee = n.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)
          ? callee.name.text
          : null;
      if (name === 'getByTestId') {
        const a = n.arguments[0];
        if (ts.isStringLiteral(a)) out.push(a.text);
        else if (ts.isNoSubstitutionTemplateLiteral(a) || ts.isTemplateExpression(a))
          out.push(templateSource(a));
      }
    }
    if (ts.isStringLiteral(n)) selectorsIn(n.text);
    else if (ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n))
      selectorsIn(templateSource(n));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * Does this module export ONLY types?
 *
 * The predicate orphan-check uses to decide that a module has no runtime half
 * to reach. Every export form the old regex enumerated is still counted —
 * `export type`, `export interface`, `export { A }`, `export type { A }`,
 * `export * from`, `export default`, `export const|let|var|function|async|
 * class|enum|abstract` — read from the parse instead of from characters, and
 * `export namespace` bodies are walked so an indented `export` inside one
 * counts exactly as a `^\s*`-anchored regex made it count.
 *
 * A module with NO exports at all is not type-only; it is a side-effect module,
 * and the old rule said the same (`forms.length === 0 -> false`).
 *
 * Verified behaviour-preserving before it landed: 0 disagreements with the
 * regex it replaced across all 594 modules in orphan-check's subject.
 */
export function isTypeOnlySource(file, text) {
  const sf = parseSource(file, text);
  let exports = 0;
  let typeExports = 0;
  const scan = (statements) => {
    for (const st of statements) {
      if (ts.isModuleDeclaration(st) && st.body && ts.isModuleBlock(st.body)) {
        scan(st.body.statements);
      }
      // `export { A }`, `export type { A }`, `export * from './x'`.
      if (ts.isExportDeclaration(st)) {
        exports += 1;
        if (st.isTypeOnly) typeExports += 1;
        continue;
      }
      // `export default X` / `export = X`.
      if (ts.isExportAssignment(st)) {
        exports += 1;
        continue;
      }
      const exported =
        ts.canHaveModifiers(st) &&
        (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      exports += 1;
      if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) typeExports += 1;
    }
  };
  scan(sf.statements);
  if (exports === 0) return false;
  return typeExports === exports;
}

/**
 * Every string literal and template literal a source file contains, as the RAW
 * source between its delimiters, with its offset.
 *
 * FINISH.md P3-1826. This is the tenth vacuous-gate position, and the first one
 * found where the failure is not a false POSITIVE but a blind spot:
 * `homework-gate`'s `tsStrings` paired quotes with a global regex alternation,
 * and three ordinary constructs in this tree put that pairing permanently out
 * of step with the source, with no resynchronisation for the rest of the file:
 *
 *   a `//` INSIDE a string      `'    // Arrange',` — the gate's own line-comment
 *                               blanker erased the closing quote.
 *   a block-comment OPENER inside a line comment, as in a comment that writes
 *                               the MIME wildcard `image/` followed by a star —
 *                               the block-comment blanker then ran to the next
 *                               close-comment 66 lines later and erased
 *                               everything between.
 *   a quote inside a REGEX      `.replace(/"/g, '&quot;')` — the `"` opened a span.
 *
 * All three are answered by the same sentence the rest of this module is built
 * on: a string literal is a TOKEN, and only a scanner that has read the file's
 * grammar knows where one starts.
 *
 * RAW, not cooked. The caller classifies text with lexical rules whose inputs
 * were written against raw escapes, so `node.text` — which resolves `\'` and
 * `\n` — would silently change every verdict that depends on them. A caller
 * that wants the rendered string can unescape; one that wants what the old
 * regex returned gets exactly that.
 *
 * TEMPLATES ARE ONE SPAN. `` `a ${x} b` `` yields a single entry whose raw text
 * is `a ${x} b`, matching what a backtick-pairing regex produced. The nested
 * literals inside `${...}` are NOT emitted separately — they are already inside
 * the span, and emitting them too would double-count every interpolation.
 *
 * @returns {{literals: Array<{offset:number, raw:string, kind:string}>, parseErrors:number}}
 */
export function stringLiteralsIn(file, text) {
  const sf = parseSource(file, text);
  const literals = [];
  const visit = (n) => {
    if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateExpression(n)
    ) {
      const start = n.getStart(sf);
      literals.push({
        offset: start,
        raw: text.slice(start + 1, n.end - 1),
        kind: ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) ? 'template' : 'string',
      });
      return; // do not descend into `${...}`
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  literals.sort((a, b) => a.offset - b.offset);
  return { literals, parseErrors: (sf.parseDiagnostics ?? []).length };
}

/**
 * Every run of JSX TEXT in a file — the prose between tags, which is user-facing
 * and lives in no string literal at all.
 *
 * Whitespace is collapsed, as the raw-text matcher this replaces did. Entries
 * that are only whitespace are dropped; the caller applies its own length floor.
 *
 * Only meaningful for a JSX-capable extension. For a plain `.ts` this returns
 * nothing, which is the correct answer and the reason the old `> ... <` regex
 * was restricted by hand: run against a `.ts` it matched generic parameter
 * lists and `export { ... } from` blocks and called them sentences.
 */
export function jsxTextsIn(file, text) {
  const sf = parseSource(file, text);
  const out = [];
  const visit = (n) => {
    if (ts.isJsxText(n)) {
      const collapsed = n.getText(sf).replace(/\s+/g, ' ').trim();
      if (collapsed) out.push({ offset: n.getStart(sf), text: collapsed });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  out.sort((a, b) => a.offset - b.offset);
  return out;
}
