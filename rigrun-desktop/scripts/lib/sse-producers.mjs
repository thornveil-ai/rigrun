// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which SSE event names does the Go server actually send?
 *
 * WHY THIS IS NOT A GREP
 * ----------------------
 * FINISH.md P3-199 is the whole reason this file has a shape. The obvious
 * extraction — "every string literal near an SSE write" — reported
 * `research_query_refinement` as a live event, because `mapPhaseToSSEEvent`
 * returned it from a `case "query_refinement":` arm that read exactly like the
 * arms beside it that work. Nothing in the pipeline had ever set
 * `Phase: "query_refinement"`, so that event had never left the server, while
 * the desktop carried a handler, a store action and a typed payload for it.
 * A gate built on the obvious extraction would have declared that feature alive
 * and moved on. This one found it, and P3-199 removed both halves — but the
 * shape is what matters, not the instance: the next mapper arm to go dead will
 * be just as convincing, and this extraction is what sees it.
 *
 * So the extraction is anchored on the WIRE FORMAT rather than on names:
 *
 *   1. Every Go string literal containing `event: ` followed by a literal name
 *      is a producer of that name.
 *   2. Every Go string literal containing `event: %s` is a DYNAMIC write. The
 *      argument that fills that verb is located by counting the format verbs
 *      before it, and then resolved:
 *        - a string literal            -> a producer
 *        - a local `x := "literal"`    -> a producer (sandboxapi does this to
 *                                        pick stdout vs stderr)
 *        - a parameter of the enclosing function (or enclosing closure) -> the
 *          enclosing function is itself an emitter, and the search repeats at
 *          ITS call sites. This is what walks agenticSSE.writeSSE out to the
 *          `writeSSE := func(event string, ...)` closure and then to the 20-odd
 *          literal call sites inside the agentic loop.
 *        - a registered phase mapper   -> resolved through the mapper, gated on
 *          which of its inputs any producer actually assigns.
 *   3. Anything else is RETURNED AS UNRESOLVED, and the caller fails on it.
 *      An emit whose name cannot be read is a hole in the check, not a pass.
 */

import { splitArgs, callsTo, goStringLiteral, stripGoComments } from './go-source.mjs';

/** Event names look like this on this project's wire. */
export const EVENT_NAME_SHAPE = /^[a-z][a-z0-9_.]*$/;

/**
 * A Go double-quoted string literal containing the dynamic wire prefix
 * `event: %s`. Built with `new RegExp` from an explicit source string rather
 * than written as a regex literal, because the escape class it needs -- "not a
 * quote and not a backslash, or a backslash followed by anything" -- is exactly
 * where a mis-transcribed backslash turns the pattern into one that matches
 * NOTHING. A pattern that matches nothing is a RULE 1 passing on an empty
 * subject, which is the failure P0-130 is named for. The module-load assertion
 * below is the guard: it is cheaper than discovering this in six months.
 */
const GO_STRING_WITH_EVENT_VERB = "\"((?:[^\"\\\\]|\\\\.)*event: %s(?:[^\"\\\\]|\\\\.)*)\"";

/**
 * A Go string literal that writes a FIXED event name, e.g.
 * `"event: message_start\ndata: ..."`. The trailing `\\` matches the two
 * characters backslash-n as they appear IN GO SOURCE, not a newline: these are
 * escape sequences inside a Go literal, and a version of this pattern that used
 * a real newline matched nothing at all.
 */
const GO_LITERAL_EVENT_LINE = "event: ([a-z][a-z0-9_.]*)\\\\";

// RULE 0, applied to this file. Both patterns above are hand-built strings full
// of backslashes, and the failure mode of getting one wrong is not an exception
// -- it is a pattern that matches nothing, an empty producer set, and a gate
// that reports every server event as consumed because it found no server
// events. These two assertions run at import and cost nothing.
{
  const probeDynamic =
    'fmt.Fprintf(w, "event: %s\\ndata: %s\\n\\n", eventName, payload)';
  const probeLiteral = 'w.Write([]byte("event: message_start\\ndata: {}\\n\\n"))';
  if (!new RegExp(GO_STRING_WITH_EVENT_VERB).test(probeDynamic)) {
    throw new Error('sse-producers: GO_STRING_WITH_EVENT_VERB matches no dynamic wire write');
  }
  const lit = new RegExp(GO_LITERAL_EVENT_LINE).exec(probeLiteral);
  if (!lit || lit[1] !== 'message_start') {
    throw new Error('sse-producers: GO_LITERAL_EVENT_LINE matches no literal wire write');
  }
}

