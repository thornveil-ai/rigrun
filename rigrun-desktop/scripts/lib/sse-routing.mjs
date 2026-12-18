// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SSE ROUTING — does the event ever REACH the switch that has a case for it?
 *
 * ===========================================================================
 * WHY THIS EXISTS (FINISH.md P0-950, wave 56)
 * ===========================================================================
 * wiring-gate RULE 1 qualifies a consumer as "a switch with at least two case
 * labels naming a known SSE event". It matches a NAME against a LABEL and has
 * no model of whether the event can arrive at that label. Two arms in this
 * repository proved it:
 *
 *   codegen.isolation            useSendMessage.ts has the arm. It is the
 *                                notice the server emits at the instant
 *                                sandboxing FAILS and generated code falls back
 *                                to the host machine -- sent precisely so the
 *                                user can stop it. useStreamingChat forwarded
 *                                exactly four codegen events and this was not
 *                                one of them, so the arm never ran, the block
 *                                kept saying "sandbox", and the user found out
 *                                at codegen.complete, after the code had run.
 *   tool_always_allow_granted    same shape, same router, same silence.
 *
 * The gate had certified both, and then a named, owner-assigned debt for the
 * first was RETIRED on that certification.
 *
 * ===========================================================================
 * THE MODEL, AND WHAT IT REFUSES TO GUESS
 * ===========================================================================
 * An SSE event enters the app at a READER -- a switch whose discriminant is a
 * value pulled off the wire. Every other switch is DOWNSTREAM: it sees an event
 * only because some caller handed the name to it. This module computes, for
 * each downstream switch, the set of names its callers can actually hand it.
 *
 * A downstream switch is one whose discriminant's root identifier is a
 * PARAMETER of the function that contains it. Its callers are found by name,
 * through `useRef` aliases resolved from real assignments (`const xRef =
 * useRef(onX)` / `xRef.current = onX`), because that is how this codebase
 * threads a callback through a hook.
 *
 * NARROWING IS ONLY CLAIMED WHEN IT IS PROVEN. A call site narrows its callee
 * only when the argument in the discriminant's position is either
 *   (a) a string literal, or
 *   (b) TEXTUALLY THE SAME EXPRESSION as the enclosing dispatch switch's
 *       discriminant, inside a case arm of that switch.
 * Anything else -- a renamed local, a computed name, a call from outside any
 * dispatch arm, a `default:` arm -- is UNCONSTRAINED, and one unconstrained
 * caller makes the whole switch reachable for everything. A handler with no
 * caller this module can resolve is UNRESOLVED and is never used to accuse.
 *
 * The consequence is deliberate: this rule under-reports and never fabricates.
 * A gate that invents a finding teaches its readers to stop reading it, and
 * this repository has caught seven instruments blind to their own subject.
 */

import ts from 'typescript';

const UNCONSTRAINED = Symbol('unconstrained');

function isFunctionLike(n) {
  return (
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isFunctionDeclaration(n) ||
    ts.isMethodDeclaration(n)
  );
}

/** `event.event` -> `event`; `a?.b.c` -> `a`; `foo()` -> null. */
export function rootIdentifier(expr) {
  let e = expr;
  for (let i = 0; i < 32; i++) {
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = e.expression;
    else if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
    else break;
  }
  return ts.isIdentifier(e) ? e.text : null;
}

function enclosingFunction(node) {
  let p = node.parent;
  while (p && !isFunctionLike(p)) p = p.parent;
  return p ?? null;
}

