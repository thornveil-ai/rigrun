// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect } from 'react';
import { useSidebarStore, type SettingsTab } from '@/stores/sidebarStore';
import { startNewConversation } from '@/lib/new-conversation';

/**
 * MenuNavigation — FINISH.md P3-109.
 *
 * THE DEFECT: NINE TRIGGERS, ZERO LISTENERS.
 * ------------------------------------------
 * `electron/main/menu.ts` and `electron/main/tray.ts` send
 * `deeplink:navigate` for File > New Chat, File > Export Chat, File >
 * Settings, Edit > Find in Chat, Help > About and Tray > New Chat;
 * `deeplink.ts` sends the same channel for every `rigrun://` URL it accepts;
 * `menu.ts` sends `menu:toggleSidebar` for View > Toggle Sidebar. The preload
 * exposes both as `window.rigrun.onDeepLink` and
 * `window.rigrun.menu.onToggleSidebar` -- and NOTHING IN THE RENDERER HAS
 * EVER CALLED EITHER. Every one of those controls sent into the void.
 *
 * WHY IT WAS WORSE THAN A DEAD MENU ITEM
 * --------------------------------------
 * Three of those items carry ACCELERATORS: Ctrl+N, Ctrl+Shift+E, Ctrl+B. An
 * Electron application-menu accelerator is handled in the main process and
 * wins over the renderer's own keydown listeners, so
 * `use-keyboard-navigation.ts:159` (Ctrl+N -> new conversation) and `:175`
 * (Ctrl+B -> toggle sidebar) could never fire in the packaged app. The
 * renderer looked correct and the shortcuts were dead, which is why no
 * renderer test could see it.
 *
 * Edit > Find in Chat is the one item this component does NOT serve, because
 * the product has no find-in-chat feature to route to -- `menu.ts`'s
 * `Ctrl+F` was consuming the key for a destination that does not exist. That
 * item is removed in `menu.ts` rather than wired here; see the note there.
 *
 * WHAT THIS DOES NOT HANDLE, DELIBERATELY
 * ---------------------------------------
 * `/auth/callback` is left unhandled. OAuth is a deliberate zero-caller
 * bridge (P0-206, and `electron/preload/api.ts` carries the full record);
 * `deeplink.ts` still validates the state nonce on that path, which is the
 * half of the flow that is live. Handling it here would make the OAuth
 * surface reachable, which is a product decision this row does not carry.
 *
 * `/` and `/chat` are accepted no-ops: the app is already the chat surface,
 * and the main process has shown and focused the window by the time the
 * event arrives, which is the whole of what those routes mean.
 */

/** Routes that open the settings dialog, and the tab each one opens. */
const SETTINGS_ROUTES: Record<string, SettingsTab | undefined> = {
  '/settings': undefined,
  '/about': 'about',
  '/models': 'models',
  '/profile': 'account',
};

/**
 * Routes that are a valid destination and require nothing of this component.
 * Enumerated rather than defaulted, so a route added to `deeplink.ts`'s
 * ALLOWED_ROUTES without a renderer destination is reported rather than
 * silently swallowed -- which is the defect this whole component is closing.
 */
const NO_OP_ROUTES = new Set(['/', '/chat']);

export function MenuNavigation() {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const bridge = window.rigrun;
    if (!bridge) return;

    const unsubscribers: Array<() => void> = [];

    const offDeepLink = bridge.onDeepLink?.(({ path }) => {
      if (path === '/auth/callback') return;
      if (NO_OP_ROUTES.has(path)) return;

      if (path === '/chat/new') {
        void startNewConversation();
        return;
      }

      if (path === '/chat/export') {
        // The export dialog's open state is local to `chat-layout.tsx`, which
        // is the only component that knows which conversation is on screen.
        // Same mechanism the model picker already uses from that file
        // (`rigrun:open-model-picker`), rather than lifting dialog state into
        // a store for one menu item.
        window.dispatchEvent(new CustomEvent('rigrun:export-conversation'));
        return;
      }

      if (path in SETTINGS_ROUTES) {
        useSidebarStore.getState().openSettings(SETTINGS_ROUTES[path]);
        return;
      }

      // Every route `deeplink.ts` accepts is handled above, and the test
      // beside this file fails if that stops being true. This branch is what
      // makes a future addition visible instead of silently swallowed --
      // which is the whole shape of the defect this component closes.
      console.warn(`[menu-navigation] no destination for deep link ${path}`);
    });
    if (offDeepLink) unsubscribers.push(offDeepLink);

    const offToggle = bridge.menu?.onToggleSidebar?.(() => {
      useSidebarStore.getState().toggleCollapsed();
    });
    if (offToggle) unsubscribers.push(offToggle);

    return () => {
      for (const off of unsubscribers) off();
    };
  }, []);

  return null;
}