/**
 * Phase mappers: an emitter fed by a function that maps some OTHER vocabulary
 * onto event names. Registered, because reading such a function's returns as
 * producers is exactly the mistake that hides P3-199.
 *
 * A registered mapper's `case "<input>": return "<event>"` counts as a producer
 * only when `<input>` is a value some non-test Go file assigns to `inputField`.
 * The `default:` arm always counts.
 */
export const PHASE_MAPPERS = [
  {
    fn: 'mapPhaseToSSEEvent',
    inputField: 'Phase',
    why:
      'internal/server/research_handlers.go maps research.ProgressEvent.Phase onto an SSE event ' +
      'name. The phase literals are produced in internal/research/pipeline.go. Deletable when ' +
      'the pipeline emits event names directly.',
  },
];

/** Every `%<verb>` in a Go format string, so the right argument is picked. */
function verbsBefore(format, index) {
  let n = 0;
  for (let i = 0; i < index - 1; i++) {
    if (format[i] !== '%') continue;
    if (format[i + 1] === '%') {
      i++;
      continue;
    }
    n++;
  }
  return n;
}

/**
 * Every callable whose body a source offset could be inside, innermost first.
 *
 * Returns `{ name, params, kind, at }` where `kind` is 'method', 'func' or
 * 'closure' — the caller needs it to find that callable's OWN call sites, and
 * a method and a closure of the same name are called differently (see
 * `callsTo`).
 *
 * The closure case is not an edge: `agentic_handlers.go` writes
 * `writeSSE := func(event string, data interface{}) error { return
 * a.writeSSE(w, event, data) }` and then calls `writeSSE("tool_result", …)`
 * twenty times. Stopping at the enclosing `func (a *agenticSSE) writeSSE` would
 * lose every one of those names.
 *
 * ONLY THE INNERMOST MATCH IS USED by the resolver, and that is load-bearing
 * rather than tidy. `w` is a parameter of the outer HTTP handler and of nothing
 * closer, so a resolver willing to look outward answers "the handler is an
 * emitter" for a ResponseWriter argument. Measured on this tree, that promoted
 * `handleAgenticToolStream`, `handleSandboxExecStream`, `handleChatCompletions`
 * and `handleStreamingCompletion` to SSE emitters and then failed to read an
 * event name out of any of them — 46 unresolved emits, every one fabricated.
 */
function enclosingCallables(src, offset) {
  const head = src.slice(0, offset);
  const out = [];
  const RE_CLOSURE = /([A-Za-z_]\w*)\s*:?=\s*func\s*\(([^)]*)\)/g;
  const RE_FUNC = /(?:^|\n)func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(([^)]*)\)/g;
  let m;
  RE_CLOSURE.lastIndex = 0;
  while ((m = RE_CLOSURE.exec(head))) {
    out.push({ name: m[1], params: paramNames(m[2]), kind: 'closure', at: m.index });
  }
  RE_FUNC.lastIndex = 0;
  while ((m = RE_FUNC.exec(head))) {
    out.push({
      name: m[2],
      params: paramNames(m[3]),
      kind: m[1] ? 'method' : 'func',
      at: m.index,
    });
  }
  return out.sort((a, b) => b.at - a.at); // innermost (nearest) first
}

