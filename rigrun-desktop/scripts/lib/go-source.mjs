// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Reading the Go tree from a Node gate, without a Go parser.
 *
 * scripts/wiring-gate.mjs has to answer two questions about `../go-server`:
 * which SSE event names does the server emit, and which exported declarations
 * does nothing reference. Both are textual questions and neither needs a type
 * checker, but both are wrong without one thing: COMMENTS AND STRING LITERALS
 * MUST NOT COUNT AS REFERENCES.
 *
 * That is not a nicety. `security.ValidateAndEnforceClassification` — the dead
 * X-Classification allow-list of FINISH.md P0-143 — is named in its own doc
 * comment and in three sentences of prose inside a test file. A reference
 * counter that reads comments sees four "callers" for a function with none,
 * and the gate reports a confident pass on precisely the symbol it exists to
 * find. Measured: with comments counted, this repository has ONE zero-reference
 * exported declaration; with comments stripped it has considerably more, and
 * P0-143's function is among them.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Directories that are not this project's Go source. */
const SKIP = new Set(['vendor', 'node_modules', '.git', 'testdata', 'bin', 'dist']);

/** Every `.go` file under a directory. */
export function walkGo(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP.has(e.name)) continue;
      walkGo(p, out);
    } else if (e.name.endsWith('.go')) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Return `src` with every comment and every string/rune literal replaced by a
 * space, so an identifier scan over the result counts CODE references only.
 *
 * Written as a scanner rather than a regex because Go's raw strings (backtick)
 * may contain `//`, `"` and newlines, and a regex that gets that wrong strips
 * half a file and reports its symbols as dead.
 */
