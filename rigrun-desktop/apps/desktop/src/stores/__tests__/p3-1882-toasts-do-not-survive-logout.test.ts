// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1882 — the one store in twenty-six that never registered a
 * reset, and it is the one holding server error text.
 *
 * `toastStore` was the only store module with no `registerStoreReset` call and
 * no entry in the `@/stores` barrel. Toasts quote conversation content and
 * server messages, and `duration: 0` makes one persistent — so a toast raised
 * before sign-out outlived `resetAllStores()`, which documents itself as
 * "after this call, no CUI data should remain in memory or on disk".
 *
 * WHY THIS FILE IMPORTS THE BARREL AND NOT THE STORE. Registration happens at
 * module scope, so a test that imports `@/stores/toastStore` directly performs
 * the registration itself and then measures its own import. It would pass with
 * the product line deleted. The app registers stores by importing `@/stores`
 * (the barrel's own header says so), so that is the only path that proves
 * anything, and reaching the store through the barrel is therefore load-bearing
 * rather than stylistic.
 *
 * MUTATION CHECKED: deleting the `registerStoreReset('toast', ...)` line in
 * toastStore.ts fails case 2 and nothing else. Deleting the barrel export fails
 * case 1 and case 2.
 */

import { describe, it, expect, beforeEach } from 'vitest';

import * as barrel from '@/stores';
import { resetAllStores } from '@/stores';

type ToastLike = { id: string; type: string; message: string; duration?: number };
type ToastStoreLike = {
  getState: () => {
    toasts: ToastLike[];
    addToast: (type: string, message: string, duration?: number) => string;
    reset: () => void;
  };
};

describe('P3-1882 a toast does not survive logout', () => {
  beforeEach(() => {
    const store = (barrel as unknown as { useToastStore?: ToastStoreLike }).useToastStore;
    if (store) store.getState().reset();
  });

  it('the toast store is reachable through @/stores, which is how the app registers it', () => {
    expect(
      Object.keys(barrel),
      'useToastStore is not exported from the stores barrel, so nothing in the app imports it for registration',
    ).toContain('useToastStore');
  });

  it('a persistent toast holding server text is gone after resetAllStores()', () => {
    const store = (barrel as unknown as { useToastStore: ToastStoreLike }).useToastStore;
    expect(store, 'no useToastStore on the barrel — case 1 explains why').toBeTruthy();

    // duration 0 is the persistent case: no auto-dismiss timer will ever
    // remove this, so only a registered reset can.
    store.getState().addToast('error', 'backend said: user@example.com not authorised', 0);
    expect(store.getState().toasts).toHaveLength(1);

    resetAllStores();

    expect(
      store.getState().toasts,
      'a toast quoting a server message outlived the wipe that promises no data remains',
    ).toEqual([]);
  });
});
