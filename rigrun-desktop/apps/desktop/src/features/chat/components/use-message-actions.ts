// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useRef, useState } from 'react';
import { useConversationStore } from '@/stores/conversationStore';

// ---------------------------------------------------------------------------
// useMessageActions
//
// Encapsulates all message-level actions: copy, edit, regenerate and delete.
// Provides a consistent API for both the MessageActionBar and any other
// consumer that needs to trigger message operations.
//
// Copy uses navigator.clipboard with a brief "copied" state.
// Delete requires confirmation before dispatching to the store.
// ---------------------------------------------------------------------------

interface UseMessageActionsOptions {
  /** The ID of the message these actions operate on. */
  messageId: string;
  /** The text content of the message (used for copy). */
  content: string;
  /** Callback for toast / snackbar notification. */
  onToast?: (message: string) => void;
  /** Callback invoked after successful deletion. */
  onDeleteComplete?: () => void;
}

interface UseMessageActionsReturn {
  /** Copy the message text to the clipboard. */
  copy: () => Promise<void>;
  /** Put the message into edit mode. */
  edit: () => void;
  /** Regenerate the assistant response at this point. */
  regenerate: () => void;
  // FINISH.md P3-28: `branch: () => void` was removed. Its only consumer,
  // MessageActionBar, destructures `copy`, `regenerate` and `isCopied` and has
  // never taken it -- and its body called `branchStore.createBranch`, which
  // POSTed to `/messages/:id/branch`, a route go-server does not register,
  // inside a bare `catch {}` labelled "non-critical". Every layer was
  // unreachable, and the bottom layer would have 404ed in silence. Branching is
  // real and it happens on the EDIT path (P3-58): the edit posts a sibling
  // carrying the original's parent_id, and go-server's AddMessage repoints the
  // parent's active child at it.
  /** Delete the message (triggers confirmation). */
  remove: () => void;
  /** Confirm the pending deletion. */
  confirmDelete: () => void;
  /** Cancel the pending deletion. */
  cancelDelete: () => void;
  /** Whether a delete confirmation is pending. */
  isDeleting: boolean;
  /** Whether text was recently copied (resets after 2s). */
  isCopied: boolean;
  // FINISH.md P3-32. The catch below called `onToast?.('Failed to copy')` and
  // stopped there. MessageBubble -- the only thing that renders
  // MessageActionBar -- does not pass onToast, so the optional call was a
  // no-op, `isCopied` stayed false, and the button went on reading "Copy".
  // Clipboard writes DO fail in the shipping product: a denied permission, a
  // non-secure origin, and any window that is not focused all reject. The user
  // clicked Copy, saw the same button they started with, and pasted whatever
  // was on the clipboard before -- believing it was this message.
  //
  // State the button already reads is the fix; a toast callback nothing
  // supplies is not.
  /** Whether the last copy attempt FAILED (resets after 2s). */
  copyFailed: boolean;
}

export function useMessageActions({
  messageId,
  content,
  onToast,
  onDeleteComplete,
}: UseMessageActionsOptions): UseMessageActionsReturn {
  const [isDeleting, setIsDeleting] = useState(false);
  const [isCopied, setIsCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  // BUG FIX: Track the copy timeout so it can be cleared on unmount to prevent
  // setState on an unmounted component (memory leak / React warning).
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const updateMessageContent = useConversationStore((s) => s.updateMessageContent);
  const regenerateMessage = useConversationStore((s) => s.regenerateMessage);
  const deleteMessage = useConversationStore((s) => s.deleteMessage);

  // -- Copy ---------------------------------------------------------------

  const copy = useCallback(async () => {
    // One timer serves both outcomes, so a failure cannot be left on screen by
    // a success that scheduled its own reset first.
    const resetAfter2s = () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setIsCopied(false);
        setCopyFailed(false);
        copyTimerRef.current = null;
      }, 2000);
    };
    try {
      // `navigator.clipboard` is undefined outside a secure context, which
      // throws a TypeError rather than rejecting -- so the read is inside the
      // try, not before it.
      await navigator.clipboard.writeText(content);
      setCopyFailed(false);
      setIsCopied(true);
      onToast?.('Copied to clipboard');
      resetAfter2s();
    } catch {
      setIsCopied(false);
      setCopyFailed(true);
      onToast?.('Failed to copy');
      resetAfter2s();
    }
  }, [content, onToast]);

  // -- Edit ---------------------------------------------------------------
  // Passes current content back to updateMessageContent for re-submission.
  // The UI layer can intercept and show an edit form before confirming.

  const edit = useCallback(() => {
    updateMessageContent(messageId, { type: 'text', text: content });
  }, [updateMessageContent, messageId, content]);

  // -- Regenerate ---------------------------------------------------------

  const regenerate = useCallback(() => {
    regenerateMessage(messageId);
  }, [regenerateMessage, messageId]);

  // -- Delete (two-step confirmation) -------------------------------------

  const remove = useCallback(() => {
    setIsDeleting(true);
  }, []);

  const confirmDelete = useCallback(() => {
    deleteMessage(messageId);
    setIsDeleting(false);
    onDeleteComplete?.();
  }, [deleteMessage, messageId, onDeleteComplete]);

  const cancelDelete = useCallback(() => {
    setIsDeleting(false);
  }, []);

  return {
    copy,
    edit,
    regenerate,
    remove,
    confirmDelete,
    cancelDelete,
    isDeleting,
    isCopied,
    copyFailed,
  };
}
