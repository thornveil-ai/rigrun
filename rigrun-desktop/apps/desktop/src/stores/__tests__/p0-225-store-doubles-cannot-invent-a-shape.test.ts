// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-225 — the worked prototype, on one store, end to end.
 *
 * P0-225 says converting the first-party store mocks is a design decision and
 * not a codemod, and that is right. This file is the decision, proved on
 * `toolsStore`: SEED THE REAL STORE, do not substitute an invented one. The
 * helper is `./support/seed-store.ts` and its header carries the reasoning.
 *
 * WHY toolsStore FIRST
 * --------------------
 * Its double was the smallest and the most wrong. Eight files carried
 *
 *   useToolsStore: mockZustandStore({ isAgenticActive: false, completeAgentic: vi.fn() })
 *
 * for a store with nine state fields and twelve actions, and `useSendMessage.ts`
 * calls three of the missing actions on exactly that object inside `onToolEvent`
 * — a fire-and-forget SSE handler. That is P0-218's shape (a TypeError in an
 * unawaited promise) sitting on P3-370's surface (tool approval / Code Mode).
 * None of the eight happened to drive a tool event, so all eight were green;
 * the double was one test away from certifying a blank panel.
 *
 * WHAT THIS FILE ASSERTS, AND WHY EACH PART EARNS ITS PLACE
 * --------------------------------------------------------
 *  1. The real store carries every member the product calls on it. The list is
 *     also checked AGAINST THE PRODUCT SOURCE, so it cannot quietly go stale —
 *     a gate whose expectations are hand-written is the thing being replaced.
 *  2. The real store's behaviour, driven with the WIRE argument shapes the SSE
 *     handler passes (snake_case), which no hand-listed double reproduced.
 *  3. `seedStore` refuses a store with no `reset()` instead of falling back to
 *     a snapshot it invented.
 *
 * WHAT IS NO LONGER HERE (FINISH.md P0-228). Point 4 used to be "nothing mocks
 * `@/stores/toolsStore` any more", enforced by a private tree walk in this file
 * — the second copy of the one in the P0-218 gate, with a third carve-out list
 * and a different idea of what a violation looks like. That rule, and the
 * `@/lib/store-registry` rule that sat beside it, are now rows in
 * `scripts/lib/mock-policy.mjs`. Nothing was relaxed; the unified gate was
 * diffed against both hand-written gates on this tree before either was touched.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from './support/seed-store';

const DESKTOP_ROOT = path.resolve(__dirname, '../../../../..');
const USE_SEND_MESSAGE = path.join(DESKTOP_ROOT, 'apps/desktop/src/hooks/useSendMessage.ts');

/**
 * What `useSendMessage.ts` reaches for on `useToolsStore.getState()`. Every one
 * of these was `undefined` under the double this row replaces, except the two
 * the double happened to name.
 */
const MEMBERS_THE_PRODUCT_CALLS = [
  'addToolCall',
  'completeToolCall',
  'requestApproval',
  'completeAgentic',
  'isAgenticActive',
  'activeToolCalls',
] as const;

