// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-920 -- a query parameter the client sends and the server has
 * never read.
 *
 * WHY THIS EXISTS
 * ===============
 * `listAllConversationIds` paged with `?limit=50&cursor=<id>`. The handler for
 * GET /api/v1/conversations reads **`after`** -- `parseChatCursor`,
 * `internal/server/chat_handlers.go:51` -- and `paginateMetas` leaves its start
 * index at 0 when `after` is empty. An unread parameter is not an error on
 * either side of the wire. It is silence. So every request returned PAGE ONE
 * with the same non-empty `next_cursor`, the loop ran its full 500-iteration
 * bound, and "Export all data" and "Delete all conversations" both operated on
 * the same 50 ids, 500 times over, and reported success.
 *
 * THE PART THAT MAKES IT A GATE RATHER THAN A FIX
 * ===============================================
 * Read the doc comment the defect was written underneath. It describes THIS
 * DEFECT BEING FIXED ONCE ALREADY -- "deleted at most 50, then emptied the
 * sidebar and reported success" -- and closes with "leaving the second to
 * re-derive it is how the first one got written". The fix then re-derived the
 * parameter name instead of importing `CONVERSATION_CURSOR_PARAM`, which
 * already existed, three directories away, with the correct spelling and the
 * same reasoning attached.
 *
 * A comment warning against a mistake, directly above that mistake, is the
 * strongest available evidence that prose does not prevent defects. So the
 * client's paging parameters are now CHECKED AGAINST THE GO HANDLER'S ACTUAL
 * READS -- P3-361's shape, one module wider.
 *
 * WHY A LIST OF PARAMETER NAMES WOULD BE THE SAME DEFECT ONE LEVEL UP
 * ==================================================================
 * The obvious gate is an allow-list of legal query parameters. It fails on
 * this very defect: `cursor` IS a legal parameter -- `handleListMessages`
 * reads it (`message_handlers.go:110`). It is legal on /conversations/{id}/
 * messages and meaningless on /conversations, and an allow-list cannot hold
 * that distinction without being maintained by hand, which is the same
 * re-derivation that produced the bug. So nothing here is hand-listed: the
 * legal set for each route is COMPUTED, per handler, from the Go source.
 *
 * HOW
 * ===
 *   1. Route table. Every `s.route(...)`, `s.routeHandler(...)`,
 *      `s.router.Handle{,Func}(...)` and `mux.Handle{,Func}(...)` call in the
 *      Go tree, mapped from "METHOD /pattern" to a handler function name.
 *      `s.route` also registers the `/api/v1` alias of a `/v1` pattern, so
 *      this does too -- that aliasing is what the desktop actually reaches.
 *   2. Per-function query reads. For each Go function: every literal passed to
 *      `…Query().Get("x")`, plus every literal that reaches one THROUGH A
 *      HELPER. `parseIntParam(r, "limit", 20)` and `parseChatCursor(r)` are
 *      both invisible to a `Query().Get` grep, and between them they carry
 *      `limit`, `page`, `after` and `before`. A function whose body reads
 *      `Query().Get(<one of its own parameters>)` is a FORWARDER, and its
 *      callers' literal at that argument index counts as a read. Resolved to a
 *      fixpoint, so a forwarder calling a forwarder still resolves.
 *   3. Client requests. Every `apiFetch`/`apiFetchRaw` call in shipped desktop
 *      source whose path argument carries a query string, read off the
 *      TypeScript AST -- not a regex, because a parameter NAME is very often
 *      an interpolation (`${CONVERSATION_CURSOR_PARAM}=`) and the whole point
 *      is to resolve it to the spelling that goes on the wire.
 *   4. The assertion. Every parameter the client sends on a route must appear
 *      in that route's computed read set.
 *
 * WHAT THIS DELIBERATELY DOES NOT COVER
 * =====================================
 * The coverage statement is worth more than the coverage.
 *
 *   - It does not prove the server DOES anything with a parameter it reads.
 *     A handler that reads `after` into a variable and ignores it passes.
 *     `p0-920-every-conversation-is-enumerated.test.ts` is the rule for that:
 *     it drives the real loop against a fake modelled on `paginateMetas` and
 *     asserts it reaches conversation 137.
 *   - It does not follow a path assembled at runtime. A path built from
 *     `URLSearchParams` or concatenated from two variables is not read. Only
 *     `packages/network/src/client.ts` builds one that way, and it is a
 *     library entry point with no fixed route. RULE 3 exists so that this is
 *     an under-read and not a blind spot: an unresolvable INTERPOLATED
 *     PARAMETER NAME on a matched route exits 2 rather than passing.
 *   - It does not resolve a Go handler reached through an interface value or
 *     a map of handlers. Both are absent from this tree today; a route whose
 *     handler cannot be found is RULE 2, which fails.
 *   - It matches a call to a function by BARE NAME. Two same-named functions
 *     in different packages union their reads, which can only make the legal
 *     set too large -- a false pass, never a false failure. Stated because it
 *     is real.
 *   - It reads the desktop only. The Flutter client is a separate tree with
 *     its own request layer.
 *
 * RULES
 * =====
 *   RULE 1 (FAILS THE BUILD) -- a client query parameter that the handler for
 *     that route does not read, directly or through a helper.
 *
 *   RULE 2 (FAILS THE BUILD) -- a client request whose route is not registered
 *     in the Go tree at all. The parameter question is unanswerable for a
 *     route that does not exist, and P0-259 is four instances of exactly that.
 *
 *   RULE 3 (COULD NOT CHECK, exit 2) -- a parameter name that is an
 *     interpolation this gate cannot resolve to a literal. Passing an
 *     unreadable name would reintroduce the silence this gate exists to end.
 *
 * EXIT CODES
 * ==========
 *   0  clean
 *   1  the code is wrong
 *   2  could not check (a scan root is missing, a file could not be read, or a
 *      parameter name could not be resolved)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { walkGo, stripGoComments, stripGoPreservingLines } from './lib/go-source.mjs';
