// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// startNewConversation — FINISH.md P3-109, and a recurrence of P3-147.
//
// WHY THIS MODULE EXISTS AT ALL
// -----------------------------
// P3-109 required a THIRD caller of "start a new conversation": the native
// File > New Chat menu item and the tray's New Chat, which send
// `deeplink:navigate { path: '/chat/new' }` and had no renderer listener.
// Writing that third caller as a third copy of the same six lines is the
// duplicate-implementation defect this ledger files more often than any other,
// so the two existing copies were folded into this one instead.
//
// AND THE TWO COPIES HAD ALREADY DRIFTED
// --------------------------------------
// P3-147 is the row that says the sidebar's New Chat button "was the only
// conversation-creation path that honoured the preference" -- the account
// default classification -- and it fixed that button by calling
// `classificationForNewConversation()`. It did not fix Ctrl+N:
// `use-keyboard-navigation.ts` created a conversation with a project id and no
// classification at all, so the same user pressing Ctrl+N instead of clicking
// the button got an UNCLASSIFIED conversation against a CUI default. Measured
// by reading both call sites, not inferred: sidebar-header.tsx spread
// `classificationForNewConversation()` and use-keyboard-navigation.ts did not.
//
// One reader now, for all three entry points.

import { useConversationStore } from '@/stores/conversationStore';
import { useProjectStore } from '@/stores/projectStore';
import { useModelStore, isChosenModelAvailable } from '@/stores/modelStore';
import { classificationForNewConversation } from '@/lib/default-classification';
import type { Conversation } from '@rigrun/chat-engine';

/** Falls back to Auto for new chats when the kept model is gone. Returns the model to use. */
export function reconcilePendingModel(): string {
  const conv = useConversationStore.getState();
  const pending = conv.pendingModel || 'auto';
  if (pending === 'auto' || isChosenModelAvailable(pending)) return pending;
  conv.setPendingModel('auto');
  return 'auto';
}

// Re-check whenever either model list is refreshed.
useModelStore.subscribe((state, prev) => {
  if (state.localModels !== prev.localModels || state.cloudModels !== prev.cloudModels) {
    reconcilePendingModel();
  }
});

/**
 * Create a conversation the way every entry point in the product should.
 *
 * Auto-associates with the active project and applies the account default
 * classification. Rejects nothing: the conversation store records its own
 * error, which is what all three former call sites relied on.
 */
export async function startNewConversation(): Promise<Conversation | null> {
  try {
    const convStore = useConversationStore.getState();
    const projectId = useProjectStore.getState().activeProjectId;
    // BB7: Carry forward a manually chosen model across new chats instead of
    // silently reverting to Auto.
    // A kept model that has since been uninstalled falls back to Auto.
    const model = reconcilePendingModel();
    return await convStore.createConversation({
      title: 'New conversation',
      model,
      ...(projectId ? { project_id: projectId } : {}),
      ...classificationForNewConversation(),
    });
  } catch {
    // Error is captured in the conversation store, which is where every
    // caller of this function reads it from.
    return null;
  }
}
