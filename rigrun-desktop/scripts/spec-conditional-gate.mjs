// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-261 — an e2e test that cannot fail is a build failure.
 *
 * WHY THIS EXISTS
 * ---------------
 * `feature-settings.spec.ts` had twelve tests and eleven of them were
 *
 *     const opened = await openSettingsDialog(page);
 *     if (opened) { ...every assertion... }
 *
 * `opened` was false for the entire life of the file — the spec never bypassed
 * onboarding, so there was no settings button to click — and all twelve passed,
 * in about a second each, having asserted nothing. They passed while the app
 * was on the setup wizard; they passed with authentication entirely broken;
 * they would pass with the settings dialog deleted.
 *
 * Five sibling specs had the milder version of the same thing: 15 tests that
 * did `page.evaluate(() => fetch('/v1/...'))` and then asserted the body the
 * spec itself had configured twenty lines above. Those pass whether or not the
 * app ever calls the endpoint — a mock asserting its own fixture, which is
 * [[P3-370]] one layer out — and two more contained no `expect` at all,
 * ending on a comment where the assertion should have been.
 *
 * Sixteen instances is a class, and a class is a gate.
 *
 * THE THREE RULES
 * ---------------
 *   A. NO ASSERTION.       A test with no reachable `expect` is not a test.
 *   B. ONLY GUARDED ones.  Every `expect` inside an `if`/`else` whose condition
 *                          is never itself asserted. When the condition is
 *                          false the test asserts nothing and reports green.
 *   C. FIXTURE ECHO.       A `page.evaluate` that performs a `fetch` from the
 *                          TEST side. In a spec that mocks its own routes this
 *                          measures the mock, never the product.
 *
 * WHY THE TYPESCRIPT PARSER AND NOT A REGEX
 * -----------------------------------------
 * Because three of this repo's last four new gates found their first defect in
 * themselves, and two of those were text matching: one matched explanatory
 * prose in a comment, and one matched the literal words "page.route()" in a
 * file header. This gate's own ledger row is quoted in six file headers,
 * including the phrase `page.evaluate(() => fetch(...))` — a regex over this
 * directory would flag every file that documents the defect it fixed.
 *
 * The AST never sees a comment or a string literal, so that entire class is
 * gone rather than mitigated.
 *
 * ASSERTIONS INSIDE HELPERS COUNT
 * -------------------------------
 * `openProjectDashboard`, `startConversation` and `seedMessages` all assert or
 * throw on behalf of their caller, and a test that delegates to one is not
 * assertion-free. So rule A resolves calls to module-scope functions in the
 * spec AND across relative imports inside the e2e tree, and counts a call to an
 * asserting helper as an assertion. Without that, this gate's first output
 * would have been a list of perfectly good tests.
 *
 * THREE EXIT CODES
 * ----------------
 *   0  checked, clean.
 *   1  checked, and a test named below cannot fail.
 *   2  COULD NOT CHECK — no spec files resolved, a file would not parse, or a
 *      spec yielded zero test blocks (which means this extractor is not seeing
 *      what Playwright sees). That is a defect in the gate, and saying "your
 *      tests are fine" or "your tests are broken" would both be lies.
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const E2E_DIR = path.join(ROOT, 'apps', 'desktop', 'e2e');

const wantReport = process.argv.includes('--report');

/** exit 2 reasons, collected so the run reports all of them at once. */
const cannotCheck = [];

// ---------------------------------------------------------------------------
// Source loading
// ---------------------------------------------------------------------------

function listSpecFiles(dir) {
  if (!fs.existsSync(dir)) {
    cannotCheck.push(`spec directory does not exist: ${path.relative(ROOT, dir)}`);
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.spec.ts'))
    .map((f) => path.join(dir, f))
    .sort();
}

const sourceCache = new Map();
function parse(file) {
  if (sourceCache.has(file)) return sourceCache.get(file);
  let sf = null;
  try {
    const text = fs.readFileSync(file, 'utf8');
    sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    // ts.createSourceFile does not throw on syntax errors, it records them.
    if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
      cannotCheck.push(
        `${path.relative(ROOT, file)} has ${sf.parseDiagnostics.length} parse error(s); ` +
          'this gate cannot read it',
      );
      sf = null;
    }
  } catch (err) {
    cannotCheck.push(`${path.relative(ROOT, file)} could not be read: ${err.message}`);
  }
  sourceCache.set(file, sf);
  return sf;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function walk(node, fn) {
  fn(node);
  node.forEachChild((c) => walk(c, fn));
}

/** `expect(...)`, `expect.poll(...)`, `expect.soft(...)`. */
function isExpectCall(node) {
  if (!ts.isCallExpression(node)) return false;
  let e = node.expression;
  while (ts.isPropertyAccessExpression(e)) e = e.expression;
  return ts.isIdentifier(e) && e.text === 'expect';
}

/** `something.evaluate(...)` / `evaluateAll` / `evaluateHandle`. */
function isEvaluateCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    /^evaluate(All|Handle)?$/.test(node.expression.name.text)
  );
}

