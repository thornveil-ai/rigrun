// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// shareDialogStore — FINISH.md P3-149.
//
// WHY A STORE FOR ONE DIALOG
// --------------------------
// Share had exactly one entry point: right-click a row in the sidebar. The
// chat view has a Share button and a Share menu item, and both were invisible,
// because `ChatLayout` declares `onShareConversation`, threads it to
// `ConversationHeader`, and `ConversationHeader` renders the control only when
// the prop is defined — and no caller has ever passed it. The one caller,
// `src/app/page.tsx`, passes eight props and not that one.
//
// The context menu is also not a keyboard route to it. The ContextMenu key
// opens the menu but focus stays on the row, and Tab walks past without
// entering, so a keyboard-only user could not share at all.
//
// Sharing state lives here rather than in `sidebar.tsx`'s local `useState` so
// that the sidebar row and the chat header open THE SAME dialog instance,
// mounted once. A second mount point would be the P3-121 defect again in
// miniature: one action, two implementations of "is it open".
// ---------------------------------------------------------------------------

interface ShareDialogStore {
  isOpen: boolean;
  conversationId: string | null;
  conversationTitle: string;
  open: (conversationId: string, conversationTitle: string) => void;
  close: () => void;
}

const EMPTY = {
  isOpen: false,
  conversationId: null as string | null,
  conversationTitle: '',
};

export const useShareDialogStore = create<ShareDialogStore>((set) => ({
  ...EMPTY,
  open: (conversationId, conversationTitle) =>
    set({ isOpen: true, conversationId, conversationTitle }),
  close: () => set({ ...EMPTY }),
}));

registerStoreReset('shareDialog', () => useShareDialogStore.setState({ ...EMPTY }));
