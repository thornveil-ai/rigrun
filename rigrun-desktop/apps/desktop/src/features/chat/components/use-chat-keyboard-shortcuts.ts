// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef } from 'react';
import { isModalOpen } from '@/hooks/use-modal-layer';

// ---------------------------------------------------------------------------
// useChatKeyboardShortcuts
//
// Registers chat-specific keyboard shortcuts:
//   Ctrl/Cmd+M  - Open the model picker
//   Escape      - Cancel current action
//
// P3-186: Ctrl/Cmd+L (clear conversation) used to be here, gated on an
// `onClear` callback that chat-layout.tsx declared and no caller ever passed.
// The branch could not run, the shortcut was advertised nowhere, and the guard
// on `onClearRef.current` was the only reason it did not also swallow the key.
// A shortcut whose handler is unreachable is worse than an absent one: it reads
// as implemented. Removed together with the prop that fed it.
//
// NOTE: Ctrl/Cmd+K (search) and Ctrl/Cmd+N (new chat) are handled globally
// by use-keyboard-navigation.ts in the sidebar. They are NOT duplicated here
// to avoid double-firing (e.g., creating two conversations on one Ctrl+N).
// ---------------------------------------------------------------------------

interface ChatKeyboardShortcutsOptions {
  /** Triggered by Escape. */
  onCancel?: () => void;
  /** Triggered by Ctrl/Cmd+M — open model picker. */
  onModelPicker?: () => void;
  /** Whether shortcuts are active. */
  enabled?: boolean;
}

export function useChatKeyboardShortcuts({
  onCancel,
  onModelPicker,
  enabled = true,
}: ChatKeyboardShortcutsOptions): void {
  // BUG FIX: Use refs for callbacks to avoid re-registering the keydown
  // listener every time the parent re-renders with new callback references.
  // Previously these callbacks were in the dependency array, which caused the
  // listener to be torn down and re-added on every render if the parent didn't
  // memoize them.
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const onModelPickerRef = useRef(onModelPicker);
  onModelPickerRef.current = onModelPicker;

  useEffect(() => {
    if (!enabled) return;

    function handleKeyDown(e: KeyboardEvent) {
      // P3-148: this handler is on `document`, so it used to run while a modal
      // was open — and its Escape branch called preventDefault() on every
      // Escape, which cancels the browser's own <dialog> close request. The
      // export dialog then could not be closed with Escape at all (measured
      // still open at 2.3s), and the same key silently cancelled the chat
      // stream behind whichever dialog was up.
      //
      // Bail out entirely, and bail out WITHOUT preventDefault: swallowing the
      // key is the bug. While a modal is open the modal owns the keyboard.
      if (isModalOpen()) return;

      const isCmd = e.metaKey || e.ctrlKey;

      // Ctrl/Cmd+M - Open model picker (T13-2)
      if (isCmd && e.key === 'm') {
        e.preventDefault();
        onModelPickerRef.current?.();
        return;
      }

      // Escape - Cancel
      //
      // FINISH.md P3-30 (5). This called preventDefault UNCONDITIONALLY and
      // then `onCancelRef.current?.()`, on a document-level listener with
      // `enabled: true` always. Two separate faults, and the optional-call
      // hid both:
      //
      //   * The handler it reaches is useSendMessage's `cancel`, which is not
      //     inert when nothing is in flight. It drains the queued-message list
      //     into per-conversation drafts and marks a research run 'Cancelled
      //     by user' while that run keeps going server-side. Pressing Escape
      //     to dismiss nothing ran all of that.
      //   * preventDefault ran even when there was nothing to cancel, so the
      //     chat surface ate the key a <dialog>, a menu and a native
      //     autocomplete all close on. That is precisely what P3-148 removed
      //     from the modal branch above; the idle case kept it.
      //
      // The guard is the callback's own presence. A caller that has nothing to
      // cancel passes none (chat-layout passes `onStop` only while streaming),
      // and the key is then not this handler's to claim. `Ctrl+L` directly
      // above was written under this same rule and removed for failing it.
      if (e.key === 'Escape') {
        const onCancel = onCancelRef.current;
        if (!onCancel) return;
        if (
          e.defaultPrevented ||
          document.querySelector(
            '[role="menu"], [aria-haspopup][aria-expanded="true"], [role="combobox"][aria-expanded="true"]',
          )
        ) {
          return;
        }
        e.preventDefault();
        onCancel();
        return;
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [enabled]);
}