function containsFetch(node) {
  let found = false;
  walk(node, (n) => {
    if (
      ts.isCallExpression(n) &&
      ((ts.isIdentifier(n.expression) && n.expression.text === 'fetch') ||
        (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'fetch'))
    ) {
      found = true;
    }
  });
  return found;
}

/**
 * True when `node` sits inside the then- or else-branch of an `if` that is
 * itself inside `boundary`.
 *
 * A `for`/`while` body does NOT count: a loop that runs zero times is a real
 * possibility but it is not the "silently skipped assertion" shape, and
 * treating it as one flagged four legitimate tests on the first run.
 */
function isGuardedBy(node, boundary) {
  for (let p = node.parent; p && p !== boundary.parent; p = p.parent) {
    if (p.parent && ts.isIfStatement(p.parent) && (p === p.parent.thenStatement || p === p.parent.elseStatement)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Which helper functions assert, transitively, across the e2e tree
// ---------------------------------------------------------------------------

/**
 * name -> true, for every module-scope function in `file` (and in the files it
 * relatively imports) whose body contains an `expect` or a `throw`.
 *
 * `throw` counts. `openSettingsDialog` in the repaired feature-settings.spec.ts
 * asserts nothing and throws instead — which is the stronger version of the
 * same guarantee and is exactly what P0-261 asked for.
 */
const assertingHelpersCache = new Map();
function assertingHelpers(file, seen = new Set()) {
  if (assertingHelpersCache.has(file)) return assertingHelpersCache.get(file);
  if (seen.has(file)) return new Set();
  seen.add(file);

  const out = new Set();
  const sf = parse(file);
  if (!sf) {
    assertingHelpersCache.set(file, out);
    return out;
  }

  // Relative imports first, so a re-exported helper is still seen.
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier;
    if (!ts.isStringLiteral(spec) || !spec.text.startsWith('.')) continue;
    const resolved = ['.ts', '.tsx', '/index.ts'].map((ext) => path.resolve(path.dirname(file), spec.text + ext)).find((p) => fs.existsSync(p));
    if (!resolved) continue;
    for (const name of assertingHelpers(resolved, seen)) out.add(name);
  }

  const bodies = new Map();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      bodies.set(stmt.name.text, stmt.body);
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) && d.initializer.body) {
          bodies.set(d.name.text, d.initializer.body);
        }
      }
    }
  }

  // Fixed point: a helper that calls an asserting helper also asserts.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, body] of bodies) {
      if (out.has(name)) continue;
      let asserts = false;
      walk(body, (n) => {
        if (isExpectCall(n) || ts.isThrowStatement(n)) asserts = true;
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && out.has(n.expression.text)) asserts = true;
      });
      if (asserts) {
        out.add(name);
        changed = true;
      }
    }
  }

  assertingHelpersCache.set(file, out);
  return out;
}

// ---------------------------------------------------------------------------
// Test extraction
// ---------------------------------------------------------------------------

/** `test('name', fn)` and `test.only` / `test.fixme` / `test.skip`. */
function testBlocks(sf) {
  const found = [];
  walk(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    let e = n.expression;
    let modifier = null;
    if (ts.isPropertyAccessExpression(e)) {
      modifier = e.name.text;
      e = e.expression;
    }
    if (!ts.isIdentifier(e) || e.text !== 'test') return;
    if (modifier && !['only', 'skip', 'fixme', 'fail', 'slow'].includes(modifier)) return;
    const [title, fn] = n.arguments;
    if (!title) return;
    if (!fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) || !fn.body) return;
    found.push({
      // ANY expression, not just a string literal.
      //
      // This gate's first run exited 2 on `feature-a11y-dialogs.spec.ts` —
      // "0 test blocks, Playwright collects this file" — because its four tests
      // are generated in a `for` loop with template-literal titles
      // (`` test(`${overlay.trigger.source} — role, focus trap, and Escape`) ``),
      // and the extractor only accepted `ts.isStringLiteralLike`, which excludes
      // a TemplateExpression with substitutions. A whole spec file was invisible
      // to it. Filing the four tests as "unchecked" would have been wrong twice
      // over; exiting 2 and fixing the extractor is the point of the third code.
      title: ts.isStringLiteralLike(title) ? title.text : title.getText().replace(/\s+/g, ' '),
      skipped: modifier === 'skip' || modifier === 'fixme',
      body: fn.body,
      line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
    });
  });
  return found;
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

