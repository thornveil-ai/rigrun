// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-951 — the adversarial fixture RULE 9 had to survive.
 *
 * Seven instruments in this repository have been caught blind to the exact case
 * they were built for: a gate matching its own prose, one reading a glyph
 * instead of a vocabulary, one that saw a lowercase verb only, ones that could
 * not see past a string literal or a comment. RULE 9 is assumed to be the
 * eighth until something adversarial says otherwise, and this file is that
 * something.
 *
 * It exercises `analyzeRouting` — the new logic — directly, over synthetic
 * sources built for each way it could be wrong. Two failure directions are
 * tested separately and they are NOT symmetric:
 *
 *   ACCUSING A REACHABLE ARM is the worse one. A gate that invents a finding
 *   teaches its readers to stop reading it, and this repository has the
 *   receipts. The first describe block is seven false-positive traps, one per
 *   shape that a naive version of this analysis gets wrong.
 *
 *   MISSING AN UNREACHABLE ARM is the defect RULE 9 exists for. The second
 *   block pins the shapes it must catch, including the exact one it was written
 *   against, the decoy that defeated RULE 3 until wave 49, and the empty
 *   subject that must exit 2 rather than pass.
 *
 * The end-to-end proof that the whole gate fails the build on the real defect
 * is the falsification in the wave log, not here: deleting
 * `case 'codegen.isolation':` from the router makes `npm run wiring:gate` exit
 * 1 and name the arm. This file is about the analysis being right for reasons,
 * on shapes that are not in the tree yet.
 */

import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { analyzeRouting } from '../lib/sse-routing.mjs';

/**
 * Build the `{file, line, labels, node, sf, labelOf}` records wiring-gate.mjs
 * hands to `analyzeRouting`.
 *
 * DELIBERATELY MORE PERMISSIVE than the gate's own discovery: every switch with
 * string-literal case labels qualifies here. The gate's `known.length >= 2 &&
 * looksLikeDispatch` filter is RULE 1's contract and is already exercised by
 * the real run; narrowing the fixtures to it would mean a fixture that only
 * proves the filter, not the routing.
 */