import { parseSource, templateSource } from './lib/source-syntax.mjs';
import { readTextBounded } from './lib/file-census.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GO_ROOT = path.resolve(ROOT, '..', 'go-server');
const REPORT_ONLY = process.argv.includes('--report');

/** Shipped desktop source. Not scripts/, not tools/, not tests, not e2e. */
const SCAN_ROOTS = [
  'src',
  'apps/desktop/src',
  'packages/chat-engine/src',
  'packages/shared/src',
  'packages/auth/src',
];

const SKIP_DIR = /(^|[\\/])(node_modules|__tests__|__mocks__|e2e|generated|\.next|dist|out)([\\/]|$)/;
const SKIP_FILE = /\.(test|spec|stories)\.[tj]sx?$/;
const SCAN_EXT = new Set(['.ts', '.tsx']);

/**
 * The two API prefixes, and how a call site picks one.
 *
 * `apiFetch` defaults to `${backend}/api/v1` (lib/api.ts:496). A call passing
 * `baseUrl: getFileApiBase()` goes to `/v1` instead -- the file/memory
 * endpoints never got an /api/v1 spelling.
 */
const DEFAULT_BASE = '/api/v1';
const FILE_API_BASE = '/v1';

const problems = [];
const cannotCheck = [];

// ---------------------------------------------------------------------------
// GO SIDE
// ---------------------------------------------------------------------------

/**
 * Every Go function in the tree: name -> { body, params }.
 *
 * `body` keeps string literals (they are the parameter names being looked for)
 * and loses comments; `structure` has both blanked with offsets preserved, and
 * is what the brace matcher runs on. Matching braces inside a raw string is how
 * a scanner swallows the rest of a file.
 */
