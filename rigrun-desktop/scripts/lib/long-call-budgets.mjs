// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A CLIENT DEADLINE IS DERIVED FROM THE SERVER'S — FINISH.md P0-362.
 *
 * ===========================================================================
 * THE CLASS, AND WHY NOTHING THIS REPO OWNS COULD SEE IT
 * ===========================================================================
 * Wave 51 found two dead features whose entire cause was one missing argument
 * each. `fetchAgenticGate` inherited `apiFetch`'s `DEFAULT_TIMEOUT_MS` of 30 s
 * against an endpoint the server budgets 90 s for — measured in a packaged
 * build as a `TimeoutError` at 30,014 ms, and at 120 s as a `200 ready:true`
 * at 60,031 ms. `modelStore.pullModel` streamed a multi-gigabyte download
 * through the same default and stopped at 68 % / 2.3 GB with 17 partial blobs
 * left on disk.
 *
 * Both were invisible to the entire test suite AND to five packaged waves, and
 * not through carelessness: THIS CLASS NEEDS A SLOW REAL DEPENDENCY TO APPEAR.
 * Every unit test mocks the backend, and a stub returns in milliseconds, so a
 * behavioural test passes IDENTICALLY with the bug and without it. A packaged
 * smoke run against a small model does the same. So the gate cannot be
 * behavioural — you cannot find these by running anything. It is static, and
 * the only thing that distinguishes the bug at rest is the request OPTION
 * (P3-502) measured against what the server says it will spend.
 *
 * ===========================================================================
 * WHY THE SERVER SIDE IS DERIVED AND NOT LISTED
 * ===========================================================================
 * P0-362 states the load-bearing decision: a hand-maintained list of "slow
 * endpoints" goes stale the first time a handler gets slower, and then the gate
 * is green while the defect is back. So the server budget is read out of the Go
 * source — the `context.WithTimeout` literal inside the handler that the route
 * registration names — which is P3-361's cross-module shape: a test that reads
 * the other module and fails when the assumption expires.
 *
 * ===========================================================================
 * WHAT IS MATCHED, AND WHAT IS REFUSED
 * ===========================================================================
 * Every assertion here names the syntax it matches (P0-284). The TypeScript
 * half goes through `ts.createSourceFile` — a CallExpression cannot be a
 * sentence. The Go half goes through `stripGoComments` and `callSitesTo` from
 * `scripts/lib/go-source.mjs`, the same scanner the SSE and i18n gates use,
 * because P3-497 caught a comment reading "`sw.WriteHeaders()` is 237 lines
 * below" being indistinguishable from code that calls it. Reimplementing
 * either scanner would make this gate agree with itself rather than with the
 * tree.
 *
 * An unresolved call site is NOT a pass (P3-297: an unknown value is absent,
 * not matching). It is reported as UNCHECKED, counted, and ratcheted — never
 * folded into the clean total.
 *
 * ===========================================================================
 * THE DEPTH DECISION, MEASURED RATHER THAN ASSUMED
 * ===========================================================================
 * The server budget is taken from the handler's OWN body — call-graph depth 0.
 * That is not laziness, it is what the measurement supports. Walking one level
 * deeper reaches 38 functions from `handleImageGenGenerate` and 19 from
 * `handleChatCompletions`; two levels reaches 189 and yields a 30-minute
 * "budget" for the chat endpoint by way of `qa_runs.go`'s step timeout. A gate
 * whose findings are mostly transitive noise is a gate people learn to ignore
 * (P3-215), and both real defects were depth 0 anyway —
 * `handleOrchestratorAgenticGate` declares its 90 s in its own first statement.
 *
 * THE LIMIT IS THEREFORE REAL AND IS STATED: a budget imposed by a helper the
 * handler calls is not seen. `unreachableBudgets()` exists so the limit is
 * measured rather than merely admitted — it lists the long budgets in the tree
 * that no route handler declares directly.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

import { parseSource, templateSource } from './source-syntax.mjs';
import {
  walkGo,
  stripGoComments,
  stripGoPreservingLines,
  callSitesTo,
  splitArgs,
  goStringLiteral,
} from './go-source.mjs';

// ---------------------------------------------------------------------------
// Go durations
// ---------------------------------------------------------------------------

/** `time.X` unit -> milliseconds. */
const GO_UNIT_MS = {
  Nanosecond: 1e-6,
  Microsecond: 1e-3,
  Millisecond: 1,
  Second: 1_000,
  Minute: 60_000,
  Hour: 3_600_000,
};

/**
 * `90 * time.Second` -> 90000. Anything that is not a literal duration
 * expression returns null — an identifier is resolved by the caller against the
 * tree's constants, and a duration this cannot read stays UNKNOWN rather than
 * becoming zero. Zero would read as "the server promises nothing", which is the
 * most permissive answer available and therefore the worst possible default.
 */
export function goDurationLiteralMs(text) {
  const s = String(text).replace(/\s+/g, '');
  let m = /^(\d+)\*time\.([A-Za-z]+)$/.exec(s);
  if (m && GO_UNIT_MS[m[2]] != null) return Number(m[1]) * GO_UNIT_MS[m[2]];
  m = /^time\.([A-Za-z]+)\*(\d+)$/.exec(s);
  if (m && GO_UNIT_MS[m[1]] != null) return Number(m[2]) * GO_UNIT_MS[m[1]];
  m = /^time\.([A-Za-z]+)$/.exec(s);
  if (m && GO_UNIT_MS[m[1]] != null) return GO_UNIT_MS[m[1]];
  return null;
}