export function stripGo(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const BACKSLASH = String.fromCharCode(92);
  const BACKTICK = String.fromCharCode(96);
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (c === '"' || c === BACKTICK || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (quote !== BACKTICK && src[i] === BACKSLASH) i++;
        i++;
      }
      i++;
      out += ' ';
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Return `src` with every comment blanked to spaces and EVERY OTHER BYTE LEFT
 * WHERE IT WAS, so string literals survive and offsets still line up.
 *
 * `stripGo` above is for counting references and throws away string literals
 * too. The SSE extractor cannot use it: the event names it is looking for ARE
 * string literals. But it cannot use the raw source either. Measured on this
 * tree, `memory_handlers.go` contains the prose
 *
 *     // ... the dialects the client can legitimately send (FOUO, "Top
 *     // Secret") onto the tags the store actually writes.
 *
 * and `send (` there matched the `send := func(kind string, …)` emitter
 * declared in a different file, which reported `FOUO` as an SSE event name the
 * gate could not read — a hard failure produced entirely by a comment.
 *
 * Length is preserved character for character because the resolver takes a
 * source OFFSET and walks backwards from it to find the enclosing function. Cut
 * a comment out instead of blanking it and every offset after it shifts, which
 * silently attributes an argument to the wrong function.
 */
export function stripGoComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const BACKSLASH = String.fromCharCode(92);
  const BACKTICK = String.fromCharCode(96);
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (c === '"' || c === BACKTICK || c === "'") {
      const quote = c;
      out += c;
      i++;
      while (i < n && src[i] !== quote) {
        if (quote !== BACKTICK && src[i] === BACKSLASH) {
          out += src[i];
          i++;
        }
        if (i < n) {
          out += src[i];
          i++;
        }
      }
      if (i < n) {
        out += src[i];
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Return `src` with every comment AND every string/rune literal blanked to
 * spaces, with LINE NUMBERS AND COLUMNS PRESERVED EXACTLY — FINISH.md P0-222.
 *
 * The two strippers above each fail one half of what a line-anchored
 * declaration parser needs:
 *
 *   `stripGo`         throws string literals away ENTIRELY, and a backtick raw
 *                     string spanning 40 lines collapses to one space. Line 700
 *                     of the output is not line 700 of the file, so every
 *                     `file:line` it produced would be wrong.
 *   `stripGoComments` keeps the literals, so a `const (` or a `func Foo(`
 *                     inside a raw SQL/JSON/template string is parsed as a
 *                     declaration and the gate reports a symbol that does not
 *                     exist.
 *
 * This one blanks both and keeps every newline where it was, which is the only
 * combination a `^(var|const|type)\s*\($` / `^\)` block scanner can trust. The
 * blast radius of getting it wrong is not a miscount: RULE 6's grouped-block
 * scanner would enter a block it never leaves and swallow the rest of the file.
 */
export function stripGoPreservingLines(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const BACKSLASH = String.fromCharCode(92);
  const BACKTICK = String.fromCharCode(96);
  const blank = (ch) => (ch === '\n' ? '\n' : ' ');
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += blank(src[i]);
        i++;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (c === '"' || c === BACKTICK || c === "'") {
      const quote = c;
      // THE QUOTE CHARACTERS SURVIVE; only the contents are blanked.
      //
      // Not cosmetic. Go ends a statement at a newline when the last token is a
      // literal, and RULE 6's scanner has to know whether a line continues onto
      // the next. Blank the whole literal and
      //
      //     ActorUser ActorType = "user"
      //
      // becomes `ActorUser ActorType =`, which reads as an unterminated line —
      // so the scanner treats the NEXT declaration as a continuation of it and
      // skips it. Measured against go/ast, that one detail dropped 349 real
      // declarations out of 9,134.
      out += quote;
      i++;
      while (i < n && src[i] !== quote) {
        if (quote !== BACKTICK && src[i] === BACKSLASH) {
          out += ' ';
          i++;
          if (i < n) {
            out += blank(src[i]);
            i++;
          }
          continue;
        }
        out += blank(src[i]);
        i++;
      }
      if (i < n) {
        out += quote;
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Split a Go call's argument list into top-level arguments.
 *
 * `emitArtifactEvent(w, flusher, "artifact_delta", map[string]interface{}{...})`
 * must yield four arguments, not eleven — the map literal contains commas and
 * its keys are string literals of exactly the same shape as an event name. A
 * naive `split(',')` picks `"index"` out of the payload and calls it an emitted
 * event, which is a fabricated producer: the gate would then demand a client
 * consumer for an event that does not exist.
 */
export function splitArgs(argText) {
  const args = [];
  let depth = 0;
  let cur = '';
  let i = 0;
  const n = argText.length;
  const BACKSLASH = String.fromCharCode(92);
  const BACKTICK = String.fromCharCode(96);
  while (i < n) {
    const c = argText[i];
    if (c === '"' || c === BACKTICK || c === "'") {
      const quote = c;
      cur += c;
      i++;
      while (i < n && argText[i] !== quote) {
        if (quote !== BACKTICK && argText[i] === BACKSLASH) {
          cur += argText[i];
          i++;
        }
        if (i < n) {
          cur += argText[i];
          i++;
        }
      }
      if (i < n) {
        cur += argText[i];
        i++;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) {
      args.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

/**
 * The text of every call to `fnName(` in `src`, as an argument-list string.
 * Depth-aware so a nested call inside an argument does not truncate the list.
 *
 * `kind` decides what may precede the name, and it is not cosmetic:
 *
 *   'method'  requires a preceding `.` — a method is always called on a
 *             receiver. Excluding `.` entirely, which the first version did,
 *             loses EVERY method-shaped emitter (`s.emitCodegenEvent`,
 *             `sw.WriteEventBuffered`, `a.writeSSE`), and four whole event
 *             families read as consumed-with-no-producer.
 *   'closure' FORBIDS a preceding `.`, and that is the half that matters.
 *             `agentic_handlers.go` declares both
 *             `func (a *agenticSSE) writeSSE(w, event, data)` and, twice,
 *             `writeSSE := func(event, data)`. One name, two callables, and the
 *             event name sits at a DIFFERENT argument index in each. Match them
 *             together and every `a.writeSSE(w, …)` call gets read against the
 *             closure's index 0, which lands on the ResponseWriter.
 *   'func'    allows either, so a package-qualified `pkg.Foo(` still matches.
 *
 * A DECLARATION is never a call. `func emitSSEEvent(w http.ResponseWriter, …)`
 * matches the 'func' shape, and reading its parameter list as an argument list
 * yields `eventName string` where a name should be — an unreadable-name hole
 * the gate would then fail on, inside a function that is perfectly fine.
 */
/**
 * The same call sites, WITH their source offsets -- FINISH.md P0-290.
 *
 * `callsTo` below is this function with the offsets thrown away, and it is
 * written that way round on purpose: i18n-gate's Go detector needed a
 * balanced-paren call scanner and a second copy of one is exactly the defect
 * these gates exist to find. `start` is the index just past the `(`, so
 * `start + args.indexOf(x)` is the absolute offset of `x` and a caller can
 * report the LINE a message is on -- which for a Go call is very often not the
 * line the call is on.
 *
 * @returns {Array<{args: string, start: number, end: number}>}
 */
export function callSitesTo(src, fnName, kind = 'func') {
  const out = [];
  const before =
    kind === 'method'
      ? /\.\s*/.source
      : kind === 'closure'
        ? /(^|[^A-Za-z0-9_.])/.source
        : /(^|[^A-Za-z0-9_])/.source;
  const re = new RegExp(before + fnName + /\s*\(/.source, 'g');
  const DECL = /func\s+(?:\([^)]*\)\s*)?$/;
  const BACKSLASH = String.fromCharCode(92);
  const BACKTICK = String.fromCharCode(96);
  let m;
  while ((m = re.exec(src))) {
    const nameStart = src.indexOf(fnName, m.index);
    if (DECL.test(src.slice(Math.max(0, nameStart - 80), nameStart))) continue;
    let i = m.index + m[0].length;
    let depth = 1;
    let text = '';
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === '"' || c === BACKTICK || c === "'") {
        const quote = c;
        text += c;
        i++;
        while (i < src.length && src[i] !== quote) {
          if (quote !== BACKTICK && src[i] === BACKSLASH) {
            text += src[i];
            i++;
          }
          if (i < src.length) {
            text += src[i];
            i++;
          }
        }
        if (i < src.length) {
          text += src[i];
          i++;
        }
        continue;
      }
      if (c === '(') depth++;
      if (c === ')') {
        depth--;
        if (depth === 0) break;
      }
      text += c;
      i++;
    }
    out.push({ args: text, start: m.index + m[0].length, end: i });
  }
  return out;
}

/** The text of every call to `fnName(` in `src`, as an argument-list string. */
export function callsTo(src, fnName, kind = 'func') {
  return callSitesTo(src, fnName, kind).map((c) => c.args);
}

/** `"literal"` -> `literal`, anything else -> null. */
export function goStringLiteral(argText) {
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(argText.trim());
  if (!m) return null;
  return m[1].split('\\"').join('"');
}

const GL_BS = String.fromCharCode(92);
const GL_TICK = String.fromCharCode(96);

/**
 * Every double-quoted or backtick-quoted Go literal, with its offset.
 *
 * FINISH.md P3-1826, second half. This was a regex pairing `"` with `"` and a
 * backtick with a backtick, and it did not know that Go has a THIRD literal
 * form: the rune. `'"'` is one character of ordinary Go — parsing code in this
 * tree writes `case ch == '"':` and `r == '"' || r == '<'` — and
 * `stripGoComments` correctly leaves it alone, so the regex met a lone double
 * quote in code position and opened a span on it. From there the pairing was
 * inverted to the end of the file, exactly as the TS side was.
 *
 * Measured over the gate's own Go subject before the fix: 5 files, 368
 * literals mispaired, 202 whose text reached `classify` in no form at all —
 * MORE than the TS half lost. Two of the five are HTTP handlers
 * (`server/fileapi/service.go`, `server/artifact_handlers.go`), and
 * `fileapi/uploadpolicy.go` in the same package carries two baselined hits, so
 * a gated file sat beside a blind one.
 *
 * There is no Go parser available here at zero cost, and one is not needed: a
 * character scan that tracks which delimiter opened the current span is the
 * whole of the fix, and `stripGoComments` twenty lines above in
 * lib/go-source.mjs has done exactly that since it was written. The two halves
 * of this gate disagreed about how to read a file, and only one of them was
 * right.
 *
 * Runes are SKIPPED, not reported: they are one character and can never be a
 * sentence, but they must be consumed or what they contain is read as code.
 */
export function goLiterals(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      const start = i;
      i += 1;
      // An interpreted string literal cannot span a line. Stopping at the
      // newline means an unterminated quote costs one line, not the file.
      while (i < src.length && src[i] !== '"' && src[i] !== '\n') {
        if (src[i] === GL_BS) i += 1;
        i += 1;
      }
      const text = src.slice(start + 1, i).split(GL_BS + '"').join('"').split(GL_BS + 'n').join(' ');
      out.push({ offset: start, text });
      i += 1;
      continue;
    }
    if (c === GL_TICK) {
      const start = i;
      i += 1;
      while (i < src.length && src[i] !== GL_TICK) i += 1;
      out.push({ offset: start, text: src.slice(start + 1, i) });
      i += 1;
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < src.length && src[i] !== "'" && src[i] !== '\n') {
        if (src[i] === GL_BS) i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return out;
}