function harness(files: Record<string, string>) {
  const sfs = new Map<string, ts.SourceFile>();
  for (const [name, text] of Object.entries(files)) {
    sfs.set(name, ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  }
  const labelOf = (clause: ts.CaseClause) =>
    ts.isStringLiteral(clause.expression) ? clause.expression.text : null;

  const dispatchSwitches: unknown[] = [];
  for (const [name, sf] of sfs) {
    const visit = (n: ts.Node) => {
      if (ts.isSwitchStatement(n)) {
        const labels: string[] = [];
        for (const c of n.caseBlock.clauses) {
          if (ts.isCaseClause(c)) {
            const v = labelOf(c);
            if (v !== null) labels.push(v);
          }
        }
        if (labels.length > 0) {
          dispatchSwitches.push({
            file: name,
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            labels,
            node: n,
            sf,
            labelOf,
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  return analyzeRouting({
    files: [...sfs.keys()],
    sourceFile: (f: string) => sfs.get(f)!,
    isTest: () => false,
    dispatchSwitches,
  });
}

/**
 * The findings this analysis would have the gate FAIL on, in the gate's own
 * `<event> -> <handler>()` form.
 *
 * PER ARM, matching wiring-gate.mjs. The rule's first cut asked "is this event
 * reachable ANYWHERE" and that is what the fallthrough mutation below exposed:
 * with the group walk broken, four codegen arms were computed wrong and the
 * real gate still exited 0, because the ROUTER's own switch also has a case for
 * each of those names and that counted as reachable. The unit has to be the
 * (event, switch) pair or a broken analysis is invisible in production.
 */
function unreachable(res: ReturnType<typeof harness>): string[] {
  const out: string[] = [];
  for (const [name, r] of res.routes) {
    for (const g of r.gated) out.push(`${name} -> ${g.handler}()`);
  }
  return out.sort();
}

/** The real shape: a callback threaded through a hook by way of a ref. */
const REAL_SHAPE = {
  'router.ts': `
    function useStreamingChat(options: any) {
      const { onCodegenEvent } = options;
      const onCodegenEventRef = useRef(onCodegenEvent);
      onCodegenEventRef.current = onCodegenEvent;
      function handleSSEEvent(event: any) {
        switch (event.event) {
          case 'codegen.start':
          case 'codegen.complete':
            onCodegenEventRef.current?.(event.event, event.data);
            break;
        }
      }
      read(handleSSEEvent);
    }
  `,
  'consumer.ts': `
    const opts = {
      onCodegenEvent: (eventName: string, data: unknown) => {
        switch (eventName) {
          case 'codegen.start': { use(data); break; }
          case 'codegen.isolation': { use(data); break; }
          case 'codegen.complete': { use(data); break; }
        }
      },
    };
  `,
};

describe('RULE 9 does not accuse a reachable arm', () => {
  it('a fallthrough group reaches its FIRST label, not only its last', () => {
    // `case a: case b: fwd()` puts the statements on `b`. A walk that read only
    // the owning clause would report `a` unreachable — a fabricated finding on
    // the single most common shape in the router this rule was written for.
    const res = harness({
      'r.ts': `
        const h = (n: string) => { switch (n) { case 'a': break; case 'b': break; case 'c': break; } };
        function router(e: any) {
          switch (e.event) {
            case 'a':
            case 'b':
            case 'c':
              h(e.event);
              break;
          }
        }
      `,
    });
    expect(unreachable(res)).toEqual([]);
  });

  it('a router that forwards from its default arm makes everything reachable', () => {
    const res = harness({
      'r.ts': `
        const h = (n: string) => { switch (n) { case 'a': break; case 'zzz': break; } };
        function router(e: any) {
          switch (e.event) {
            case 'a': break;
            default: h(e.event); break;
          }
        }
      `,
    });
    expect(unreachable(res)).toEqual([]);
  });

  it('a renamed argument is UNCONSTRAINED, never a narrowing', () => {
    // `const n = e.event; h(n, d)` inside `case 'a':` does forward 'a' — but
    // the analysis cannot see that `n` is the discriminant, and guessing that
    // it is would be a narrowing claimed without proof. The honest answer is
    // "cannot constrain", which means no accusation.
    const res = harness({
      'r.ts': `
        const h = (n: string) => { switch (n) { case 'a': break; case 'b': break; } };
        function router(e: any) {
          switch (e.event) {
            case 'a': { const n = e.event; h(n); break; }
          }
        }
      `,
    });
    expect(unreachable(res)).toEqual([]);
  });

  it('two routers UNION: an arm reached by either one is reachable', () => {
    const res = harness({
      'r.ts': `
        const h = (n: string) => { switch (n) { case 'a': break; case 'b': break; } };
        function routerA(e: any) { switch (e.event) { case 'a': h(e.event); break; } }
        function routerB(e: any) { switch (e.event) { case 'b': h(e.event); break; } }
      `,
    });
    expect(unreachable(res)).toEqual([]);
  });

  it('a literal call site narrows to that literal and nothing else', () => {
    const res = harness({
      'r.ts': `
        const h = (n: string) => { switch (n) { case 'a': break; case 'b': break; } };
        function boot() { h('a'); h('b'); }
      `,
    });
    expect(unreachable(res)).toEqual([]);
  });

  it('a switch whose discriminant is a local reads the wire and is never gated', () => {
    // imagegenStore and both orchestrator stream parsers are this shape: the
    // event name is parsed out of the bytes in the same function. Nothing
    // forwards to them, and reporting every arm they hold would be six
    // fabricated findings on the first run.
    const res = harness({
      'r.ts': `
        function read(chunk: string) {
          let currentEvent = '';
          for (const line of chunk.split('\\n')) {
            currentEvent = line;
            switch (currentEvent) { case 'a': break; case 'b': break; }
          }
        }
      `,
    });
    expect(unreachable(res)).toEqual([]);
    expect(res.readers).toHaveLength(1);
  });

  it('abstains, loudly, when it cannot resolve a caller at all', () => {
    // A handler reached by a mechanism this analysis does not model — a
    // registry keyed by string, a dynamically built dispatch table — has no
    // resolvable caller. Silence would be a pass it did not earn, so the
    // handler is reported as UNRESOLVED and every arm it holds abstains.
    const res = harness({
      'r.ts': `
        const registry: Record<string, unknown> = {
          onThing: (eventName: string) => { switch (eventName) { case 'a': break; case 'b': break; } },
        };
      `,
    });
    expect(unreachable(res)).toEqual([]);
    expect(res.unresolvedHandlers.map((h) => h.handler)).toEqual(['onThing']);
    expect(res.routes.get('a')!.unresolved).toHaveLength(1);
  });
});

describe('RULE 9 catches the arm no router reaches', () => {
  it('names the event, the arm, the router and what the router DOES forward', () => {
    const res = harness(REAL_SHAPE);
    expect(unreachable(res)).toEqual(['codegen.isolation -> onCodegenEvent()']);

    const gated = res.routes.get('codegen.isolation')!.gated[0];
    expect(gated.handler).toBe('onCodegenEvent');
    expect(gated.forwards).toEqual(['codegen.complete', 'codegen.start']);
    expect(gated.routers).toContain('router.ts:');
  });

  it('follows the ref alias by ASSIGNMENT, not by a `Ref` name suffix', () => {
    // The same wiring with the ref named `sink`. A suffix rule would fail to
    // resolve the caller, fall back to "unresolved", and abstain — which is how
    // a gate stops working without saying so.
    const renamed = {
      'router.ts': REAL_SHAPE['router.ts'].replace(/onCodegenEventRef/g, 'sink'),
      'consumer.ts': REAL_SHAPE['consumer.ts'],
    };
    const res = harness(renamed);
    // The point of the case: the CALLBACK's caller is still resolved through
    // the renamed ref. (`handleSSEEvent` is referenced and never called in this
    // fixture, so it is legitimately unresolved and abstains — which is the
    // behaviour the previous describe block pins.)
    expect(res.unresolvedHandlers.map((h) => h.handler)).not.toContain('onCodegenEvent');
    expect(unreachable(res)).toEqual(['codegen.isolation -> onCodegenEvent()']);
  });

  it('is not fooled by the event name appearing in a comment or a string', () => {
    // The shape that defeated RULE 3 until wave 49: a matcher run over source
    // text rather than over syntax. `codegen.isolation` appears twice in the
    // router here and is forwarded neither time.
    const decoy = {
      'router.ts': REAL_SHAPE['router.ts'].replace(
        'onCodegenEventRef.current?.(event.event, event.data);',
        "// TODO: forward 'codegen.isolation' here one day\n" +
          "            const label = 'codegen.isolation';\n" +
          '            void label;\n' +
          '            onCodegenEventRef.current?.(event.event, event.data);',
      ),
      'consumer.ts': REAL_SHAPE['consumer.ts'],
    };
    // The decoy must actually be in the file, or the case proves nothing.
    expect(decoy['router.ts'].match(/codegen\.isolation/g)).toHaveLength(2);
    const res = harness(decoy);
    expect(unreachable(res)).toEqual(['codegen.isolation -> onCodegenEvent()']);
  });

  it('a subject with no downstream switch and no call site is reported as empty, not as clean', () => {
    // The non-vacuity input. wiring-gate.mjs turns each of these into exit 2
    // (`blind`), and this pins the two numbers that decision reads.
    const none = harness({
      'r.ts': `function read(c: string) { let cur = ''; cur = c; switch (cur) { case 'a': break; case 'b': break; } }`,
    });
    expect(none.downstream).toHaveLength(0);
    expect(none.callSites).toBe(0);
  });
});