/** The name a caller would utter to reach this function, or null. */
function handlerNameOf(fn) {
  if (
    (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) &&
    fn.name &&
    ts.isIdentifier(fn.name)
  ) {
    return fn.name.text;
  }
  const p = fn.parent;
  if (p && ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  return null;
}

/**
 * Names that a callee expression can stand for.
 *
 * `onCodegenEventRef.current?.(...)` has callee text `onCodegenEventRef.current`
 * and the file that calls it also contains `const onCodegenEventRef =
 * useRef(onCodegenEvent)` and `onCodegenEventRef.current = onCodegenEvent`. The
 * link is an ASSIGNMENT this function reads, not a `Ref` suffix it strips: a
 * suffix rule would silently stop working the day somebody names a ref
 * `codegenSink`, and stopping silently is the failure this whole file is about.
 */
function buildAliasMap(files, sourceFile, isTest) {
  const alias = new Map(); // text -> Set<text>
  const add = (k, v) => {
    if (!alias.has(k)) alias.set(k, new Set());
    alias.get(k).add(v);
  };
  let sites = 0;
  for (const f of files) {
    if (!/\.(ts|tsx|jsx|mjs)$/.test(f) || isTest(f)) continue;
    const sf = sourceFile(f);
    const visit = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = n.initializer;
        if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          init.expression.text === 'useRef' &&
          init.arguments.length === 1 &&
          ts.isIdentifier(init.arguments[0])
        ) {
          add(`${n.name.text}.current`, init.arguments[0].text);
          sites++;
        } else if (ts.isIdentifier(init)) {
          add(n.name.text, init.text);
          sites++;
        }
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) &&
        ts.isIdentifier(n.right)
      ) {
        add(n.left.getText(sf), n.right.text);
        sites++;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { alias, sites };
}

function resolveNames(text, alias) {
  const out = new Set([text]);
  const queue = [text];
  for (let i = 0; i < queue.length && i < 64; i++) {
    for (const next of alias.get(queue[i]) ?? []) {
      if (!out.has(next)) {
        out.add(next);
        queue.push(next);
      }
    }
  }
  return out;
}

/**
 * The labels that can hold when control is at `node`, if `node` sits in a case
 * arm of one of the known dispatch switches. Fallthrough groups are walked
 * backwards: in `case a: case b: case c: call();` the call belongs to `c` and
 * `a`/`b` reach it. Returns null when the node is not in a gated arm.
 */
function enclosingCaseLabels(node, switchByNode) {
  let p = node.parent;
  while (p) {
    if (ts.isCaseClause(p) || ts.isDefaultClause(p)) {
      const block = p.parent;
      const sw = block && block.parent;
      const rec = sw ? switchByNode.get(sw) : undefined;
      if (rec) {
        if (ts.isDefaultClause(p)) return { unconstrained: true, sw: rec };
        const clauses = block.clauses;
        const idx = clauses.indexOf(p);
        const labels = [];
        for (let i = idx; i >= 0; i--) {
          const c = clauses[i];
          if (!ts.isCaseClause(c)) break;
          if (i < idx && c.statements.length > 0) break;
          const v = rec.labelOf(c);
          if (v === null) return { unconstrained: true, sw: rec };
          labels.push(v);
        }
        return { labels: new Set(labels), sw: rec };
      }
    }
    p = p.parent;
  }
  return null;
}

/**
 * @param {object} o
 * @param {string[]} o.files                    subject file list (repo-relative)
 * @param {(f:string)=>ts.SourceFile} o.sourceFile
 * @param {(f:string)=>boolean} o.isTest
 * @param {Array} o.dispatchSwitches            each {file,line,labels,node,sf,labelOf}
 */