/**
 * The OFFSETS of the brace-delimited block starting at or after `from`.
 *
 * MUST BE GIVEN THE SKELETON — comments AND string literals blanked, offsets
 * preserved (`stripGoPreservingLines`). The first version of this counted
 * braces over comment-blanked source with the string literals left in, and Go
 * server code is full of braces inside strings: `"{"` in a JSON template, `{id}`
 * in a route pattern, a `{{.Field}}` in an HTML template. Every one of them is
 * an unmatched brace to a counter, so the count never returns to zero and the
 * function is DROPPED SILENTLY.
 *
 * Measured on this tree: with literals counted, `internal/server/import_handler.go`
 * indexed ONE of its two named functions and `handleImportConversation` was the
 * one missing — so `POST /api/v1/conversations/import` resolved to "handler not
 * found" and the gate could give NO VERDICT on the call site that hits it.
 * Tree-wide the reverted counter indexes 4,859 functions against 4,869.
 *
 * The count understates the harm, and the fixture shows why: a function whose
 * literal leaves the depth positive does not disappear, it EATS THE NEXT ONE.
 * `tools/qa/fixtures/p0-362-go-source-that-lies.go.txt` reproduces that on
 * demand — the reverted counter hands `handleRealSlow` a 333-character body
 * containing `handleRealStream`'s `beginSSEStream`, so a plain-JSON route is
 * reported as a streaming one. A fabricated finding and a silent pass out of
 * the same defect, which is the pair this whole file exists to make impossible.
 */
export function braceRange(skeleton, from) {
  const open = skeleton.indexOf('{', from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < skeleton.length; i += 1) {
    if (skeleton[i] === '{') depth += 1;
    else if (skeleton[i] === '}') {
      depth -= 1;
      if (depth === 0) return { start: open + 1, end: i };
    }
  }
  return null;
}

/**
 * Index every function declaration in the Go sources.
 *
 * Takes BOTH forms of the same file, which have identical offsets by
 * construction:
 *
 *   `sources`   comments blanked, STRING LITERALS INTACT. This is the body the
 *               callers read, because `"text/event-stream"` and a route pattern
 *               are literals and blanking them would blind the stream signal.
 *   `skeletons` comments AND literals blanked. Structure only — this is what the
 *               brace counter is allowed to see.
 *
 * A route registration names `s.handleFoo`, and this tree has no two receivers
 * carrying the same handler name. If it ever does, both bodies are indexed under
 * the name and the MAXIMUM budget wins — which errs toward asking the client for
 * more time rather than less.
 *
 * @returns {Map<string, Array<{file: string, body: string, recv: string}>>}
 */
export function indexGoFunctions(sources, skeletons) {
  const out = new Map();
  for (const [file, src] of sources) {
    const skeleton = skeletons.get(file);
    if (skeleton == null || skeleton.length !== src.length) {
      throw new Error(
        `long-call-budgets: ${file} has no offset-aligned skeleton (${src.length} vs ` +
          `${skeleton == null ? 'missing' : skeleton.length}). Slicing a body out of one string ` +
          'with offsets measured in another attributes code to the wrong function, so this ' +
          'refuses rather than guessing.',
      );
    }
    const re = /func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_]\w*)\s*\(/g;
    let m;
    while ((m = re.exec(skeleton))) {
      const range = braceRange(skeleton, m.index + m[0].length);
      if (range == null) continue;
      if (!out.has(m[2])) out.set(m[2], []);
      out.get(m[2]).push({
        file,
        body: src.slice(range.start, range.end),
        skeleton: skeleton.slice(range.start, range.end),
        recv: (m[1] || '').trim(),
      });
    }
  }
  return out;
}

/**
 * Every identifier in the tree that names a duration, so `CodeModePlanningBudget`
 * and `discoverySweepTimeout` resolve to numbers instead of being refused.
 *
 * Two shapes, both DECLARATION SYNTAX rather than prose: a const/var whose
 * initialiser is a duration literal, and a function whose `return` is one
 * (`generationTimeout()`).
 */
export function indexGoDurations(sources, functions) {
  const out = new Map();
  for (const [, src] of sources) {
    const re = /(?:^|[\n;])[ \t]*(?:const[ \t]+|var[ \t]+)?([A-Za-z_]\w*)[ \t]+(?:time\.Duration[ \t]*)?=[ \t]*([^\n]+)/g;
    let m;
    while ((m = re.exec(src))) {
      const ms = goDurationLiteralMs(m[2].trim());
      if (ms != null) out.set(m[1], ms);
    }
  }
  for (const [name, decls] of functions) {
    if (out.has(name)) continue;
    for (const d of decls) {
      const m = /\breturn\s+([^\n]+)/.exec(d.body);
      if (!m) continue;
      const ms = goDurationLiteralMs(m[1].trim());
      if (ms != null) out.set(name, ms);
    }
  }
  return out;
}

/** A parent context that is NOT the request's — background work outlives the response. */
const GO_DETACHED_CTX = /^context\.(Background|TODO)\(\)$/;

/**
 * Every `context.WithTimeout` in one function body, with its parent context and
 * its duration in ms (null when the duration could not be resolved).
 */
export function goTimeoutsIn(body, durations = new Map()) {
  const out = [];
  for (const site of callSitesTo(body, 'WithTimeout', 'method')) {
    const args = splitArgs(site.args);
    if (args.length < 2) continue;
    const parent = args[0].replace(/\s+/g, '');
    const raw = args[1].replace(/\s+/g, '');
    let ms = goDurationLiteralMs(raw);
    if (ms == null) {
      const bare = raw.replace(/\(\)$/, '');
      ms = durations.get(bare) ?? durations.get(bare.split('.').pop()) ?? null;
    }
    out.push({ parent, raw, ms, detached: GO_DETACHED_CTX.test(parent) });
  }
  return out;
}

