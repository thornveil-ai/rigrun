// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-227 — the fields a store's `reset()` deliberately does NOT clear.
 *
 * The invariant `seedStore` rests on is "reset() restores every field". Running
 * that as a gate for the first time (2026-09-13) found 21 of 22 stores clean and
 * exactly one carve-out, and it is not a bug — it is a product decision written
 * into `researchStore.ts` two years before this file existed:
 *
 *     reset: () => set((state) => ({
 *       ...freshLiveState(),
 *       // Intentionally preserve snapshots across resets — they're long-lived
 *       // per-conversation history, not live state. Only hard-reset clears them.
 *       snapshots: state.snapshots,
 *     })),
 *
 * WHY THAT IS A LIST AND NOT A `// eslint-disable`. The consequence belongs to
 * `seedStore`, not to `researchStore`: a test that seeds `useResearchStore`
 * carries the previous test's `snapshots` into this one, silently, and the
 * symptom is a flake under load — the residual class `vitest.lanes.ts` already
 * records as the one the lanes cannot reach. So the carve-out has to be legible
 * at the point where the damage happens, which is the seeding call.
 *
 * EVERY ENTRY EXPIRES. `pin` is matched against the named source file by the
 * P0-227 gate, so the day someone makes `reset()` clear the field, this entry
 * goes red as DEAD rather than quietly licensing a leak that no longer exists.
 * That is the P3-361 shape: a compromise gated against the thing it assumes.
 */

import { useResearchStore } from '@/stores/researchStore';

export interface ResetCarveOut {
  /** The export name on the `@/stores` barrel. */
  store: string;
  /**
   * The store itself, so `seedStore` can match on IDENTITY rather than on a
   * name the caller also supplies — a typo must not switch the check off. The
   * P0-227 gate asserts this is the same object the barrel exports under
   * `store`, so the two cannot drift apart.
   */
  storeRef: unknown;
  /** The state field `reset()` leaves alone. */
  field: string;
  /** Why the product does this. Not "because the test failed". */
  why: string;
  /** Path, relative to `apps/desktop/src`, of the source that decides it. */
  source: string;
  /** Matched against that source. When it stops matching, the entry is dead. */
  pin: RegExp;
}

export const RESET_CARVE_OUTS: ResetCarveOut[] = [
  {
    store: 'useResearchStore',
    storeRef: useResearchStore,
    field: 'snapshots',
    why:
      'per-conversation research history is long-lived, not live state: switching ' +
      'conversations must not destroy an in-progress research run, so reset() clears the ' +
      'live fields and keeps the snapshots. Only a hard reset clears them.',
    source: 'stores/researchStore.ts',
    pin: /snapshots:\s*state\.snapshots/,
  },
];

/** The carve-outs that apply to one store, by barrel export name. */
export function carveOutsFor(storeName: string): ResetCarveOut[] {
  return RESET_CARVE_OUTS.filter((c) => c.store === storeName);
}