export function analyzeRouting({ files, sourceFile, isTest, dispatchSwitches }) {
  const switchByNode = new Map();
  for (const s of dispatchSwitches) switchByNode.set(s.node, s);

  const { alias, sites: aliasSites } = buildAliasMap(files, sourceFile, isTest);

  // ---- 1. classify every dispatch switch ----------------------------------
  const downstream = []; // {sw, handlerName, paramIndex}
  const readers = []; // switches whose discriminant no caller supplies
  for (const s of dispatchSwitches) {
    const root = rootIdentifier(s.node.expression);
    const fn = root ? enclosingFunction(s.node) : null;
    const paramIndex = fn
      ? fn.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === root)
      : -1;
    const handlerName = fn && paramIndex >= 0 ? handlerNameOf(fn) : null;
    if (handlerName === null || paramIndex < 0) {
      readers.push({
        sw: s,
        why:
          paramIndex < 0
            ? 'discriminant is not a parameter of its function — it reads the wire'
            : 'enclosing function has no name a caller could utter',
      });
      continue;
    }
    downstream.push({ sw: s, handlerName, paramIndex });
  }

  // ---- 2. collect every call site, resolved through aliases ---------------
  const wanted = new Map(); // handlerName -> [downstream entries]
  for (const d of downstream) {
    if (!wanted.has(d.handlerName)) wanted.set(d.handlerName, []);
    wanted.get(d.handlerName).push(d);
  }
  const forwarded = new Map(); // downstream entry -> Set<string> | UNCONSTRAINED
  const callSitesFor = new Map(); // downstream entry -> [{file,line}]
  let callSites = 0;

  for (const f of files) {
    if (!/\.(ts|tsx|jsx|mjs)$/.test(f) || isTest(f)) continue;
    const sf = sourceFile(f);
    const visit = (n) => {
      if (ts.isCallExpression(n)) {
        const names = resolveNames(n.expression.getText(sf), alias);
        for (const name of names) {
          const targets = wanted.get(name);
          if (!targets) continue;
          for (const d of targets) {
            // A call from inside the switch's own function is not a router.
            if (
              d.sw.sf === sf &&
              n.getStart(sf) >= d.sw.node.getStart(sf) &&
              n.end <= d.sw.node.end
            ) {
              continue;
            }
            callSites++;
            if (!callSitesFor.has(d)) callSitesFor.set(d, []);
            callSitesFor.get(d).push({
              file: f,
              line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            });
            const arg = n.arguments[d.paramIndex];
            let contribution = UNCONSTRAINED;
            if (arg) {
              if (ts.isStringLiteral(arg)) contribution = new Set([arg.text]);
              else {
                const enc = enclosingCaseLabels(n, switchByNode);
                if (
                  enc &&
                  !enc.unconstrained &&
                  arg.getText(sf) === enc.sw.node.expression.getText(enc.sw.sf)
                ) {
                  contribution = enc.labels;
                }
              }
            }
            const prev = forwarded.get(d);
            if (prev === UNCONSTRAINED || contribution === UNCONSTRAINED) {
              forwarded.set(d, UNCONSTRAINED);
            } else {
              const merged = new Set(prev ?? []);
              for (const v of contribution) merged.add(v);
              forwarded.set(d, merged);
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ---- 3. per-event reachability -----------------------------------------
  const routes = new Map();
  const touch = (name) => {
    if (!routes.has(name)) routes.set(name, { reachable: [], gated: [], unresolved: [] });
    return routes.get(name);
  };
  for (const r of readers) {
    for (const l of r.sw.labels) {
      touch(l).reachable.push({ where: `${r.sw.file}:${r.sw.line}`, why: 'reads the wire directly' });
    }
  }
  for (const d of downstream) {
    const where = `${d.sw.file}:${d.sw.line}`;
    const f = forwarded.get(d);
    for (const l of d.sw.labels) {
      const r = touch(l);
      if (f === undefined) r.unresolved.push({ where, handler: d.handlerName });
      else if (f === UNCONSTRAINED)
        r.reachable.push({ where, why: `${d.handlerName}() has an unconstrained caller` });
      else if (f.has(l)) r.reachable.push({ where, why: `forwarded to ${d.handlerName}()` });
      else {
        r.gated.push({
          where,
          handler: d.handlerName,
          routers: (callSitesFor.get(d) ?? []).map((c) => `${c.file}:${c.line}`).join(', '),
          forwards: [...f].sort(),
        });
      }
    }
  }

  return {
    routes,
    readers: readers.map((r) => ({ where: `${r.sw.file}:${r.sw.line}`, why: r.why })),
    downstream: downstream.map((d) => ({
      where: `${d.sw.file}:${d.sw.line}`,
      handler: d.handlerName,
      paramIndex: d.paramIndex,
      forwards:
        forwarded.get(d) === UNCONSTRAINED
          ? 'ANY'
          : forwarded.get(d) === undefined
            ? 'UNRESOLVED'
            : [...forwarded.get(d)].sort(),
      routers: (callSitesFor.get(d) ?? []).map((c) => `${c.file}:${c.line}`),
    })),
    unresolvedHandlers: downstream
      .filter((d) => forwarded.get(d) === undefined)
      .map((d) => ({ where: `${d.sw.file}:${d.sw.line}`, handler: d.handlerName })),
    aliasSites,
    callSites,
  };
}