/** `w http.ResponseWriter, event string, data interface{}` -> ['w','event','data'] */
function paramNames(list) {
  const names = [];
  for (const part of splitArgs(list)) {
    const m = /^([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s+\S/.exec(part.trim());
    if (m) {
      // `a, b string` declares two.
      const head = part.trim().split(/\s+/)[0];
      for (const n of head.split(',')) if (n) names.push(n.trim());
    }
  }
  return names;
}

/**
 * @returns {{producers: Map<string,string[]>, emitters: Map<string,string[]>, unresolved: Array}}
 */
export function extractGoProducers(goProd, goRaw, goRel) {
  const producers = new Map();
  const emitters = new Map(); // `kind:name#idx` -> {name, kind, idx, file, where[]}

  // Comments blanked, string literals kept, offsets unchanged. Everything below
  // reads THIS and never goRaw: see stripGoComments for the comment that
  // manufactured an event named FOUO.
  const goCode = new Map();
  for (const f of goProd) goCode.set(f, stripGoComments(goRaw.get(f)));

  // Deduplicated, because the fixpoint below revisits the same call sites on
  // every round and an unresolved emit reported six times reads as six holes.
  const unresolvedSeen = new Map();
  const unresolved = {
    push(rec) {
      const k = `${rec.file}|${rec.why}|${rec.text}`;
      if (!unresolvedSeen.has(k)) unresolvedSeen.set(k, rec);
    },
    get length() {
      return unresolvedSeen.size;
    },
    [Symbol.iterator]() {
      return unresolvedSeen.values();
    },
    toArray() {
      return [...unresolvedSeen.values()];
    },
  };

  const add = (name, where) => {
    if (!producers.has(name)) producers.set(name, []);
    producers.get(name).push(where);
  };

  // ---- 1. literal wire writes -------------------------------------------
  const LITERAL_WIRE = new RegExp(GO_LITERAL_EVENT_LINE, 'g');
  for (const f of goProd) {
    const src = goCode.get(f);
    let m;
    LITERAL_WIRE.lastIndex = 0;
    while ((m = LITERAL_WIRE.exec(src))) add(m[1], goRel(f));
  }

  // ---- 2. dynamic wire writes -------------------------------------------
  const DYNAMIC_WIRE = new RegExp(GO_STRING_WITH_EVENT_VERB, 'g');
  for (const f of goProd) {
    const src = goCode.get(f);
    let m;
    DYNAMIC_WIRE.lastIndex = 0;
    while ((m = DYNAMIC_WIRE.exec(src))) {
      const format = m[1];
      const argIndex = verbsBefore(format, format.indexOf('event: %s') + 'event: %'.length);
      // Arguments after the format string, at the enclosing call.
      const afterFormat = m.index + m[0].length;
      const tail = closeParenSlice(src, afterFormat);
      if (tail === null) continue;
      const args = splitArgs(tail.replace(/^\s*,/, ''));
      const arg = args[argIndex];
      if (arg === undefined) {
        unresolved.push({ file: goRel(f), why: 'format verb has no argument', text: format });
        continue;
      }
      resolveNameExpression({
        expr: arg,
        src,
        file: f,
        offset: m.index,
        where: goRel(f),
        add,
        emitters,
        unresolved,
        goProd,
        goCode,
        goRel,
        // WRITE SITE: this offset is inside the helper that formats the wire
        // bytes, so a bare identifier here is that helper's own parameter.
        preferParam: true,
      });
    }
  }

  // ---- 3. emitter call sites, to a fixpoint -------------------------------
  //
  // An emitter is not just a name: it is a NAME, a KIND, the ARGUMENT INDEX its
  // event name arrives in, and the FILE it was declared in — all four learned
  // in step 2 when the function was promoted. Reading the index is the
  // difference between a gate and a guess. The first version tried each
  // argument in turn and took the first that resolved to anything; at
  // `emitSSEEvent(w, flusher, eventName, payload)` that is argument ZERO, the
  // ResponseWriter — which resolved as "a parameter of the enclosing handler",
  // promoted the handler to an emitter, and never looked at `eventName`. The
  // two events that argument carries, `sandbox_stdout` and `sandbox_stderr`,
  // then surfaced under RULE 2 as declared-but-never-emitted: a real-looking
  // accusation manufactured entirely by the extractor.
  //
  // A CLOSURE IS SEARCHED ONLY IN THE FILE THAT DECLARES IT, because that is
  // the whole extent of its scope. `send := func(kind string, payload any)`
  // exists in two orchestrator files; without this, every `send(` anywhere in
  // 1,055 Go files is read as a call to it. Package-level funcs and methods are
  // still searched tree-wide, which UNDER-reports collisions rather than
  // fabricating them — the safe direction, and stated in the gate's header.
  for (let round = 0; round < 6; round++) {
    const before = producers.size + emitters.size;
    for (const e of [...emitters.values()]) {
      const scope = e.kind === 'closure' ? [e.file] : goProd;
      for (const f of scope) {
        const src = goCode.get(f);
        if (src === undefined) continue;
        for (const callText of callsTo(src, e.name, e.kind)) {
          const args = splitArgs(callText);
          const arg = args[e.idx];
          const where = `${goRel(f)} (${e.name})`;
          if (arg === undefined) {
            unresolved.push({
              file: goRel(f),
              why: `call to emitter ${e.name} has no argument ${e.idx}`,
              text: callText.slice(0, 120),
            });
            continue;
          }
          resolveNameExpression({
            expr: arg,
            src,
            file: f,
            offset: src.indexOf(callText),
            where,
            add,
            emitters,
            unresolved,
            goProd,
            goCode,
            goRel,
            // CALL SITE: a bare identifier here is a local holding the name
            // (`eventName := "sandbox_stdout"`), not a parameter of the emitter
            // being called — that binding is one frame down, not this one.
            preferParam: false,
          });
        }
      }
    }
    if (producers.size + emitters.size === before) break;
  }

  return { producers, emitters, unresolved: unresolved.toArray() };
}

/** From `i`, return the text up to the `)` that closes the call `i` sits inside. */
function closeParenSlice(src, i) {
  let depth = 0;
  let out = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0 && c === ')') return out;
      depth--;
    }
    out += c;
    i++;
    if (out.length > 4000) return out;
  }
  return null;
}