/**
 * Does this handler body STREAM its response?
 *
 * `streaming: true` is NOT derivable from a `context.WithTimeout` literal, and
 * that is the third judgement call P0-362 names. `handlePullModel` — the whole
 * of P0-361 — has NO `WithTimeout` at all: it sets `text/event-stream`, takes
 * an `http.Flusher`, and calls `beginSSEStream` to lift itself off the absolute
 * `serverWriteTimeout`. So the stream needs its own signal, and the Go source
 * already carries three, each of them syntax rather than prose:
 *
 *   - a call to `beginSSEStream` / `streaming.BeginStream`, the marker
 *     `sse_path_census_test.go` already treats as the definition of an armed
 *     streaming path in this tree;
 *   - a `"text/event-stream"` STRING LITERAL, which survives `stripGoComments`
 *     by design and therefore cannot have come from a comment;
 *   - a `data: ` SSE frame written with `fmt.Fprintf(w, "data: …`, the literal
 *     the Go census itself keys on.
 */
export function goStreamsIn(body) {
  const reasons = [];
  if (callSitesTo(body, 'beginSSEStream', 'func').length) reasons.push('beginSSEStream');
  if (callSitesTo(body, 'BeginStream', 'method').length) reasons.push('streaming.BeginStream');
  if (body.includes('"text/event-stream"')) reasons.push('sets Content-Type: text/event-stream');
  if (/fmt\.Fprintf\(\s*\w+\s*,\s*"data: /.test(body)) reasons.push('writes `data: ` SSE frames');
  return [...new Set(reasons)];
}

// ---------------------------------------------------------------------------
// Go routes
// ---------------------------------------------------------------------------

/** The four registration spellings this server uses. All are method calls. */
const GO_ROUTE_REGISTRARS = ['route', 'routeHandler', 'HandleFunc', 'Handle'];

/** `POST /v1/x` -> {method:'POST', path:'/v1/x'}; `/v1/x` -> {method:null, …}. */
export function splitGoPattern(pattern) {
  const m = /^([A-Z]+)\s+(\/.*)$/.exec(pattern);
  if (m) return { method: m[1], path: m[2] };
  if (pattern.startsWith('/')) return { method: null, path: pattern };
  return null;
}

/**
 * The handler function names an expression can reach.
 *
 * A registration is very often wrapped —
 * `sandboxScope(http.HandlerFunc(svc.handleSandboxExec))` — so the innermost
 * name is what matters, but THE WRAPPERS ARE KEPT TOO: a middleware that
 * imposes its own `context.WithTimeout` bounds the request just as hard as the
 * handler does, and dropping it would understate the server's own deadline.
 * Names that index no function (`http.HandlerFunc`) contribute nothing.
 */
export function handlerNamesIn(expr) {
  const out = [];
  const re = /(?:^|[^A-Za-z0-9_])(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)/g;
  let m;
  while ((m = re.exec(expr))) out.push(m[1]);
  return [...new Set(out)];
}

/** Every route registration in the Go tree, with its pattern and handler expression. */
/**
 * The string values a Go expression can take, given the bindings in scope.
 *
 * THE CONCATENATION RULE IS NOT OPTIONAL, and P3-488 is why: the data-dir
 * detector found 1 of 5 real offenders because it could not see
 * `homeDir + "/.rigrun/audit"`. The identical blind spot here is
 *
 *     for _, prefix := range []string{"/v1", "/api/v1"} {
 *         mux.HandleFunc("POST "+prefix+"/projects", svc.handleCreateProject)
 *
 * which is how `projects` (14 routes) and `fileapi` (12) register EVERYTHING
 * they serve. A literal-only reader returns null for all 26 and the whole
 * Projects store and the chunked-upload path come back as "no Go route
 * matches" — twelve live call sites on which the gate would have had no
 * opinion at all, while looking clean.
 *
 * Returns every value the expression can take, so one registration inside a
 * two-element range loop yields both spellings, exactly as the mux sees them.
 */
export function goStringValues(expr, bindings) {
  let values = [''];
  for (const term of expr.split('+')) {
    const t = term.trim();
    const lit = goStringLiteral(t);
    const options = lit != null ? [lit] : bindings.get(t);
    if (!options || options.length === 0) return [];
    const next = [];
    for (const v of values) for (const o of options) next.push(v + o);
    values = next;
  }
  return values;
}

/**
 * String bindings visible inside one function body: `x := "lit"` and the range
 * variable of `for _, x := range []string{…}`. Both are DECLARATION SYNTAX.
 */
export function goStringBindings(body) {
  const out = new Map();
  const range = /for\s+[\w,\s]*?\b([A-Za-z_]\w*)\s*:=\s*range\s*\[\]string\{([^}]*)\}/g;
  let m;
  while ((m = range.exec(body))) {
    const vals = splitArgs(m[2])
      .map((a) => goStringLiteral(a))
      .filter((v) => v != null);
    if (vals.length) out.set(m[1], vals);
  }
  const assign = /(?:^|[\n;{]|\s)([A-Za-z_]\w*)\s*:?=\s*("(?:[^"\\]|\\.)*")/g;
  while ((m = assign.exec(body))) {
    if (out.has(m[1])) continue;
    const v = goStringLiteral(m[2]);
    if (v != null) out.set(m[1], [v]);
  }
  return out;
}

/**
 * Every route registration in the Go tree, with its pattern and handler
 * expression.
 *
 * Walks FUNCTION BODIES rather than whole files, because the prefix a
 * registration concatenates is bound by a `for … range` in the same body, and a
 * file-wide scan has no scope to resolve it against.
 */
export function goRoutes(functions) {
  const out = [];
  const seen = new Set();
  for (const [, decls] of functions) {
    for (const decl of decls) {
      const bindings = goStringBindings(decl.body);
      for (const fn of GO_ROUTE_REGISTRARS) {
        for (const site of callSitesTo(decl.body, fn, 'method')) {
          const args = splitArgs(site.args);
          if (args.length < 2) continue;
          for (const pattern of goStringValues(args[0], bindings)) {
            const split = splitGoPattern(pattern);
            if (!split) continue;
            const key = `${decl.file}\0${pattern}\0${args[1]}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ file: decl.file, registrar: fn, pattern, ...split, handlerExpr: args[1] });
          }
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The Go side, assembled
// ---------------------------------------------------------------------------

function buildGoModel(sources, skeletons) {
  const functions = indexGoFunctions(sources, skeletons);
  const durations = indexGoDurations(sources, functions);
  const routes = goRoutes(functions);
  return { sources, skeletons, functions, durations, routes };
}

/**
 * Read the Go server and return {sources, skeletons, routes, functions, durations}.
 *
 * `_test.go` is excluded: a test's timeout is the test's, not the product's.
 */
export function readGoServer(goRoot) {
  const files = walkGo(goRoot).filter((f) => !f.endsWith('_test.go'));
  const raw = {};
  for (const f of files) {
    const rel = path.relative(goRoot, f).split(path.sep).join('/');
    raw[rel] = fs.readFileSync(f, 'utf8');
  }
  return buildGoModelFromSources(raw);
}

/** The same model from an in-memory {path: rawSource} map — this is what fixtures drive. */
export function buildGoModelFromSources(raw) {
  const sources = new Map();
  const skeletons = new Map();
  for (const [k, v] of Object.entries(raw)) {
    sources.set(k, stripGoComments(v));
    skeletons.set(k, stripGoPreservingLines(v));
  }
  return buildGoModel(sources, skeletons);
}

/**
 * What the server says it will spend on one route, and whether it streams.
 *
 * DEPTH 0 — the handler's own body. See the header for the measurement behind
 * that choice and the limit it accepts.
 */
export function serverBudgetFor(model, route) {
  let ms = 0;
  let source = null;
  const unknown = [];
  const streams = [];
  let resolved = false;
  for (const name of handlerNamesIn(route.handlerExpr)) {
    for (const decl of model.functions.get(name) || []) {
      resolved = true;
      for (const t of goTimeoutsIn(decl.body, model.durations)) {
        if (t.detached) continue;
        if (t.ms == null) unknown.push(`${name}: context.WithTimeout(${t.parent}, ${t.raw})`);
        else if (t.ms > ms) {
          ms = t.ms;
          source = `${decl.file} — ${name}: context.WithTimeout(${t.parent}, ${t.raw})`;
        }
      }
    }
  }
  return { ms, source, unknown, resolved };
}

/**
 * Every callee name in a Go function body. Used only by the STREAM walk.
 */
function goCalleesIn(body) {
  const out = new Set();
  const re = /(?:^|[^A-Za-z0-9_.])(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = re.exec(body))) out.add(m[2]);
  return out;
}

/**
 * Does this route stream — the handler itself, or one level of delegation?
 *
 * THE DEPTH HERE IS ONE, AND THE BUDGET'S IS ZERO, BECAUSE THE TWO SIGNALS
 * BEHAVE DIFFERENTLY UNDER THE SAME WALK. Measured on this tree:
 *
 *   budget, depth 1   `handleImageGenGenerate` reaches 38 functions and
 *                     `handleChatCompletions` 19; at depth 2 the chat endpoint
 *                     inherits a THIRTY-MINUTE "budget" from `qa_runs.go`. That
 *                     is a fabricated number attached to the busiest route in
 *                     the product, so the budget walk stays at depth 0.
 *   stream, depth 1   6 routes -> 7. The single addition is
 *                     `POST /v1/chat/completions`, which reaches
 *                     `handleStreamingCompletion` and its `beginSSEStream`, and
 *                     which is the most-used streaming path in the product.
 *                     ZERO false positives in the delta, audited entry by entry
 *                     (WAVES: a newly un-blinded gate's first output is a claim
 *                     about the gate).
 *
 * A boolean does not accumulate the way a maximum does, which is the whole
 * asymmetry: one more level of reach can only find the marker or not find it,
 * where one more level of reach on a MAX finds the largest unrelated number in
 * the subtree.
 */
export function serverStreamsFor(model, route, maxDepth = 1) {
  const seen = new Set();
  const queue = handlerNamesIn(route.handlerExpr).map((n) => [n, 0]);
  const out = [];
  while (queue.length) {
    const [name, depth] = queue.shift();
    if (seen.has(name) || depth > maxDepth) continue;
    seen.add(name);
    for (const decl of model.functions.get(name) || []) {
      for (const why of goStreamsIn(decl.body)) out.push(`${name} ${why}`);
      if (depth < maxDepth) {
        for (const callee of goCalleesIn(decl.body)) if (!seen.has(callee)) queue.push([callee, depth + 1]);
      }
    }
  }
  return [...new Set(out)];
}

/**
 * Long budgets in the tree that NO route handler declares directly.
 *
 * This is the depth-0 limit, measured. Every entry is a deadline a request can
 * hit that this gate cannot attribute to a route — so the number is the size of
 * the blind spot, stated rather than assumed away.
 */
export function unreachableBudgets(model, thresholdMs) {
  const declared = new Set();
  for (const r of model.routes) for (const n of handlerNamesIn(r.handlerExpr)) declared.add(n);
  const out = [];
  for (const [name, decls] of model.functions) {
    if (declared.has(name)) continue;
    for (const d of decls) {
      for (const t of goTimeoutsIn(d.body, model.durations)) {
        if (t.detached || t.ms == null || t.ms <= thresholdMs) continue;
        out.push({ fn: name, file: d.file, ms: t.ms, raw: t.raw });
      }
    }
  }
  return out.sort((a, b) => b.ms - a.ms);
}

// ---------------------------------------------------------------------------
// The TypeScript side
// ---------------------------------------------------------------------------

/**
 * The two client defaults, READ OUT OF `lib/api.ts` RATHER THAN RESTATED.
 *
 * P3-206's rule. A gate that hardcodes `30_000` keeps passing on the day
 * somebody changes the default, and the one number the whole gate is
 * calibrated against would then be a number that exists nowhere in the product.
 */
export function clientDefaultsFrom(apiSourceText, file = 'api.ts') {
  const sf = parseSource(file, apiSourceText);
  /** @type {{ DEFAULT_TIMEOUT_MS?: number, STREAMING_TIMEOUT_MS?: number }} */
  const out = {};
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      if (n.name.text === 'DEFAULT_TIMEOUT_MS' || n.name.text === 'STREAMING_TIMEOUT_MS') {
        const v = numericValueOf(n.initializer);
        if (v != null) out[n.name.text] = v;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** A numeric expression this gate will read: `30_000`, `5 * 60_000`, `2 * 60 * 1000`. */
export function numericValueOf(node) {
  if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, ''));
  if (ts.isParenthesizedExpression(node)) return numericValueOf(node.expression);
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken ||
      node.operatorToken.kind === ts.SyntaxKind.PlusToken)
  ) {
    const l = numericValueOf(node.left);
    const r = numericValueOf(node.right);
    if (l == null || r == null) return null;
    return node.operatorToken.kind === ts.SyntaxKind.AsteriskToken ? l * r : l + r;
  }
  return null;
}

/** Module-scope `const X = <literal>` in one file: numeric and string maps. */
function fileConstants(sf) {
  const nums = new Map();
  const strs = new Map();
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const num = numericValueOf(n.initializer);
      if (num != null) nums.set(n.name.text, num);
      if (ts.isStringLiteral(n.initializer)) strs.set(n.name.text, n.initializer.text);
      else if (ts.isNoSubstitutionTemplateLiteral(n.initializer)) strs.set(n.name.text, n.initializer.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { nums, strs };
}

/**
 * Does this file get `apiFetch`/`apiFetchRaw` from the transport module?
 *
 * The non-conflation guard. A bare identifier match would count a locally
 * declared helper of the same name as a transport call site, and would then
 * report a budget defect in code that never touches `apiFetch`. An
 * ImportSpecifier is syntax; a mention in a comment is not, which is the whole
 * of P0-284. It also carries the alias: `import { apiFetch as call }` is still
 * a transport call site under a different name.
 */
export function transportImportsIn(sf) {
  const names = new Set();
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      if (/(^|\/)lib\/api$/.test(spec) || /(^|\/)api$/.test(spec)) {
        const bindings = n.importClause && n.importClause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName || el.name).text;
            if (imported === 'apiFetch' || imported === 'apiFetchRaw') names.add(el.name.text);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/** The path argument, with every `${…}` span collapsed to a single `*`. */
function pathArgumentOf(node, consts) {
  if (ts.isStringLiteral(node)) return { text: node.text, how: 'literal' };
  if (ts.isNoSubstitutionTemplateLiteral(node)) return { text: node.text, how: 'literal' };
  if (ts.isTemplateExpression(node)) {
    return { text: templateSource(node).replace(/\$\{[^}]*\}/g, '*'), how: 'template' };
  }
  if (ts.isIdentifier(node) && consts.strs.has(node.text)) {
    return { text: consts.strs.get(node.text), how: `file-constant ${node.text}` };
  }
  return { text: null, how: 'unresolved', expr: node.getText() };
}

/**
 * Every `apiFetch` / `apiFetchRaw` call site in one source file.
 *
 * `baseUrl` decides the prefix, and the three cases are the three the transport
 * itself implements (`apiFetch`'s `baseUrl ?? getApiBaseLive()`):
 *
 *   absent            -> `/api/v1`, the chat-engine prefix
 *   getFileApiBase()  -> `/v1`, the OpenAI-compatible prefix
 *   anything else     -> `''`; the caller passed a backend ROOT (`getBackendUrl()`,
 *                        a saved base, or `''` for an already-absolute URL), so
 *                        the path argument already carries the whole server
 *                        path. Measured: all 15 such sites in this tree pass a
 *                        bare root together with a `/v1/…` or `/health` path.
 */
export function apiCallSitesIn(file, text) {
  const sf = parseSource(file, text);
  const names = transportImportsIn(sf);
  if (names.size === 0) return [];
  const consts = fileConstants(sf);
  const out = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && names.has(n.expression.text)) {
      const [pathArg, optsArg] = n.arguments;
      const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
      const site = {
        file,
        line,
        callee: n.expression.text,
        path: null,
        pathHow: 'missing',
        pathExpr: null,
        prefix: '/api/v1',
        prefixHow: 'default',
        method: 'GET',
        methodHow: 'default',
        timeoutMs: null,
        timeoutHow: 'none',
        streaming: false,
        streamingHow: 'absent',
        optionsHow: 'absent',
      };
      if (pathArg) {
        const p = pathArgumentOf(pathArg, consts);
        site.path = p.text;
        site.pathHow = p.how;
        site.pathExpr = p.expr ?? null;
      }
      if (optsArg && ts.isObjectLiteralExpression(optsArg)) {
        site.optionsHow = 'object';
        for (const prop of optsArg.properties) {
          if (ts.isSpreadAssignment(prop)) {
            site.optionsHow = `spread (${prop.expression.getText()})`;
            continue;
          }
          const key = prop.name && ts.isIdentifier(prop.name) ? prop.name.text : null;
          if (!key) continue;
          if (ts.isShorthandPropertyAssignment(prop)) {
            if (key === 'baseUrl') {
              site.prefix = '';
              site.prefixHow = 'root (shorthand baseUrl)';
            } else if (key === 'timeoutMs') {
              site.timeoutHow = 'shorthand-unresolved';
            } else if (key === 'streaming') {
              site.streamingHow = 'shorthand-unresolved';
            } else if (key === 'method') {
              site.method = null;
              site.methodHow = 'shorthand-unresolved';
            }
            continue;
          }
          if (!ts.isPropertyAssignment(prop)) continue;
          const init = prop.initializer;
          if (key === 'baseUrl') {
            const t = init.getText();
            if (/getFileApiBase\(\)/.test(t)) {
              site.prefix = '/v1';
              site.prefixHow = 'getFileApiBase()';
            } else {
              site.prefix = '';
              site.prefixHow = `root (${t})`;
            }
          } else if (key === 'method') {
            if (ts.isStringLiteral(init)) {
              site.method = init.text.toUpperCase();
              site.methodHow = 'literal';
            } else {
              site.method = null;
              site.methodHow = `unresolved (${init.getText()})`;
            }
          } else if (key === 'timeoutMs') {
            const v = numericValueOf(init);
            if (v != null) {
              site.timeoutMs = v;
              site.timeoutHow = 'literal';
            } else if (ts.isIdentifier(init) && consts.nums.has(init.text)) {
              site.timeoutMs = consts.nums.get(init.text);
              site.timeoutHow = `file-constant ${init.text}`;
            } else {
              site.timeoutHow = `unresolved (${init.getText()})`;
            }
          } else if (key === 'streaming') {
            if (init.kind === ts.SyntaxKind.TrueKeyword) {
              site.streaming = true;
              site.streamingHow = 'true';
            } else if (init.kind === ts.SyntaxKind.FalseKeyword) {
              site.streamingHow = 'false';
            } else {
              site.streamingHow = `unresolved (${init.getText()})`;
            }
          }
        }
      } else if (optsArg) {
        site.optionsHow = `non-literal (${optsArg.getText().replace(/\s+/g, ' ').slice(0, 60)})`;
      }
      out.push(site);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The full server path a call site addresses, or null when it cannot be resolved. */
export function requestPathOf(site) {
  if (site.path == null) return null;
  if (/^[a-z]+:\/\//i.test(site.path)) return null;
  if (!site.path.startsWith('/')) return null;
  const joined = `${site.prefix}${site.path}`;
  return joined.split('?')[0].split('#')[0];
}

/**
 * `/api/v1/x` and `/v1/x` are the SAME route — `routeHandler` in server.go
 * registers both spellings from one call, and the `/api` one very often never
 * appears in the source at all. Folding them is reading the server's own alias
 * rule, not a convenience.
 */
export function canonicalPath(p) {
  const s = p.replace(/\/+$/, '') || '/';
  return s.startsWith('/api/v1/') || s === '/api/v1' ? s.replace('/api', '') : s;
}

/**
 * Does a client path match a Go 1.22 ServeMux pattern?
 *
 * Segment by segment, which is the middle ground P0-362 asks for. A Go `{x}`
 * matches one segment and `{x...}` matches the rest; a client `*` — which is
 * where a `${…}` span was — matches within one segment. Matching on raw
 * substrings would make `/v1/models` match `/v1/models/local/pull`; matching on
 * exact equality would make every interpolated path in the tree silently cover
 * nothing, which is the vacuous-gate failure wearing a different hat.
 */
export function pathMatchesPattern(clientPath, pattern) {
  const c = canonicalPath(clientPath).split('/');
  const g = canonicalPath(pattern).split('/');
  for (let i = 0; i < g.length; i += 1) {
    if (/^\{[^}]*\.\.\.\}$/.test(g[i])) return true;
    if (i >= c.length) return false;
    if (/^\{[^}]*\}$/.test(g[i])) continue;
    if (c[i] === g[i]) continue;
    if (!c[i].includes('*')) return false;
    const re = new RegExp(
      `^${c[i]
        .split('*')
        .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]*')}$`,
    );
    if (!re.test(g[i])) return false;
  }
  return c.length === g.length;
}

/** Every Go route a call site could be addressing. */
export function routesFor(model, site) {
  const p = requestPathOf(site);
  if (p == null) return [];
  return model.routes.filter(
    (r) =>
      (site.method == null || r.method == null || r.method === site.method) &&
      pathMatchesPattern(p, r.path),
  );
}

// ---------------------------------------------------------------------------
// The audit
// ---------------------------------------------------------------------------

/**
 * Directories that are build output rather than source. A gate that walks
 * `.next-e2e/dev` finds nine COMPILED copies of every call site and reports
 * each one as a separate defect in a file nobody can edit.
 */
const TS_SKIP_DIRS = new Set([
  'node_modules',
  'out',
  'out-qa',
  'out-demo',
  'dist',
  'dist-electron',
  'release',
  'coverage',
  'playwright-report',
  'test-results',
  'test-output',
  'storybook-static',
]);

const TS_TEST_FILE = /(^|\/)__tests__\/|\.(test|spec|stories)\.(tsx?|jsx?)$/;

/**
 * NON-VACUITY FLOORS — the point at which this gate stops having a subject.
 *
 * P3-499's rule, and its exact reasoning: "fewer than five packages found is
 * COULD NOT CHECK, because that is the flat-glob failure returning". These are
 * not thresholds on the product. They are thresholds on the INSTRUMENT, set
 * roughly half of what the tree measures today (340 routes, 4,869 functions,
 * 157 call sites), so that ordinary movement never touches them and a scanner
 * that has stopped matching always does.
 *
 * They are floors rather than a ratchet on purpose. P3-215: a gate that goes
 * red on progress is one people learn to ignore, and a client that legitimately
 * loses ten call sites should not have to edit this file.
 */
export const MIN_GO_ROUTES = 150;
export const MIN_GO_FUNCTIONS = 2_000;
export const MIN_CALL_SITES = 70;

function walkTs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (TS_SKIP_DIRS.has(e.name) || e.name.startsWith('.next')) continue;
      walkTs(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * WHY THERE ARE THREE VERDICTS AND NOT TWO, and why the failing one is
 * SILENCE rather than "the client budget is too small".
 *
 * The first draft of this gate asserted `client > server` for every resolved
 * call site. It produced five failures, and auditing them one by one — a newly
 * un-blinded gate's first output is a claim about the GATE — showed that one of
 * the five is a DELIBERATE, DOCUMENTED product decision:
 *
 *     // Section 9 fixes the probe timeout at 45s per model. Four endpoints with
 *     // three models each is nine minutes in the worst case, which no user will
 *     // sit through, so this caps the wait at three minutes and the UI reports a
 *     // timeout as a timeout rather than as "nothing found".
 *     export const SWEEP_TIMEOUT_MS = 180_000;
 *
 * The server budgets 300 s for that sweep. The client deliberately waits 180 s
 * and has UI behind the decision. A gate that fails that is a gate somebody
 * deletes, and P0-362's own wording never asked for it: it says fail a call site
 * "whose server-side handler budgets longer than THE CLIENT DEFAULT" — the
 * default, not the caller's choice. The defect in P0-360 and P0-361 was never
 * that a number was small. It was that NOBODY CHOSE ONE.
 *
 * So the rules are:
 *
 *   SILENT   the route is slow or streams, and the call site passed neither
 *            `timeoutMs` nor `streaming`. It inherited 30 s from a transport
 *            that knows nothing about the endpoint. FAILS — there is no
 *            judgement here to respect.
 *   SHORT    the route streams and the declared budget is under
 *            STREAMING_TIMEOUT_MS. A stream declared as a 40-second request is
 *            the P0-361 defect with an argument in front of it. FAILS.
 *   TIED     the declared budget EQUALS the server's exactly. P3-501: "a client
 *            deadline equal to the server's inner budget is a race the client
 *            loses" — it can only ever cut off a request that was about to
 *            succeed. Nobody chooses a tie; a tie is what mirroring the
 *            server's constant looks like. FAILS, and needs no list to detect.
 *   DECLARED anything else the caller asked for, printed WITH the server's
 *            number beside it so a reader of a clean run can still see a 180 s
 *            client against a 300 s server and decide. The gate does not grade
 *            it, and says so.
 */
export function auditTree({ repoRoot, goRoot, roots, apiSourcePath }) {
  const blockers = [];
  const model = readGoServer(goRoot);

  /** @type {{ DEFAULT_TIMEOUT_MS?: number, STREAMING_TIMEOUT_MS?: number }} */
  let defaults = {};
  try {
    defaults = clientDefaultsFrom(fs.readFileSync(apiSourcePath, 'utf8'), apiSourcePath);
  } catch (err) {
    blockers.push(`could not read the transport module at ${apiSourcePath}: ${err.message}`);
  }
  const DEFAULT_MS = defaults.DEFAULT_TIMEOUT_MS;
  const STREAM_MS = defaults.STREAMING_TIMEOUT_MS;
  if (typeof DEFAULT_MS !== 'number' || typeof STREAM_MS !== 'number') {
    blockers.push(
      'DEFAULT_TIMEOUT_MS / STREAMING_TIMEOUT_MS could not be read out of the transport module. ' +
        'Every verdict below is calibrated against those two numbers, so there are no verdicts.',
    );
  }

  const files = [];
  for (const r of roots) walkTs(path.join(repoRoot, r), files);

  const sites = [];
  for (const abs of files) {
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    if (TS_TEST_FILE.test(rel)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (!text.includes('apiFetch')) continue;
    try {
      sites.push(...apiCallSitesIn(rel, text));
    } catch (err) {
      blockers.push(`${rel} would not parse: ${err.message}`);
    }
  }

  // NON-VACUITY. P3-499: a census that has lost its subject says so rather than
  // reporting clean. Each floor is far below the measured count and exists only
  // to catch the instrument breaking — a walk that resolves to a directory that
  // does not exist, a scanner that stops matching, a rename of `apiFetch`.
  if (model.routes.length < MIN_GO_ROUTES) {
    blockers.push(
      `only ${model.routes.length} Go route registrations found (floor ${MIN_GO_ROUTES}). ` +
        'The route scanner has lost its subject; every "no route matches" below would be the ' +
        'scanner, not the client.',
    );
  }
  if (model.functions.size < MIN_GO_FUNCTIONS) {
    blockers.push(
      `only ${model.functions.size} Go functions indexed (floor ${MIN_GO_FUNCTIONS}). ` +
        'Handler bodies are what the budgets are read from.',
    );
  }
  if (sites.length < MIN_CALL_SITES) {
    blockers.push(
      `only ${sites.length} apiFetch/apiFetchRaw call sites found (floor ${MIN_CALL_SITES}). ` +
        'That is the walk or the import guard failing, not the product shedding call sites.',
    );
  }

  const violations = [];
  const unchecked = [];
  const declared = [];
  const clean = [];

  if (blockers.length === 0) {
    for (const site of sites) {
      const requestPath = requestPathOf(site);
      if (requestPath == null) {
        unchecked.push({ site, why: `path not resolvable (${site.pathHow}${site.pathExpr ? `: ${site.pathExpr}` : ''})` });
        continue;
      }
      if (site.timeoutHow.startsWith('unresolved') || site.timeoutHow === 'shorthand-unresolved') {
        unchecked.push({ site, why: `client budget not resolvable: timeoutMs ${site.timeoutHow}` });
        continue;
      }
      if (site.streamingHow.startsWith('unresolved') || site.streamingHow === 'shorthand-unresolved') {
        unchecked.push({ site, why: `client budget not resolvable: streaming ${site.streamingHow}` });
        continue;
      }
      const matches = routesFor(model, site);
      if (matches.length === 0) {
        unchecked.push({ site, why: `no Go route matches ${site.method ?? 'ANY'} ${requestPath}` });
        continue;
      }

      let serverMs = 0;
      let serverSource = null;
      const unknownDurations = [];
      const streamsAlways = [];
      const streamsMaybe = [];
      const unresolvedHandlers = [];
      for (const route of matches) {
        const b = serverBudgetFor(model, route);
        if (!b.resolved) unresolvedHandlers.push(`${route.pattern} -> ${route.handlerExpr.replace(/\s+/g, ' ')}`);
        unknownDurations.push(...b.unknown);
        if (b.ms > serverMs) {
          serverMs = b.ms;
          serverSource = b.source;
        }
        // UNCONDITIONAL vs CONDITIONAL streaming, and the distinction is
        // structural rather than a list. A handler that opens the stream IN ITS
        // OWN BODY streams every time it is called; a handler that reaches
        // `beginSSEStream` only through a delegate chose to, on evidence the
        // caller supplied. Measured on this tree the correspondence is exact:
        // six handlers stream at depth 0 and all six always stream, and the one
        // that appears only at depth 1 -- `handleChatCompletions` ->
        // `handleStreamingCompletion` -- is genuinely conditional. Failing on
        // the depth-1 set would have reported `onboarding.tsx`'s reachability
        // probe, which posts `"stream": false` and asks for one token, as a
        // streaming defect.
        streamsAlways.push(...serverStreamsFor(model, route, 0));
        streamsMaybe.push(...serverStreamsFor(model, route, 1));
      }

      const clientMs = site.timeoutMs ?? (site.streaming ? STREAM_MS : DEFAULT_MS);
      const declaredBudget = site.timeoutMs != null || site.streaming;
      const streaming = streamsAlways.length > 0;

      if (unresolvedHandlers.length && serverMs === 0 && streamsAlways.length === 0) {
        unchecked.push({ site, why: `handler body not found for ${unresolvedHandlers.join(', ')}` });
        continue;
      }
      if (unknownDurations.length && !declaredBudget) {
        unchecked.push({
          site,
          why: `server budget not readable: ${[...new Set(unknownDurations)].join(', ')}`,
        });
        continue;
      }

      const row = {
        site,
        requestPath,
        clientMs,
        serverMs,
        serverSource,
        streaming,
        streamReasons: [...new Set(streamsAlways)],
        mayStreamReasons: [...new Set(streamsMaybe)],
        matched: matches.map((m) => m.pattern),
      };

      if (!declaredBudget && (streaming || serverMs > DEFAULT_MS)) {
        violations.push({
          ...row,
          rule: 'SILENT',
          detail: streaming
            ? `the handler streams (${row.streamReasons.join('; ')}) and this call declared neither timeoutMs nor streaming, so it inherited ${DEFAULT_MS} ms`
            : `the handler budgets ${serverMs} ms (${serverSource}) and this call declared nothing, so it inherited ${DEFAULT_MS} ms`,
        });
        continue;
      }
      if (streaming && clientMs < STREAM_MS) {
        violations.push({
          ...row,
          rule: 'SHORT',
          detail: `the handler streams (${row.streamReasons.join('; ')}) but the declared budget is ${clientMs} ms, under the transport's own STREAMING_TIMEOUT_MS of ${STREAM_MS} ms`,
        });
        continue;
      }
      if (serverMs > 0 && clientMs === serverMs) {
        violations.push({
          ...row,
          rule: 'TIED',
          detail: `the client deadline is EXACTLY the server's ${serverMs} ms (${serverSource}). A tie can only ever cut off a request that was about to succeed (P3-501)`,
        });
        continue;
      }
      if (declaredBudget) declared.push(row);
      else clean.push(row);
    }
  }

  return {
    model,
    defaults,
    sites,
    violations,
    unchecked,
    declared,
    clean,
    blockers,
    unreachable: blockers.length ? [] : unreachableBudgets(model, DEFAULT_MS),
  };
}