const findings = [];
const specFiles = listSpecFiles(E2E_DIR);
let testCount = 0;

if (specFiles.length === 0) {
  cannotCheck.push(`no *.spec.ts files under ${path.relative(ROOT, E2E_DIR)}`);
}

for (const file of specFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const sf = parse(file);
  if (!sf) continue;

  const helpers = assertingHelpers(file);
  const tests = testBlocks(sf);
  if (tests.length === 0) {
    cannotCheck.push(`${rel}: this gate found 0 test blocks; Playwright collects this file`);
    continue;
  }

  for (const t of tests) {
    testCount += 1;
    if (t.skipped) continue;

    const expects = [];
    const helperCalls = [];
    const fixtureFetches = [];
    walk(t.body, (n) => {
      if (isExpectCall(n)) expects.push(n);
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && helpers.has(n.expression.text)) {
        helperCalls.push(n.expression.text);
      }
      if (isEvaluateCall(n) && n.arguments.some((a) => containsFetch(a))) fixtureFetches.push(n);
    });

    const where = `${rel}:${t.line}`;

    if (expects.length === 0 && helperCalls.length === 0) {
      findings.push({
        rule: 'A',
        where,
        title: t.title,
        detail: 'no expect() and no call to a helper that asserts or throws',
      });
    } else if (expects.length > 0 && expects.every((e) => isGuardedBy(e, t.body)) && helperCalls.length === 0) {
      findings.push({
        rule: 'B',
        where,
        title: t.title,
        detail: `all ${expects.length} assertion(s) are inside an if/else whose condition is never asserted`,
      });
    }

    if (fixtureFetches.length > 0) {
      findings.push({
        rule: 'C',
        where,
        title: t.title,
        detail: `${fixtureFetches.length} test-side fetch(es) inside page.evaluate — this measures the spec's own mock`,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log(
  `spec-conditional-gate: subject: ${specFiles.length} spec file(s) under ` +
    `${path.relative(ROOT, E2E_DIR).replace(/\\/g, '/')}, ${testCount} test block(s).`,
);

if (cannotCheck.length > 0) {
  console.error('');
  console.error('spec-conditional-gate: COULD NOT CHECK (exit 2). This is a defect in the GATE,');
  console.error('not a verdict on the tests:');
  for (const r of cannotCheck) console.error('  - ' + r);
  process.exit(2);
}

if (findings.length > 0) {
  const RULES = {
    A: 'NO ASSERTION — a test with no reachable expect is not a test.',
    B: 'ONLY GUARDED ASSERTIONS — when the condition is false this reports green having checked nothing.',
    C: 'FIXTURE ECHO — a test-side fetch asserts the mock the spec configured, not the product.',
  };
  for (const rule of ['A', 'B', 'C']) {
    const hits = findings.filter((f) => f.rule === rule);
    if (!hits.length) continue;
    console.error('');
    console.error(`spec-conditional-gate: rule ${rule} — ${RULES[rule]}`);
    for (const h of hits) console.error(`  ${h.where}  "${h.title}"\n      ${h.detail}`);
  }
  console.error('');
  console.error('Fix by making the test assert on what the APP rendered. For rule B that usually');
  console.error('means the helper should THROW rather than report failure through a boolean — a');
  console.error('helper that fails quietly produces a state indistinguishable from one that');
  console.error('worked. For rule C it means asserting on the DOM, not on a response body.');
  console.error('If the surface genuinely cannot be reached from a spec, DELETE the test and say');
  console.error('why: a green light with no evidence behind it is worse than an absent one.');
  process.exit(wantReport ? 0 : 1);
}

console.log(
  `spec-conditional-gate: clean — every one of ${testCount} test block(s) has an assertion ` +
    'that is reachable, unguarded, and about the product rather than the fixture.',
);
printCoverageNote('spec-conditional-gate', [
  'SKIPPED BLOCKS. test.skip and test.fixme are passed over silently and are not in the count above.',
  'A for/while BODY IS NOT TREATED AS A GUARD. Deliberate -- treating it as one flagged four\n'
    + 'legitimate tests -- but an assertion that runs zero times in a loop passes this gate.',
  'WHETHER THE ASSERTION IS TRUE, OR STRONG. Reachable and unguarded is all that is checked; an\n'
    + 'expect(true).toBe(true) satisfies every rule here.',
  'HELPERS OUTSIDE THE e2e TREE. Assertions inside helpers count only when resolved across\n'
    + 'relative imports inside apps/desktop/e2e.',
]);
process.exit(0);
