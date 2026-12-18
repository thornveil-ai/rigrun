// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-227 — the invariant 21 converted test files depend on.
 *
 * `seedStore` (P0-225, "seed, don't substitute") deletes hand-written zustand
 * doubles and uses the REAL store, putting it back between cases with the
 * store's own `reset()`. Everything that decision buys — a `Partial<T>` seed
 * that typechecks, a field the store gains appearing without anyone editing a
 * test — rests on one property:
 *
 *   **reset() restores every field.**
 *
 * And `reset()` is PRODUCT CODE a store author can get wrong. A store whose
 * reset forgets one field leaks it from one test to the next SILENTLY. It does
 * not fail; it presents as a flake under load, which `vitest.lanes.ts` already
 * records as the residual class the lanes cannot reach. So the safety of every
 * converted file, and every future conversion, depended on an invariant nothing
 * asserted.
 *
 * WHAT THIS DOES. For every store the app's own barrel exports: snapshot the
 * state at construction, set every non-action field to a value that cannot equal
 * what was there, call `reset()`, and require the snapshot back — key set
 * compared exactly. A store that GAINS a field without adding it to `reset()`
 * goes red the day it is added, which is the direction that matters: nobody will
 * remember this file when adding a field.
 *
 * WHY THE SENTINELS ARE TYPE-PRESERVING. The first design set every field to one
 * marker object, which is simpler and strictly stronger at detecting a forgotten
 * key. It is also wrong here: several `reset()` implementations READ current
 * state on the way out (revoking blob URLs, iterating a `Map`), so handing them
 * a marker where a `Map` was would make them throw, and a gate that crashes the
 * subject is not measuring it. Each sentinel therefore keeps its value's shape
 * and changes only its content.
 *
 * WHY IT WALKS THE BARREL RATHER THAN A LIST. A list is a second place to
 * forget. `@/stores` is what the app itself imports to trigger registration, so
 * a store that is in the app is in this gate.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { StoreApi } from 'zustand';

import * as barrel from '@/stores';
import { RESET_CARVE_OUTS, carveOutsFor } from './support/reset-carve-outs';
import { seedStore } from './support/seed-store';

const SRC = path.resolve(__dirname, '..', '..');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyState = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyStore = StoreApi<AnyState> & ((...args: any[]) => unknown);

function isZustandStore(v: unknown): v is AnyStore {
  return (
    typeof v === 'function' &&
    typeof (v as AnyStore).getState === 'function' &&
    typeof (v as AnyStore).setState === 'function' &&
    typeof (v as AnyStore).subscribe === 'function'
  );
}

/**
 * THE SNAPSHOT IS TAKEN AT MODULE SCOPE, ON PURPOSE.
 *
 * "Initial state at construction" has to mean before anything in this file
 * touches a store. Taken inside `beforeEach` it would be a snapshot of whatever
 * the previous case left behind — which is the exact bug this gate exists to
 * find, reproduced inside the gate.
 */
const stores: { name: string; store: AnyStore; initial: AnyState }[] = [];
for (const [name, value] of Object.entries(barrel)) {
  if (!isZustandStore(value)) continue;
  stores.push({ name, store: value, initial: { ...value.getState() } });
}

/** A value of the same shape that cannot deep-equal `v`. */
function dirty(v: unknown, key: string): unknown {
  const tag = `__p0227_${key}`;
  if (typeof v === 'string') return `${v}${tag}`;
  if (typeof v === 'number') return v + 997;
  if (typeof v === 'boolean') return !v;
  if (typeof v === 'bigint') return v + 997n;
  if (v instanceof Map) return new Map([...v, [tag, tag] as [unknown, unknown]]);
  if (v instanceof Set) return new Set([...v, tag]);
  if (v instanceof Date) return new Date(v.getTime() + 997_000);
  if (Array.isArray(v)) return [...v, tag];
  if (v === null || v === undefined) return tag;
  if (typeof v === 'object') return { ...(v as object), [tag]: tag };
  return tag;
}

/**
 * A deep-equality read that survives Map/Set/Date, which `JSON.stringify` does
 * not — `artifactStore.artifacts` is a `Map` and would stringify to `{}`,
 * making every mutation invisible.
 */
function fingerprint(v: unknown, depth = 0): string {
  if (depth > 8) return '<deep>';
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'function') return `fn:${(v as () => void).name || 'anonymous'}`;
  if (v instanceof Map)
    return `Map{${[...v.entries()]
      .map(([k, val]) => `${String(k)}=${fingerprint(val, depth + 1)}`)
      .sort()
      .join(',')}}`;
  if (v instanceof Set)
    return `Set{${[...v]
      .map((val) => fingerprint(val, depth + 1))
      .sort()
      .join(',')}}`;
  if (v instanceof Date) return `Date:${v.getTime()}`;
  if (Array.isArray(v)) return `[${v.map((val) => fingerprint(val, depth + 1)).join(',')}]`;
  if (typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${k}=${fingerprint((v as AnyState)[k], depth + 1)}`)
      .join(',')}}`;
  return `${typeof v}:${String(v)}`;
}