/**
 * Resolve one expression that fills an SSE event-name slot.
 *
 * Named arguments rather than positional, deliberately: the two call sites
 * differ in ONE flag whose value is the difference between reading two real
 * events and losing them (see preferParam below), and a boolean in the twelfth
 * position is a defect waiting to happen.
 *
 * @param {object}   o
 * @param {string}   o.expr        the argument text to resolve
 * @param {string}   o.src         comment-stripped source of the file it is in
 * @param {string}   o.file        absolute path of that file
 * @param {number}   o.offset      byte offset of the expression, for scoping
 * @param {string}   o.where       human-readable provenance recorded on a hit
 * @param {Function} o.add         (name, where) => void
 * @param {Map}      o.emitters    keyed emitter table; promoted in place
 * @param {object}   o.unresolved  sink with .push, for names it cannot read
 * @param {string[]} o.goProd      non-test Go files
 * @param {Map}      o.goCode      file -> comment-stripped source
 * @param {Function} o.goRel       file -> repo-relative path
 * @param {boolean}  o.preferParam see the ORDER MATTERS note in the body
 * @returns {boolean} true when at least one producer or emitter was recorded
 */
function resolveNameExpression({
  expr,
  src,
  file,
  offset,
  where,
  add,
  emitters,
  unresolved,
  goProd,
  goCode,
  goRel,
  preferParam,
}) {
  if (typeof preferParam !== 'boolean') {
    // Not a style check. The two orders below resolve the SAME identifier to
    // different things, so a caller that forgets to say which site it is would
    // silently take whichever branch undefined falls into. That is how
    // sandbox_stdout and sandbox_stderr were lost once already.
    throw new Error('resolveNameExpression: preferParam must be stated by the caller');
  }
  const arg = expr.trim();

  const lit = goStringLiteral(arg);
  if (lit !== null) {
    if (EVENT_NAME_SHAPE.test(lit)) {
      add(lit, where);
      return true;
    }
    if (lit === '') {
      // sse_writer.go buffers a bare data frame as EventType: "" — no event
      // line at all. Deliberate, and not a name this gate can or should read.
      return true;
    }
  }

  /** Every `x := "literal"` / `X = "literal"` for `name`, anywhere in `text`. */
  const literalAssignments = (name, text) => {
    const re = new RegExp(/\b/.source + name + /\s*:?=\s*"([a-z][a-z0-9_.]*)"/.source, 'g');
    const out = [];
    let m;
    while ((m = re.exec(text))) out.push(m[1]);
    return out;
  };

  // A bare identifier.
  if (/^[A-Za-z_]\w*$/.test(arg)) {
    // ORDER MATTERS, and getting it wrong cost two real events.
    //
    // At a WRITE SITE (inside the helper that formats the wire bytes) the name
    // is the helper's own parameter, and the right move is to promote the
    // helper to an emitter and go looking at ITS call sites.
    //
    // At a CALL SITE the name is usually a local. sandboxapi/service.go sets
    // eventName := "sandbox_stdout" and reassigns it to "sandbox_stderr" for
    // the other pipe. Because emitSSEEvent(w, flusher, eventName string, ...)
    // is declared EARLIER IN THE SAME FILE and takes a parameter of that exact
    // name, a param-first order matched the wrong binding, resolved to "the
    // emitter is an emitter", and lost both names — which then surfaced as
    // SSE_EVENT.SANDBOX_STDOUT/STDERR "declared, never emitted". This resolver
    // has no scope analysis; the ordering is how it compensates, and that is
    // stated rather than hidden.
    //
    // AND THE ORDERING ALONE WAS NOT ENOUGH. P0-212 hit the same defect from
    // the other side, in the same file, one level in: a new local closure
    // `emit` took a parameter ALSO called eventName, and at its inner call the
    // whole-file tryLocal matched `eventName := "sandbox_stdout"` — a different
    // binding, in a different closure, further down the file — returned true,
    // and short-circuited before tryParam could promote `emit`. Four events the
    // handler was still emitting under their exact names went missing. An
    // ordering heuristic cannot fix a file with two bindings of one name
    // whichever way it points, so a SCOPED look now runs before both. See the
    // comment on tryLocalInScope below; this note is here because this is where
    // the next reader will believe the problem was already solved.
    const localFirst = !preferParam;

    // The innermost enclosing callable, and the text from its declaration up to
    // this use.
    //
    // P0-212 — WHY THE SCOPED LOOK CAME FIRST. handleSandboxExecStream grew a
    // mutex, because a heartbeat ticker now writes from a different goroutine
    // than the exec callback, so its five emits went through a local closure:
    //
    //     emit := func(eventName string, data map[string]interface{}) error {
    //         sseMu.Lock(); defer sseMu.Unlock()
    //         return emitSSEEvent(w, flusher, eventName, data)
    //     }
    //
    // At that inner call the whole-file tryLocal matched `eventName :=
    // "sandbox_stdout"` — a DIFFERENT binding, in a different closure, further
    // down the same file — returned true, and short-circuited before tryParam
    // could promote `emit`. So `emit` was never an emitter, its four
    // literal-named call sites were never read, and sandbox_start,
    // sandbox_output, sandbox_complete and sandbox_error surfaced as "declared,
    // never emitted" while the handler was emitting all four under those exact
    // names. The events were fine; the extractor had lost them.
    //
    // That is the SAME defect as the one the comment above records, one level
    // in: this resolver has no scope analysis, and a file with two bindings of
    // one name defeats an ordering heuristic whichever way the ordering points.
    // Looking in the enclosing callable FIRST is not another ordering tweak —
    // it is the only one of the three attempts that asks the question Go
    // actually answers, since a local must be declared inside the callable that
    // uses it and before the use.
    //
    // The whole-file tryLocal is kept as the LAST attempt rather than replaced,
    // so nothing that resolves today stops resolving: a package-level
    // `Name = "literal"` is still found, it is simply no longer allowed to
    // outrank a binding in the caller's own scope.
    const innermost = enclosingCallables(src, offset)[0];
    const scopeText = innermost ? src.slice(innermost.at, offset) : null;

    const tryLocalInScope = () => {
      if (scopeText === null) return false;
      const hits = literalAssignments(arg, scopeText);
      for (const h of hits) add(h, where + ' via ' + arg);
      return hits.length > 0;
    };
    const tryLocal = () => {
      const hits = literalAssignments(arg, src);
      for (const h of hits) add(h, where + ' via ' + arg);
      return hits.length > 0;
    };
    const tryParam = () => {
      // INNERMOST ONLY. enclosingCallables returns every callable whose body
      // this offset could be inside; taking any but the nearest is how a
      // ResponseWriter named w — a parameter of the outer HTTP handler and of
      // nothing closer — turns four request handlers into SSE emitters.
      if (!innermost) return false;
      const idx = innermost.params.indexOf(arg);
      if (idx === -1) return false;
      promoteEmitter(emitters, innermost, idx, file, where);
      return true;
    };

    if (localFirst) {
      if (tryLocalInScope()) return true;
      if (tryParam()) return true;
      if (tryLocal()) return true;
    } else {
      if (tryParam()) return true;
      if (tryLocal()) return true;
    }
    // A local fed by a mapper. research_handlers.go writes
    // sseEventName := mapPhaseToSSEEvent(event.Phase) and then formats with
    // sseEventName, so without this the ENTIRE research event family reads as
    // consumed-with-no-producer — eleven false accusations that would have
    // buried the two real ones (P3-199).
    if (resolveThroughMapper(arg, src, where, add, goProd, goCode)) return true;
  }

  // A SELECTOR: streaming.EventError, evt.EventType. Two real shapes, both
  // present in this tree and both previously unreadable.
  const sel = /^[A-Za-z_]\w*\.([A-Za-z_]\w*)$/.exec(arg);
  if (sel) {
    const field = sel[1];
    let found = false;

    // (a) A package-level constant. internal/streaming/constants.go declares
    //     EventError = "error" and server.go writes
    //     sw.WriteEventBuffered(streaming.EventError, ...). The declaration is
    //     in a different file from the use, so this search is tree-wide.
    for (const g of goProd) {
      for (const h of literalAssignments(field, goCode.get(g))) {
        add(h, where + ' via ' + arg);
        found = true;
      }
    }
    if (found) return true;

    // (b) A struct field fed from a parameter. sse_writer.go buffers events as
    //     bufferedEvent{EventType: eventType, ...} inside
    //     WriteEventBuffered(eventType string, ...) and later REPLAYS them with
    //     fmt.Fprintf(..., evt.EventType, ...). The replay invents no names —
    //     they entered at the parameter — so the right answer is to promote
    //     THAT function and go read its call sites.
    const fieldFrom = new RegExp(/\b/.source + field + /\s*:\s*([A-Za-z_]\w*)\b/.source, 'g');
    let fm;
    while ((fm = fieldFrom.exec(src))) {
      const fn = enclosingCallables(src, fm.index)[0];
      if (!fn) continue;
      const idx = fn.params.indexOf(fm[1]);
      if (idx === -1) continue;
      promoteEmitter(emitters, fn, idx, file, where);
      found = true;
    }
    if (found) return true;
  }

  // A registered phase mapper, called inline.
  const call = /^([A-Za-z_]\w*)\s*\(/.exec(arg);
  if (call) {
    const mapper = PHASE_MAPPERS.find((p) => p.fn === call[1]);
    if (mapper) {
      resolveMapper(mapper, where + ' via ' + mapper.fn, add, goProd, goCode);
      return true;
    }
  }

  unresolved.push({
    file: goRel(file),
    why: 'unreadable event-name expression',
    text: arg.slice(0, 120),
  });
  return false;
}

/** Record a callable as an emitter whose event name arrives at argument idx. */
function promoteEmitter(emitters, fn, idx, file, where) {
  // A CLOSURE key carries its file. Two files can declare
  // `send := func(kind string, payload any)` -- orchestrator_api.go and
  // orchestrator_runs.go both do -- and since a closure is only searched in
  // the file that declares it, collapsing them onto one key means only
  // whichever was promoted first ever gets read. That silently lost
  // `send("snapshot", history)` and reported `snapshot` as a client event with
  // no producer, which is a fabricated finding of exactly the kind RULE 2 is
  // supposed to be trusted for.
  const key = (fn.kind === 'closure' ? file + '|' : '') + fn.kind + ':' + fn.name + '#' + idx;
  if (!emitters.has(key)) {
    emitters.set(key, { name: fn.name, kind: fn.kind, idx, file, where: [] });
  }
  emitters.get(key).where.push(where);
}

/** A local assigned from a registered mapper. */
function resolveThroughMapper(name, src, where, add, goProd, goCode) {
  for (const mapper of PHASE_MAPPERS) {
    const via = new RegExp(/\b/.source + name + /\s*:?=\s*/.source + mapper.fn + /\s*\(/.source);
    if (via.test(src)) {
      resolveMapper(mapper, where + ' via ' + mapper.fn, add, goProd, goCode);
      return true;
    }
  }
  return false;
}

/** Exported so the gate can fail loudly when a registered mapper stops existing. */
export function resolveMapper(mapper, where, add, goProd, goCode) {
  let body = null;
  for (const f of goProd) {
    const src = goCode.get(f);
    const at = src.indexOf('func ' + mapper.fn + '(');
    if (at === -1) continue;
    const close = src.indexOf('\n}', at);
    body = src.slice(at, close === -1 ? src.length : close);
    break;
  }
  if (body === null) return { ok: false, reason: 'mapper-missing' };

  const producedInputs = new Set();
  const fieldAssign = new RegExp(mapper.inputField + '\\s*:\\s*"([a-z][a-z0-9_]*)"', 'g');
  for (const f of goProd) {
    const src = goCode.get(f);
    let m;
    fieldAssign.lastIndex = 0;
    while ((m = fieldAssign.exec(src))) producedInputs.add(m[1]);
  }
  if (producedInputs.size === 0) return { ok: false, reason: 'no-input-literals' };

  const clauses = body.split(/\n\s*case\s+/).slice(1);
  for (const clause of clauses) {
    const head = clause.split(':')[0];
    const inputs = [...head.matchAll(/"([a-z][a-z0-9_]*)"/g)].map((x) => x[1]);
    const ret = /return\s+"([a-z][a-z0-9_.]*)"/.exec(clause);
    if (!ret) continue;
    if (inputs.some((p) => producedInputs.has(p))) add(ret[1], where);
  }
  const def = /\n\s*default:\s*\n\s*return\s+"([a-z][a-z0-9_.]*)"/.exec(body);
  if (def) add(def[1], where + ' (default arm)');
  return { ok: true, inputs: producedInputs.size };
}
