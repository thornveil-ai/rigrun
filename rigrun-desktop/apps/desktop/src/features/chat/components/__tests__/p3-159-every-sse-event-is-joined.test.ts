// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-159, P3-199 and P3-186 — the three halves of one defect.
//
// This project's dominant defect is a complete, typed, tested subsystem with
// nothing calling it, and on the EVENT path it was invisible. Every SSE
// dispatch switch in the app ended without a `default` arm, or with
// `default: break`; useStreamingChat's router said so in its own comment,
// "Unknown event types are silently ignored". So a server could ship a new
// event to a client that had no case for it, and a client could carry a
// handler, a typed payload and a store action for an event no server had ever
// sent, and neither half made a sound. `research_query_refinement` and
// `research_synthesis_progress` lived in that state for five waves.
//
// WHY THIS TEST EXISTS ALONGSIDE scripts/wiring-gate.mjs, WHICH ALSO CHECKS IT.
// The gate reads the Go tree, so it can only run where the Go tree is. This
// suite runs on the desktop alone, and these three facts are cheap to hold
// here: no dispatch switch is silent, the two dead events are gone from every
// layer, and the reporter the arms depend on is real. If the gate is ever
// removed from CI, this is what is left.
//
// The last block asserts against SOURCE TEXT, which is deliberate and is the
// shape of the finding: "no dispatch switch discards silently" is a fact about
// every switch in the tree, not about one render. There is no runtime moment at
// which it can be observed.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

import { SSE_EVENT, reportUnhandledSSEEvent, unhandledSSEEvents } from '@rigrun/network';

const HERE = path.resolve(__dirname, '..', '..', '..', '..'); // apps/desktop/src

/** Files that dispatch on an SSE event name. Discovered, not listed. */
const DISPATCHERS = [
  'hooks/useSendMessage.ts',
  'features/chat/useStreamingChat.ts',
  'features/orchestrator/api.ts',
  'stores/imagegenStore.ts',
];

function read(rel: string): string {
  return fs.readFileSync(path.join(HERE, rel), 'utf8');
}

/**
 * Source with every comment blanked, so prose about a fix cannot fail the test
 * for it.
 *
 * Split on /\r?\n/ and not on '\n'. These files are CRLF, and in JavaScript `.`
 * does not match `\r` — it is a line terminator — so `//.*$` silently matches
 * nothing on a line that still ends in one, and every comment survives the
 * strip. The first version of this helper did exactly that and the assertion
 * below failed on the paragraph explaining the fix it was checking for.
 */