function indexGoFunctions() {
  const byName = new Map();
  const files = walkGo(GO_ROOT).filter((f) => !f.endsWith('_test.go'));
  if (files.length === 0) {
    cannotCheck.push(`no Go source under ${GO_ROOT}`);
    return byName;
  }
  for (const file of files) {
    let src;
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch (err) {
      cannotCheck.push(`${file}: ${err.message}`);
      continue;
    }
    const literal = stripGoComments(src);
    const structure = stripGoPreservingLines(src);
    const decl = /func\s+(?:\(\s*\w+\s+[\w*.[\]]+\s*\)\s*)?([A-Za-z_]\w*)\s*\(/g;
    let m;
    while ((m = decl.exec(structure))) {
      const name = m[1];
      // Parameter list: from the '(' this regex ended on, to its match.
      const paramsStart = decl.lastIndex;
      const paramsEnd = matchDelimiter(structure, paramsStart - 1, '(', ')');
      if (paramsEnd < 0) continue;
      const bodyOpen = structure.indexOf('{', paramsEnd);
      if (bodyOpen < 0) continue;
      const bodyEnd = matchDelimiter(structure, bodyOpen, '{', '}');
      if (bodyEnd < 0) continue;
      const params = splitTopLevel(structure.slice(paramsStart, paramsEnd)).map(
        (p) => (/^\s*([A-Za-z_]\w*)/.exec(p) ?? [])[1] ?? '',
      );
      const entry = {
        name,
        file,
        params,
        body: literal.slice(bodyOpen, bodyEnd + 1),
        structure: structure.slice(bodyOpen, bodyEnd + 1),
      };
      // Same bare name in two packages: keep both, union their reads later.
      const list = byName.get(name) ?? [];
      list.push(entry);
      byName.set(name, list);
    }
  }
  return byName;
}

/** Index of the delimiter closing the `open` at `from`, or -1. */
function matchDelimiter(src, from, open, close) {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split on commas that are not inside (), [], {} or a string. */
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** `"x"` -> `x`; anything else -> null. */
function goString(text) {
  const m = /^\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(text ?? '');
  return m ? m[1] : null;
}

/** Every `name(args)` call inside a Go body, with its argument list split. */
function callsInBody(body) {
  const out = [];
  const re = /([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = re.exec(body))) {
    // A declaration is not a call.
    if (/\bfunc\s*$/.test(body.slice(Math.max(0, m.index - 6), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const close = matchDelimiter(body, open, '(', ')');
    if (close < 0) continue;
    out.push({ name: m[1], args: splitTopLevel(body.slice(open + 1, close)) });
  }
  return out;
}

/**
 * For every Go function, the set of query-parameter names it reads -- and the
 * argument indices through which a CALLER's literal would reach a read.
 *
 * Resolved to a fixpoint because `handleSearchConversations` reaches `limit`
 * through `parseIntParam`, which reaches it through `httputil.ParseIntParam`.
 * One pass finds neither.
 */
function computeQueryReads(funcs) {
  const reads = new Map(); // name -> Set(param)
  const forwards = new Map(); // name -> Set(argIndex)

  const GET = /Query\(\)\s*\.\s*Get\(\s*([^)]*?)\s*\)/g;

  for (const [name, entries] of funcs) {
    const direct = new Set();
    const fwd = new Set();
    for (const e of entries) {
      let m;
      GET.lastIndex = 0;
      while ((m = GET.exec(e.body))) {
        const lit = goString(m[1]);
        if (lit !== null) {
          direct.add(lit);
          continue;
        }
        // Not a literal: if it names one of this function's own parameters,
        // this function forwards a caller's name into a query read.
        const ident = m[1].trim();
        const idx = e.params.indexOf(ident);
        if (idx >= 0) fwd.add(idx);
      }
    }
    reads.set(name, direct);
    forwards.set(name, fwd);
  }

  // Fixpoint: a call to f contributes f's reads, and a literal at any index f
  // forwards.
  for (let round = 0; round < 12; round++) {
    let changed = false;
    for (const [name, entries] of funcs) {
      const mine = reads.get(name);
      const before = mine.size;
      for (const e of entries) {
        for (const call of callsInBody(e.body)) {
          const calleeReads = reads.get(call.name);
          if (calleeReads) for (const p of calleeReads) mine.add(p);
          const calleeFwd = forwards.get(call.name);
          if (calleeFwd) {
            for (const idx of calleeFwd) {
              const lit = goString(call.args[idx]);
              if (lit !== null) mine.add(lit);
              else {
                // The caller passes through too: it is itself a forwarder at
                // whatever index of its own it handed along.
                const ownIdx = e.params.indexOf((call.args[idx] ?? '').trim());
                if (ownIdx >= 0) {
                  const f = forwards.get(name);
                  if (!f.has(ownIdx)) {
                    f.add(ownIdx);
                    changed = true;
                  }
                }
              }
            }
          }
        }
      }
      if (mine.size !== before) changed = true;
    }
    if (!changed) break;
  }
  return reads;
}

/**
 * Expand a Go route pattern argument that is either a single string literal
 * (`"GET /v1/foo"`) or a `+`-concatenation referencing an enclosing
 * `for _, prefix := range []string{"/v1", "/api/v1"} { ... }` loop variable
 * (`"GET "+prefix+"/projects"`). Returns all concrete pattern strings.
 */
function expandGoPattern(expr, pos, prefixLoops) {
  const single = goString(expr);
  if (single !== null) return [single];

  const parts = [];
  let cur = '';
  let inStr = false;
  for (let i = 0; i < (expr ?? '').length; i++) {
    const ch = expr[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < expr.length) {
        cur += expr[++i];
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cur += ch;
    } else if (ch === '+') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  if (parts.length < 2) return [];

  let expanded = [''];
  for (const part of parts) {
    const lit = goString(part);
    if (lit !== null) {
      expanded = expanded.map((acc) => acc + lit);
      continue;
    }
    if (!/^[A-Za-z_]\w*$/.test(part)) return [];
    const loop = prefixLoops.find((l) => l.varName === part && pos >= l.start && pos <= l.end);
    if (!loop) return [];
    const next = [];
    for (const acc of expanded) {
      for (const val of loop.values) next.push(acc + val);
    }
    expanded = next;
  }
  return expanded;
}

/** Find all `for _, <ident> := range []string{"...", "..."} { ... }` ranges. */
function findStringRangeLoops(body, structure) {
  const loops = [];
  const LOOP_RE = /for\s+_\s*,\s*([A-Za-z_]\w*)\s*:=\s*range\s*\[\]string\s*\{([^}]*)\}\s*\{/g;
  let lm;
  while ((lm = LOOP_RE.exec(body))) {
    const bodyOpen = lm.index + lm[0].length - 1;
    const bodyEnd = matchDelimiter(structure, bodyOpen, '{', '}');
    if (bodyEnd < 0) continue;
    const values = splitTopLevel(lm[2])
      .map((item) => goString(item))
      .filter((v) => v !== null);
    if (values.length === 0) continue;
    loops.push({ varName: lm[1], values, start: bodyOpen, end: bodyEnd });
  }
  return loops;
}

/** "GET /api/v1/conversations" -> handler function name. */
function indexGoRoutes() {
  const routes = new Map();
  const files = walkGo(GO_ROOT).filter((f) => !f.endsWith('_test.go'));
  const REGISTER = /\b(?:route|routeHandler|HandleFunc|Handle)\s*\(/g;
  for (const file of files) {
    let src;
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch (err) {
      cannotCheck.push(`${file}: ${err.message}`);
      continue;
    }
    const body = stripGoComments(src);
    const structure = stripGoPreservingLines(src);
    const prefixLoops = findStringRangeLoops(body, structure);
    let m;
    REGISTER.lastIndex = 0;
    while ((m = REGISTER.exec(body))) {
      const open = m.index + m[0].length - 1;
      const close = matchDelimiter(structure, open, '(', ')');
      if (close < 0) continue;
      const args = splitTopLevel(body.slice(open + 1, close));
      const patterns = expandGoPattern(args[0], m.index, prefixLoops).filter((p) =>
        /^[A-Z]+\s+\//.test(p),
      );
      if (patterns.length === 0) continue;
      // `s.handleX`, `svc.handleX`, `handleX`, `middleware(s.handleX)` -> handleX.
      const handlerText = args[1] ?? '';
      const names = handlerText.match(/[A-Za-z_]\w*/g) ?? [];
      const handler = names[names.length - 1];
      if (!handler) continue;
      for (const pattern of patterns) {
        add(routes, pattern, handler);
        // routeHandler's /api/v1 alias -- see internal/server/server.go:886.
        const at = pattern.indexOf(' /v1/');
        if (at >= 0) add(routes, `${pattern.slice(0, at)} /api${pattern.slice(at + 1)}`, handler);
      }
    }
  }
  return routes;
}

function add(map, key, value) {
  const set = map.get(key) ?? new Set();
  set.add(value);
  map.set(key, set);
}

/** A client path matches a Go pattern when every segment lines up. */
function routeMatches(goPath, clientPath) {
  const a = goPath.split('/');
  const b = clientPath.split('/');
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith('{')) continue;
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// CLIENT SIDE
// ---------------------------------------------------------------------------

function walkTs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (SKIP_DIR.test(p)) continue;
    if (e.isDirectory()) walkTs(p, out);
    else if (SCAN_EXT.has(path.extname(e.name)) && !SKIP_FILE.test(e.name)) out.push(p);
  }
  return out;
}

/** `const X = 'literal'` anywhere in the scanned tree: name -> value. */
function indexStringConstants(files) {
  const consts = new Map();
  const RE = /(?:^|\n)\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*(?::\s*[^=]+)?=\s*(['"])([^'"\n]*)\2/g;
  for (const file of files) {
    let read;
    try {
      read = readTextBounded(file);
    } catch (err) {
      cannotCheck.push(`${path.relative(ROOT, file)}: ${err.message}`);
      continue;
    }
    // A file over the read bound is NOT a pass: a constant this gate cannot
    // see is a name it would then report as unresolvable, which is exit 2.
    if (read.text == null) {
      cannotCheck.push(`${path.relative(ROOT, file)}: over the read bound (${read.bytes} bytes)`);
      continue;
    }
    const text = read.text;
    let m;
    RE.lastIndex = 0;
    while ((m = RE.exec(text))) {
      if (consts.has(m[1]) && consts.get(m[1]) !== m[3]) {
        // Two spellings under one name is exactly the ambiguity this gate is
        // about; refuse rather than pick.
        consts.set(m[1], null);
        continue;
      }
      consts.set(m[1], m[3]);
    }
  }
  return consts;
}

/**
 * A request path literal: starts at a slash and carries a query parameter.
 *
 * RULE 4 uses this to find paths this gate did NOT manage to attribute to a
 * call site. That check is not decoration -- the FIRST version of this gate
 * read only literal `apiFetch('...?...')` arguments and therefore did not see
 * `listAllConversationIds`, the defect it was written for, because that call
 * passes a VARIABLE:
 *
 *     const path: string = cursor ? `/conversations?limit=50&cursor=…` : …;
 *     await apiFetch<ConversationPage>(path);
 *
 * A gate blind to its own motivating case is worse than no gate, so unresolved
 * paths are exit 2 rather than absent.
 */
const PATH_WITH_QUERY = /^\/[A-Za-z0-9_\-./${}()]*\?[A-Za-z_][A-Za-z0-9_]*=/;

/** Every string/template literal anywhere inside `node`, as source text. */
function literalsIn(node) {
  const out = [];
  const visit = (n) => {
    if (ts.isStringLiteral(n)) out.push(n.text);
    else if (ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n))
      out.push(templateSource(n));
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/**
 * Every apiFetch/apiFetchRaw call carrying a query string.
 *
 * The path argument may be a literal, a ternary of literals, or an IDENTIFIER
 * bound to either. All three are resolved: an identifier is looked up among
 * the file's variable declarations and every literal in its initialiser is
 * taken, because a ternary contributes a path per branch and both go on the
 * wire.
 */
function collectClientRequests(files) {
  const out = [];
  for (const file of files) {
    let read;
    try {
      read = readTextBounded(file);
    } catch (err) {
      cannotCheck.push(`${path.relative(ROOT, file)}: ${err.message}`);
      continue;
    }
    if (read.text == null) {
      cannotCheck.push(`${path.relative(ROOT, file)}: over the read bound (${read.bytes} bytes)`);
      continue;
    }
    const text = read.text;
    const rel = path.relative(ROOT, file);
    const sf = parseSource(file, text);

    // Every `const x = <initialiser>` in the file, by name. Scope-imprecise on
    // purpose: two bindings of one name union their literals, which can only
    // widen what is CHECKED, never narrow it.
    const bindings = new Map();
    const collectBindings = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const list = bindings.get(n.name.text) ?? [];
        list.push(n.initializer);
        bindings.set(n.name.text, list);
      }
      ts.forEachChild(n, collectBindings);
    };
    collectBindings(sf);

    /** Every path-shaped literal in the file, so RULE 4 can find the leftovers. */
    const seenPaths = new Set();
    const attributed = new Set();
    const collectPaths = (n) => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) {
        const raw = ts.isStringLiteral(n) ? n.text : templateSource(n);
        if (PATH_WITH_QUERY.test(raw)) seenPaths.add(raw);
      }
      ts.forEachChild(n, collectPaths);
    };
    collectPaths(sf);

    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText();
        if (/(^|\.)apiFetch(Raw)?$/.test(callee)) {
          const arg0 = node.arguments[0];
          let raws = [];
          if (arg0 && ts.isIdentifier(arg0)) {
            for (const init of bindings.get(arg0.text) ?? []) raws.push(...literalsIn(init));
          } else if (arg0) {
            raws = literalsIn(arg0);
          }
          const opts = node.arguments[1] ? node.arguments[1].getText() : '';
          for (const raw of raws) {
            if (!raw.includes('?')) continue;
            attributed.add(raw);
            out.push({
              file: rel,
              line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
              raw,
              base: opts.includes('getFileApiBase') ? FILE_API_BASE : DEFAULT_BASE,
              method: (/method:\s*['"](\w+)['"]/.exec(opts) ?? [])[1] ?? 'GET',
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    // RULE 4 -- a request path this gate could not attribute to a call site.
    for (const raw of seenPaths) {
      if (!attributed.has(raw)) {
        cannotCheck.push(
          `${rel}: the request path "${raw}" reaches no apiFetch call this gate could resolve, ` +
            `so its parameters were not checked against any handler`,
        );
      }
    }
  }
  return out;
}

/** `${anything}` -> `{}` so a path can be compared segment-wise. */
function normalisePath(p) {
  return p.replace(/\$\{[^}]*\}/g, '{}');
}

// ---------------------------------------------------------------------------
// RUN
// ---------------------------------------------------------------------------

const roots = SCAN_ROOTS.map((r) => path.join(ROOT, r)).filter((p) => fs.existsSync(p));
if (roots.length === 0) cannotCheck.push(`no scan root exists under ${ROOT}`);
const tsFiles = roots.flatMap((r) => walkTs(r));

const goFuncs = indexGoFunctions();
const goReads = computeQueryReads(goFuncs);
const goRoutes = indexGoRoutes();
const constants = indexStringConstants(tsFiles);
const requests = collectClientRequests(tsFiles);

let checked = 0;
for (const req of requests) {
  const [rawPath, rawQuery] = req.raw.split('?');
  const clientPath = req.base + normalisePath(rawPath);

  // RULE 2 -- the route must exist.
  let handlers = null;
  for (const [pattern, hs] of goRoutes) {
    const sp = pattern.indexOf(' ');
    const method = pattern.slice(0, sp);
    const goPath = pattern.slice(sp + 1);
    if (method !== req.method) continue;
    if (routeMatches(goPath, clientPath)) {
      handlers = hs;
      break;
    }
  }
  if (!handlers) {
    problems.push(
      `RULE 2  ${req.file}:${req.line}\n` +
        `        ${req.method} ${clientPath} is registered nowhere in go-server.\n` +
        `        (from ${req.raw})`,
    );
    continue;
  }

  const legal = new Set();
  for (const h of handlers) for (const p of goReads.get(h) ?? []) legal.add(p);

  for (const pair of (rawQuery ?? '').split('&')) {
    if (!pair) continue;
    const name = pair.split('=')[0];
    let resolved = name;
    const interp = /^\$\{([A-Za-z_]\w*)\}$/.exec(name);
    if (interp) {
      // RULE 3 -- an unreadable name is "could not check", never a pass.
      if (!constants.has(interp[1]) || constants.get(interp[1]) == null) {
        cannotCheck.push(
          `${req.file}:${req.line}: query parameter name \${${interp[1]}} does not resolve to a single string literal`,
        );
        continue;
      }
      resolved = constants.get(interp[1]);
    } else if (name.includes('${')) {
      cannotCheck.push(
        `${req.file}:${req.line}: query parameter name "${name}" is assembled at runtime`,
      );
      continue;
    }

    checked++;
    // RULE 1 -- the handler for THIS route must read it.
    if (!legal.has(resolved)) {
      const elsewhere = [];
      for (const [fn, set] of goReads) if (set.has(resolved)) elsewhere.push(fn);
      problems.push(
        `RULE 1  ${req.file}:${req.line}\n` +
          `        ${req.method} ${clientPath} sends ?${resolved}=, which ` +
          `${[...handlers].join('/')} never reads.\n` +
          `        That handler reads: ${[...legal].sort().join(', ') || '(no query parameters)'}\n` +
          (elsewhere.length
            ? `        "${resolved}" IS read by ${elsewhere.slice(0, 4).join(', ')} -- ` +
              `a legal name on another route is still silence on this one.\n`
            : '') +
          `        (from ${req.raw})`,
      );
    }
  }
}

if (REPORT_ONLY) {
  console.log(`routes: ${goRoutes.size}  go functions: ${goFuncs.size}`);
  console.log(`client requests with a query string: ${requests.length}`);
  for (const r of requests) console.log(`  ${r.file}:${r.line}  ${r.method} ${r.base}${r.raw}`);
}

if (cannotCheck.length > 0) {
  console.error('paging-contract-gate: COULD NOT CHECK');
  for (const c of cannotCheck) console.error(`  ${c}`);
  process.exit(2);
}

if (problems.length > 0) {
  console.error('paging-contract-gate: a client parameter the server does not read\n');
  for (const p of problems) console.error(`${p}\n`);
  console.error(
    `${problems.length} problem(s). A parameter the handler ignores does not fail; it returns ` +
      `page one forever. See FINISH.md P0-920.`,
  );
  process.exit(1);
}

console.log(
  `paging-contract-gate: ${checked} query parameter(s) across ${requests.length} request(s) ` +
    `checked against ${goRoutes.size} Go routes -- all read by the handler that serves them.`,
);
process.exit(0);
