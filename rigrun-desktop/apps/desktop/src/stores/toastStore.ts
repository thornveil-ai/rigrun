// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';

import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// toastStore
//
// Lightweight toast notification system. API errors, user-facing warnings,
// and success messages are displayed as ephemeral toasts that auto-dismiss.
// ---------------------------------------------------------------------------

export type ToastType = 'error' | 'warning' | 'success' | 'info';

export interface Toast {
  id: string;
  type: ToastType;
  message: string;
  /** Auto-dismiss delay in ms (default: 5000). Set 0 for persistent. */
  duration?: number;
}

interface ToastStore {
  toasts: Toast[];
  addToast: (type: ToastType, message: string, duration?: number) => string;
  removeToast: (id: string) => void;
  clearAll: () => void;
  /**
   * FINISH.md P3-1882. The name the reset registry and the P0-227
   * barrel gate both look for. `clearAll` stays as the caller-facing
   * name and delegates, so the UI and the registry do not each have
   * their own spelling of one operation.
   */
  reset: () => void;
}

let nextId = 0;

export const useToastStore = create<ToastStore>((set, get) => ({
  toasts: [],

  addToast: (type, message, duration = 5000) => {
    const id = `toast-${++nextId}`;
    const toast: Toast = { id, type, message, duration };
    set((s) => ({ toasts: [...s.toasts, toast] }));

    // Auto-dismiss
    if (duration > 0) {
      setTimeout(() => {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      }, duration);
    }

    return id;
  },

  removeToast: (id) => {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  reset: () => {
    set({ toasts: [] });
  },

  clearAll: () => {
    get().reset();
  },
}));

// FINISH.md P3-1882. Toasts quote conversation content and server
// error text, and `duration: 0` makes one persistent -- so without
// this line a toast raised before sign-out outlived
// `resetAllStores()`, whose own contract reads "after this call, no
// CUI data should remain in memory or on disk". This was the only
// store module in the tree with no registration, and it was also
// absent from the `@/stores` barrel, so nothing imported it on the
// path the app uses to register stores.
registerStoreReset('toast', () => useToastStore.getState().reset());