describe('P0-225 — a first-party store double may not invent the store', () => {
  beforeEach(() => {
    seedStore(useToolsStore);
  });

  it('carries every member useSendMessage reaches for', () => {
    const state = useToolsStore.getState() as unknown as Record<string, unknown>;
    const missing = MEMBERS_THE_PRODUCT_CALLS.filter((m) => state[m] === undefined);
    expect(
      missing,
      'the product calls these on useToolsStore.getState() and the store does not carry them:\n  ' +
        missing.join('\n  '),
    ).toEqual([]);
  });

  it('checks that list against the product source, so it cannot go stale', () => {
    // Non-vacuous on purpose. A hand-written expectation that nothing verifies
    // is how an exception list becomes a baseline (WAVES.md), and this list is
    // the only thing standing between the case above and a rename.
    const src = readFileSync(USE_SEND_MESSAGE, 'utf8');
    const absent = MEMBERS_THE_PRODUCT_CALLS.filter((m) => !src.includes(m));
    expect(
      absent,
      'these are listed as members useSendMessage.ts calls, and the file does not mention them.\n' +
        'Either the product renamed them — in which case this list is wrong and every store\n' +
        'double standing in for toolsStore is now standing in for something else — or the list\n' +
        'was padded:\n  ' + absent.join('\n  '),
    ).toEqual([]);
  });

  it('executes the real actions with the wire shapes the SSE handler passes', () => {
    // The double could not do this at all: `addToolCall` was undefined on it.
    // The keys are snake_case because that is what arrives on the SSE event and
    // what `onToolEvent` forwards — a camelCase double would have passed while
    // the product mapped nothing.
    const s = () => useToolsStore.getState();

    s().addToolCall({ tool_call_id: 'call-1', tool_name: 'Bash', tool_input: { cmd: 'ls' } });
    expect(s().isAgenticActive).toBe(true);
    expect(s().activeToolCalls).toHaveLength(1);
    expect(s().activeToolCalls[0]).toMatchObject({
      id: 'call-1',
      toolName: 'Bash',
      status: 'running',
    });

    s().completeToolCall({
      tool_call_id: 'call-1',
      output: 'a\nb',
      is_error: false,
      duration_ms: 12,
    });
    expect(s().activeToolCalls[0]).toMatchObject({ status: 'complete', output: 'a\nb' });

    s().requestApproval({
      tool_call_id: 'call-2',
      tool_name: 'Edit',
      tool_input: {},
      runs_code_on_host: true,
      isolation: 'none',
      risk_level: 'high',
      timeout_seconds: 60,
    });
    // P3-165's fields, which the double named none of.
    expect(s().pendingApproval).toMatchObject({
      toolCallId: 'call-2',
      runsCodeOnHost: true,
      isolation: 'none',
      riskLevel: 'high',
      timeoutSeconds: 60,
    });

    s().completeAgentic();
    expect(s().isAgenticActive).toBe(false);
    expect(s().activeToolCalls).toEqual([]);
    expect(s().pendingApproval).toBeNull();
  });

  it('leaves no state behind for the next case', () => {
    // The singleton is the entire reason `...actual` is not enough for a store,
    // so the boundary gets its own assertion rather than being assumed.
    expect(useToolsStore.getState().activeToolCalls).toEqual([]);
    expect(useToolsStore.getState().isAgenticActive).toBe(false);
    expect(useToolsStore.getState().pendingApproval).toBeNull();
  });

  it('refuses a store with no reset() instead of inventing one', () => {
    const noReset = Object.assign(() => undefined, {
      getState: () => ({}),
      setState: () => undefined,
    });
    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      seedStore(noReset as any),
    ).toThrow(/no reset\(\) action/);
  });

  // THE TWO EXACT-SET ASSERTIONS THAT USED TO SIT HERE MOVED — FINISH.md P0-228.
  //
  // They were a second copy of the tree walk in the P0-218 gate, with a third
  // carve-out list and a DIFFERENT matcher — this file decided "hand-listed" by
  // the presence of a `() =>` arrow, where P0-218 decided it by the absence of
  // `...actual`. Two gates that disagree about what a violation looks like is
  // the shape of the eight private `mockZustandStore` copies and the two model
  // catalogues found disagreeing.
  //
  // Both rules are now DATA in scripts/lib/mock-policy.mjs — `@/lib/store-registry`
  // is `must-spread` with the models-tab carve-out and its reason, and
  // `@/stores/toolsStore` is `no-mock`. They are enforced by
  // apps/desktop/src/lib/__tests__/p0-228-mock-policy.test.ts and, with real
  // exit codes, by `node scripts/mock-policy-gate.mjs` inside `npm run check`.
  //
  // Nothing was relaxed. The unified gate was diffed against BOTH hand-written
  // gates on this tree before either was touched, and it reproduces them
  // exactly.
});