describe('P0-227 every registered store restores every field on reset()', () => {
  it('found the stores to check — a gate over an empty list is the vacuous class', () => {
    // The number is not pinned, because pinning it makes ADDING a store a test
    // failure and nobody thanks a gate for that. A floor is what is being
    // asserted: if the barrel ever stops exporting stores, or the detector
    // stops recognising them, this file would otherwise pass having checked
    // nothing at all.
    expect(
      stores.length,
      'no zustand stores were found through @/stores — this gate has checked nothing',
    ).toBeGreaterThanOrEqual(15);
  });

  it('every store the barrel exports HAS a reset() — seedStore requires it', () => {
    const without = stores.filter(({ initial }) => typeof initial.reset !== 'function');
    expect(
      without.map((s) => s.name),
      'seedStore throws on a store with no reset(), so a store without one cannot be ' +
        'isolated between tests and the 21 converted files cannot use it',
    ).toEqual([]);
  });

  for (const { name, store, initial } of stores) {
    it(`${name}: reset() puts back every field it started with`, () => {
      const fields = Object.keys(initial).filter((k) => typeof initial[k] !== 'function');

      // Not an assumption worth skipping: a store of pure actions has nothing to
      // leak, but a store whose STATE went missing would silently pass here.
      expect(fields.length, `${name} exposes no non-action state at all — is that right?`).toBeGreaterThan(
        0,
      );

      const mutated: AnyState = {};
      for (const k of fields) mutated[k] = dirty(initial[k], k);
      store.setState(mutated);

      // Prove the mutation applied before proving reset undid it. A sentinel
      // that silently failed to land would make this gate pass over a store it
      // never dirtied — the same shape as last wave's Remove-AuthenticodeSignature
      // mutation that was never applied.
      const afterMutation = store.getState();
      const unchanged = fields.filter(
        (k) => fingerprint(afterMutation[k]) === fingerprint(initial[k]),
      );
      expect(
        unchanged,
        `${name}: these fields did not change when this gate tried to dirty them, so ` +
          'nothing about their reset() has been tested',
      ).toEqual([]);

      store.getState().reset();

      const after = store.getState();
      expect(
        Object.keys(after).sort(),
        `${name}: reset() changed the SET of keys on the store`,
      ).toEqual(Object.keys(initial).sort());

      const declared = carveOutsFor(name).map((c) => c.field);
      const leaked = fields
        .filter((k) => fingerprint(after[k]) !== fingerprint(initial[k]))
        .filter((k) => !declared.includes(k));
      expect(
        leaked,
        `${name}: reset() did not restore ${leaked.join(', ')}. ` +
          'Under seedStore (P0-225) that value leaks from one test into the next, silently, ' +
          'and presents as a flake under load. Add the field to reset() — or, if the product ' +
          'means it, add an entry to support/reset-carve-outs.ts saying why.',
      ).toEqual([]);
    });
  }
});

/**
 * THE CARVE-OUTS ARE GATED AGAINST THE THING THEY ASSUME.
 *
 * An allowlist that only ever grows is the failure mode P0-235 is about. These
 * three tests make each entry expire on its own: it must name a real store, it
 * must still be true of the product source, and it must still be a leak. Any of
 * the three going stale turns the entry red as DEAD rather than letting it keep
 * licensing something that no longer happens.
 */
describe('P0-227 each deliberate carve-out still describes the product', () => {
  it('names a store the barrel actually exports, and the SAME object', () => {
    for (const c of RESET_CARVE_OUTS) {
      const fromBarrel = (barrel as Record<string, unknown>)[c.store];
      expect(fromBarrel, `carve-out names ${c.store}, which @/stores does not export`).toBeDefined();
      expect(
        c.storeRef,
        `${c.store}'s storeRef is not the object the barrel exports — seedStore matches on ` +
          'identity, so these drifting apart switches the check off silently',
      ).toBe(fromBarrel);
    }
  });

  it('is still what the product source says — otherwise the entry is dead', () => {
    for (const c of RESET_CARVE_OUTS) {
      const src = readFileSync(path.join(SRC, c.source), 'utf8');
      expect(
        c.pin.test(src),
        `${c.store}.${c.field}: ${c.source} no longer matches ${c.pin}. If reset() now clears ` +
          'the field, DELETE this carve-out — leaving it licenses a leak that is not happening.',
      ).toBe(true);
    }
  });

  it('makes seedStore REFUSE the store rather than isolate it badly', () => {
    // The gate alone would be a report. This is where the damage happens: a
    // future conversion seeds useResearchStore, inherits the previous case's
    // snapshots, and the symptom is a flake rather than a failure. seedStore
    // cannot fix it — clearing the field would be inventing a reset the product
    // does not have — so it refuses and says what to do.
    const store = (barrel as Record<string, unknown>).useResearchStore as AnyStore;
    expect(() => seedStore(store as never)).toThrow(/deliberately does NOT clear/);
    expect(() => seedStore(store as never)).toThrow(/snapshots/);
  });

  it('and lets a caller that has read the reason proceed', () => {
    const store = (barrel as Record<string, unknown>).useResearchStore as AnyStore;
    expect(() =>
      seedStore(store as never, undefined, { acknowledgeLeaks: ['snapshots'] }),
    ).not.toThrow();
  });

  it('leaves every store with no carve-out untouched — the 10 live seedStore calls', () => {
    const store = (barrel as Record<string, unknown>).useToolsStore as AnyStore;
    expect(() => seedStore(store as never)).not.toThrow();
  });

  it('is still an actual leak — a carve-out over a field that resets is dead weight', () => {
    for (const c of RESET_CARVE_OUTS) {
      const entry = stores.find((s) => s.name === c.store);
      expect(entry, `${c.store} is not in the checked set`).toBeDefined();
      const store = entry!.store;
      const before = fingerprint(entry!.initial[c.field]);
      store.setState({ [c.field]: dirty(entry!.initial[c.field], c.field) });
      store.getState().reset();
      expect(
        fingerprint(store.getState()[c.field]),
        `${c.store}.${c.field} IS restored by reset() now. Delete the carve-out.`,
      ).not.toBe(before);
      // Leave the store as the rest of the suite expects to find it.
      store.setState({ [c.field]: entry!.initial[c.field] });
    }
  });
});
