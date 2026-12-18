// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-225 — how a test stands in for a first-party zustand store
 * WITHOUT inventing its shape.
 *
 * THE DEFECT CLASS, STATED ONCE
 * -----------------------------
 * 22 files mock `@/lib/store-registry` and 13 mock `@/stores/conversationStore`
 * by writing out a handful of members:
 *
 *   vi.mock('@/stores/toolsStore', () => ({
 *     useToolsStore: mockZustandStore({ isAgenticActive: false, completeAgentic: vi.fn() }),
 *   }));
 *
 * `useSendMessage.ts` calls `store.addToolCall(...)`, `store.completeToolCall(...)`
 * and `store.requestApproval(...)` on that same object. Under this double all
 * three are `undefined`, and because `onToolEvent` is a fire-and-forget SSE
 * handler the TypeError lands in a promise nobody awaits — which is P0-218
 * exactly, and P3-370 is what it costs when it happens on a live path: a mock
 * invented a wire shape, a test verified the invention, and pressing Approve
 * blanked the panel it exists to display for the whole execution.
 *
 * WHY `importOriginal` + `...actual` IS NOT THE ANSWER HERE
 * ---------------------------------------------------------
 * It is the answer for `@/lib/api` (P0-218): a module of free functions where
 * spreading the real module costs nothing and the two that open a socket get
 * named. A zustand module exports a SINGLETON with state, so `...actual` gives
 * the test the real store and then leaves it holding whatever the previous test
 * left in it. Spreading is not enough; the state needs a boundary.
 *
 * WHAT THIS IS INSTEAD — SEED, DO NOT SUBSTITUTE
 * ----------------------------------------------
 * Delete the mock. Use the real store. Put it back to its shipped initial state
 * between cases with the store's OWN `reset()` action — which every store in
 * this app already registers with `store-registry`, so nothing new is invented
 * here either — and then seed only the fields the case is about.
 *
 * The property that buys: `seed` is `Partial<T>` of the REAL state type, so a
 * field the store does not have is a COMPILE error under `npm run typecheck`,
 * and a field the store gains is present without anyone editing a test. The
 * hand-listed double had neither.
 *
 * MEASURED, so the "persist middleware" objection is not carried forward
 * untested: 4 of this app's 21 stores use `persist` (`connectorsStore`,
 * `feedbackStore`, `memoryProfileStore`, `skillsStore`). NONE of the stores
 * P0-225 names — conversationStore, researchStore, contentPanelStore,
 * codegenStore, toolsStore — uses it. Global registration is two `Map.set`
 * calls at import time and is idempotent. So for the surface in the row, the
 * blocker is the singleton's STATE, which is what this file handles.
 */

import type { StoreApi, UseBoundStore } from 'zustand';

import { RESET_CARVE_OUTS } from './reset-carve-outs';

/** The reset action every store in this app registers with store-registry. */
type Resettable = { reset: () => void };

/**
 * FINISH.md P0-227 — options for a store whose `reset()` deliberately keeps a
 * field, so seeding it does NOT fully isolate the case from the one before.
 */
export interface SeedOptions {
  /**
   * Field names this caller knows `reset()` will not clear, and accepts.
   *
   * There is no way to make the isolation real from here — clearing the field
   * would mean inventing a reset the product does not have, which is the
   * substitution this whole file exists to avoid. What CAN be done is refuse to
   * let it happen silently, because silently is the entire problem: the leak
   * presents as a flake under load rather than as a failure.
   */
  acknowledgeLeaks?: string[];
}

/**
 * Put a real zustand store back to its shipped initial state, then apply `seed`.
 *
 * Call it in `beforeEach`. It REFUSES a store with no `reset()` rather than
 * falling back to a remembered snapshot: a store without one cannot be isolated
 * between tests, and a reset this helper invented would be the substitution the
 * whole file exists to avoid.
 */
export function seedStore<T extends Resettable>(
  store: UseBoundStore<StoreApi<T>>,
  seed?: Partial<T>,
  options?: SeedOptions,
): void {
  // P0-227. A store with a known carve-out is not isolated by reset(), and the
  // caller has to say it knows. Identity, not a name string: the store object is
  // what the caller passed, and matching on a name it also passed would let a
  // typo switch the check off.
  const unacknowledged = RESET_CARVE_OUTS.filter(
    (c) =>
      c.storeRef === (store as unknown) &&
      !(options?.acknowledgeLeaks ?? []).includes(c.field),
  );
  if (unacknowledged.length > 0) {
    throw new Error(
      `P0-227: ${unacknowledged[0].store}.reset() deliberately does NOT clear ` +
        `${unacknowledged.map((c) => c.field).join(', ')}, so seeding it does not isolate this\n` +
        `test from the one before — the value survives, and the symptom is a flake under\n` +
        `load rather than a failure.\n\n` +
        `Why the product does this: ${unacknowledged[0].why}\n\n` +
        `If this test does not care, say so:\n` +
        `  seedStore(store, seed, { acknowledgeLeaks: [${unacknowledged
          .map((c) => `'${c.field}'`)
          .join(', ')}] });\n` +
        `If it does care, set the field explicitly in \`seed\` as well.`,
    );
  }

  const state = store.getState();
  if (typeof state.reset !== 'function') {
    throw new Error(
      'P0-225: this store has no reset() action, so a test cannot isolate it from the one\n' +
        'before. Every store in this app registers one with store-registry (see\n' +
        'registerStoreReset) — add it there rather than snapshotting state here, because a\n' +
        'snapshot taken by a test is one more invented shape.',
    );
  }
  state.reset();
  if (seed) store.setState(seed);
}