function codeOf(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

/** The member names of a named interface. */
function propNames(src: string, iface: string): string[] {
  const sf = ts.createSourceFile('x.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === iface) {
      for (const m of n.members) {
        if (ts.isPropertySignature(m) && ts.isIdentifier(m.name)) out.push(m.name.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // An interface that parsed to nothing would make every assertion below
  // vacuously true. P0-130's lesson, applied to a test.
  if (out.length === 0) throw new Error(`interface ${iface} parsed to zero members`);
  return out;
}

describe('P3-159: no SSE dispatch switch discards an unknown event silently', () => {
  // A switch counts as a dispatcher when two or more of its case labels name a
  // known SSE event. Reading `SSE_EVENT` for the vocabulary rather than a
  // hand-written list is what keeps this honest when the vocabulary changes.
  const eventValues = new Set<string>([
    ...Object.values(SSE_EVENT),
    // The orchestrator stream speaks a vocabulary that is NOT in SSE_EVENT.
    // internal/server/orchestrator_runs.go and orchestrator_api.go emit
    // `snapshot`, `progress` and `done` through their own `send` closures, and
    // features/orchestrator/api.ts dispatches on the raw strings. That is a
    // real finding in its own right — one product, two event vocabularies, only
    // one of them declared — and it is listed here rather than worked around,
    // because without it this test cannot SEE either orchestrator switch and
    // would pass by measuring nothing.
    'snapshot',
    'progress',
    'done',
  ]);

  function dispatchSwitches(file: string) {
    const src = read(file);
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const found: { line: number; hasLoudDefault: boolean }[] = [];

    const labelOf = (clause: ts.CaseClause): string | null => {
      const e = clause.expression;
      if (ts.isStringLiteral(e)) return e.text;
      if (
        ts.isPropertyAccessExpression(e) &&
        ts.isIdentifier(e.expression) &&
        e.expression.text === 'SSE_EVENT'
      ) {
        return (SSE_EVENT as Record<string, string>)[e.name.text] ?? null;
      }
      return null;
    };

    const visit = (n: ts.Node): void => {
      if (ts.isSwitchStatement(n)) {
        let known = 0;
        let def: ts.DefaultClause | null = null;
        for (const clause of n.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) {
            def = clause;
            continue;
          }
          const v = labelOf(clause);
          if (v !== null && eventValues.has(v)) known++;
        }
        if (known >= 2) {
          found.push({
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            hasLoudDefault:
              def !== null && /reportUnhandledSSEEvent\s*\(|console\./.test(def.getText(sf)),
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  it.each(DISPATCHERS)('%s: every dispatch switch has a loud default arm', (file) => {
    const switches = dispatchSwitches(file);
    // A file that yields no switches means the extraction stopped working, not
    // that the file became clean. P0-130's lesson, applied to a test.
    expect(switches.length).toBeGreaterThan(0);
    const silent = switches.filter((s) => !s.hasLoudDefault).map((s) => `${file}:${s.line}`);
    expect(silent).toEqual([]);
  });

  it('reportUnhandledSSEEvent warns once per name and counts every occurrence', () => {
    unhandledSSEEvents.delete('a_made_up_event');
    const warned: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args);
    try {
      reportUnhandledSSEEvent('a-test', 'a_made_up_event');
      reportUnhandledSSEEvent('a-test', 'a_made_up_event');
      reportUnhandledSSEEvent('a-test', 'a_made_up_event');
    } finally {
      console.warn = original;
    }
    // Loud, but not once per delta: a stream can carry thousands.
    expect(warned).toHaveLength(1);
    expect(String(warned[0][0])).toContain('a_made_up_event');
    // The count is the half that survives into production, where nobody is
    // reading a console.
    expect(unhandledSSEEvents.get('a_made_up_event')).toBe(3);
    unhandledSSEEvents.delete('a_made_up_event');
  });
});

describe('P3-199: the two events no server ever emitted are gone from every layer', () => {
  const DEAD = ['research_query_refinement', 'research_synthesis_progress'];

  it('are not in the SSE vocabulary', () => {
    expect(Object.values(SSE_EVENT)).not.toContain(DEAD[0]);
    expect(Object.values(SSE_EVENT)).not.toContain(DEAD[1]);
  });

  it.each(DISPATCHERS)('%s carries no handler for them', (file) => {
    const src = read(file);
    for (const name of DEAD) expect(src).not.toContain(name);
  });

  it('researchStore has no writer and no state for them', () => {
    const src = read('stores/researchStore.ts');
    for (const symbol of [
      'addQueryRefinement',
      'updateSynthesisProgress',
      'queryRefinements',
      'synthesisProgress',
    ]) {
      expect(src).not.toContain(symbol);
    }
  });

  it('research_error, whose consumer WAS correct, kept its handler', () => {
    // The opposite decision to the two above, and the reason both are right:
    // a research failure used to arrive as ordinary report content reading
    // "Research failed: ...", so researchStore.setError never fired and the
    // message metadata never reached phase 'error'. The consumer was already
    // built and correct; it was the producer that was missing, and the server
    // now emits the event before streaming the same content as before.
    expect(read('hooks/useSendMessage.ts')).toContain("case 'research_error'");
  });
});

describe('P3-186: no advertised shortcut has an unreachable handler', () => {
  const overlay = read('features/chat/components/keyboard-shortcuts-overlay.tsx');
  const hook = read('features/chat/components/use-chat-keyboard-shortcuts.ts');
  const layout = read('features/chat/components/chat-layout.tsx');

  it('the shortcuts overlay still advertises shortcuts', () => {
    // Same P0-130 guard: an empty overlay would make every assertion below
    // vacuously true.
    expect(overlay.match(/<Shortcut /g)?.length ?? 0).toBeGreaterThan(5);
  });

  it('Ctrl+L is neither advertised nor bound', () => {
    // It was bound, to an `onClear` prop that chat-layout declared and its one
    // and only caller never passed — so the branch could not run. Ctrl+L was
    // advertised nowhere, so there was no behaviour to preserve. Removed on
    // both sides rather than wired to an invented "clear conversation".
    // Asserted against the CODE, not the file text. Both files now carry a
    // paragraph explaining why onClear was removed, and a naive substring
    // search would be failed by the explanation of the fix — the test would
    // then only pass if the reasoning were deleted too.
    expect(propNames(hook, 'ChatKeyboardShortcutsOptions')).not.toContain('onClear');
    expect(propNames(layout, 'ChatLayoutProps')).not.toContain('onClear');
    expect(codeOf(hook)).not.toContain('onClearRef');
    expect(codeOf(hook)).not.toMatch(/e\.key === 'l'/);
    expect(overlay).not.toMatch(/\+L['"`]/);
    expect(read('features/sidebar/settings-dialog.tsx')).not.toContain('label="Clear conversation"');
  });

  it('every prop ChatLayout still declares is one page.tsx passes', () => {
    // The class fix, not the instance fix: P3-149 removed onExportConversation
    // and wired onShareConversation, and `onClear`, `onSearch`, `streamingTier`
    // and `inputTokenCount` survived that wave in the same file with the same
    // defect. This asserts the whole interface against the single call site.
    const page = fs.readFileSync(path.resolve(HERE, '..', '..', '..', 'src', 'app', 'page.tsx'), 'utf8');
    const call = page.slice(page.indexOf('<ChatLayout'));
    const end = call.indexOf('/>');
    expect(end).toBeGreaterThan(0);
    const passed = new Set(
      [...call.slice(0, end).matchAll(/^\s{10}([a-zA-Z][a-zA-Z0-9]*)=/gm)].map((m) => m[1]),
    );
    expect(passed.size).toBeGreaterThan(5);

    const sf = ts.createSourceFile(
      'chat-layout.tsx',
      layout,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const declared: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isInterfaceDeclaration(n) && n.name.text === 'ChatLayoutProps') {
        for (const m of n.members) {
          if (ts.isPropertySignature(m) && ts.isIdentifier(m.name)) declared.push(m.name.text);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(declared.length).toBeGreaterThan(5);

    expect(declared.filter((d) => !passed.has(d))).toEqual([]);
  });
});
