// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useRef, useState } from 'react';
import { isModalOpen } from '@/hooks/use-modal-layer';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useConversationStore } from '@/stores/conversationStore';
import { startNewConversation } from '@/lib/new-conversation';

// ---------------------------------------------------------------------------
// useKeyboardNavigation
//
// Global keyboard shortcuts for the sidebar:
//   - Up/Down arrows: move focus in conversation list
//   - Enter: open the focused conversation
//   - Delete/Backspace: trigger delete on focused conversation
//   - Cmd+K: open command palette
//   - Cmd+B: toggle sidebar collapsed/expanded
//   - Cmd+N: create a new conversation
//   - S: toggle starred/pinned status of focused conversation
// ---------------------------------------------------------------------------

interface UseKeyboardNavigationOptions {
  /** Total number of items (pinned + unpinned) */
  totalItems: number;
  /** Sorted list of conversation IDs matching current order */
  conversationIds: string[];
  /** Called when user wants to open the command palette */
  onOpenCommandPalette: () => void;
  /** Called when user wants to delete a conversation */
  onDelete: (conversationId: string) => void;
  /** Called when user wants to toggle pin/star status */
  onTogglePin: (conversationId: string) => void;
}

/**
 * Does the sidebar own a list-navigation key press, or does something else?
 *
 * The same rule the Enter branch below uses, and for the same reason: a
 * window-level listener sees every key in the application, so it may only
 * cancel one it is actually going to act on. `<body>` (or the documentElement)
 * means nothing else has taken focus — the fresh-window and click-in-empty-
 * space case, and the one that has to keep working at `focusedIndex === -1`.
 * A conversation row means the sidebar itself has focus. Anything else — a
 * native <select>, a listbox with its own key handling, a button in a menu —
 * owns its own arrows and must see them uncancelled.
 */
/**
 * A conversation ROW, not merely anything carrying a conversation id.
 *
 * `[data-conversation-id]` alone is WRONG and was measured to be: the
 * conversation context menu (`conversation-context-menu.tsx:459`) is a
 * `role="menu"` div that also sets `data-conversation-id`, so an attribute-only
 * check hands this window handler every key pressed on an open context menu —
 * its ArrowDown would move the list behind the menu, and its Enter would be
 * cancelled before the `role="menuitem"` button underneath could be activated.
 * That second half is a live defect in P3-399's Enter fix, which used the bare
 * attribute; both branches now share this selector.
 *
 * P0-270 NOTE — THIS SELECTOR IS NOT, ON ITS OWN, ENOUGH, and it was believed
 * to be. The menu opens from a button INSIDE a row, so with the menu open
 * `closest()` still finds the row and this predicate still returns true.
 * Measured; see `p0-270-window-keys-have-an-owner.test.tsx`. The other half of
 * the fix lives in the menu, which now takes real focus and registers a modal
 * layer. Nothing here can detect an overlay that leaves focus where it was.
 *
 * `conversation-item.tsx` sets `role="option"` and `data-conversation-id` on
 * the SAME element, so this is exact rather than heuristic.
 */
const CONVERSATION_ROW_SELECTOR = '[role="option"][data-conversation-id]';

function isInsideConversationRow(target: HTMLElement | null): boolean {
  return (
    !!target &&
    typeof target.closest === 'function' &&
    target.closest(CONVERSATION_ROW_SELECTOR) !== null
  );
}

function sidebarOwnsListKey(target: HTMLElement | null): boolean {
  if (!target) return false;
  if (target === document.body || target === document.documentElement) return true;
  return isInsideConversationRow(target);
}

/**
 * Give the newly selected conversation row real DOM focus.
 *
 * Matched by attribute value rather than by a `[data-conversation-id="..."]`
 * selector on purpose: a conversation id is server-supplied and a selector
 * would have to be escaped correctly for every id that is not a bare
 * identifier. A no-op when the row is not rendered (collapsed sidebar,
 * virtualised list), which is the correct behaviour — the store index has
 * still moved.
 *
 * `.focus()` works on an element with `tabIndex={-1}`, so this does not have
 * to wait for React to re-render the new `tabIndex` first.
 */
function focusConversationRow(id: string | undefined): void {
  if (!id || typeof document === 'undefined') return;
  const rows = document.querySelectorAll<HTMLElement>(CONVERSATION_ROW_SELECTOR);
  for (const row of Array.from(rows)) {
    if (row.getAttribute('data-conversation-id') === id) {
      row.focus();
      return;
    }
  }
}
export function useKeyboardNavigation({
  totalItems,
  conversationIds,
  onOpenCommandPalette,
  onDelete,
  onTogglePin,
}: UseKeyboardNavigationOptions) {
  const focusedIndex = useSidebarStore((s) => s.focusedIndex);
  const setFocusedIndex = useSidebarStore((s) => s.setFocusedIndex);
  const toggleCollapsed = useSidebarStore((s) => s.toggleCollapsed);

  const setActiveConversation = useConversationStore((s) => s.setActiveConversation);

  // F-65: Delete confirmation state -- requires a second Delete press within
  // 2 seconds to actually delete a conversation.
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const pendingDeleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // P3-49: these are window-level bindings with no modal awareness, so
      // Ctrl+K pressed while the command palette was already open re-ran
      // `onOpenCommandPalette` on an open palette (whose focus effect no longer
      // fires) at the same time as the sidebar search grabbed focus — leaving
      // the caret in a field underneath the backdrop, invisible.
      //
      // The same gap made bare Enter and Delete live while a modal was up: with
      // a tool-approval dialog on screen, Enter would open a conversation
      // behind it. While a modal is open the modal owns the keyboard; the key
      // is left un-prevented so the modal can act on it.
      if (isModalOpen()) return;

      const isCtrlOrMeta = e.ctrlKey || e.metaKey;
      const target = e.target as HTMLElement;

      // Ignore if user is typing in an input (except our own search)
      const isInput =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable;

      // Cmd+K: command palette (always active)
      if (isCtrlOrMeta && e.key === 'k') {
        e.preventDefault();
        onOpenCommandPalette();
        return;
      }

      // Cmd+N: new conversation.
      //
      // FINISH.md P3-109. This branch open-coded the create call and did
      // NOT apply the account default classification, while the sidebar's
      // New Chat button did -- the exact drift P3-147 fixed in one place
      // and not the other, so the same user got a different conversation
      // depending on whether they clicked or pressed the key. All entry
      // points share `startNewConversation` now.
      //
      // NOTE: in the PACKAGED app this listener never sees Ctrl+N at all.
      // `electron/main/menu.ts` binds Ctrl+N as an application accelerator,
      // which the main process handles before the renderer, so File > New
      // Chat is what actually fires -- and that item was sending into a
      // channel with no listener. The renderer path below is what a browser
      // build and the tests exercise; `components/menu-navigation.tsx` is
      // what the packaged app exercises. Both reach the same function.
      if (isCtrlOrMeta && e.key === 'n') {
        e.preventDefault();
        void startNewConversation();
        return;
      }

      // Cmd+B: toggle sidebar — skip only for contentEditable (TipTap bold)
      if (isCtrlOrMeta && e.key === 'b') {
        if (target.isContentEditable) return; // Let TipTap handle bold
        e.preventDefault();
        toggleCollapsed();
        return;
      }

      // The rest only apply when not in an input.
      if (isInput) return;

      // Arrow Up / Arrow Down: move focus in the conversation list.
      //
      // FINISH.md P0-246 — the Enter bug's twin. These two branches called
      // `e.preventDefault()` unconditionally, from a WINDOW listener, so they
      // cancelled every arrow key in the application. Measured in real
      // Chromium rather than argued: a focused native <select> moves from
      // option 'a' to 'b' on ArrowDown, and stays on 'a' when a window
      // listener cancels the key. There are eleven <select> elements in this
      // renderer, and conversation-header, build-plan-review and
      // imagegen-prompt-panel are not inside a modal, so `isModalOpen()`
      // above never covered them.
      //
      // WHY THE ENTER FIX'S SHAPE DOES WORK HERE, contrary to the row.
      // The row says the focus-owner rule cannot be reused because arrows
      // must work at `focusedIndex === -1`. That is true and it is not an
      // obstacle: the Enter fix keys off the FOCUS OWNER, not off
      // `focusedIndex`, and at -1 nothing in the sidebar holds focus, so the
      // keydown target is <body> — which is precisely the case the rule
      // admits. The entry key is owned; a key pressed inside a <select> or
      // another widget is not.
      //
      // WHAT IS NEW, and why the row was right that it needs its own shape:
      // the rows are `role="option"` divs that NOTHING ever focuses
      // (conversation-item.tsx set `tabIndex={isFocused ? 0 : -1}` and
      // stopped there), so "the sidebar has focus" was not a state the DOM
      // could be in. Arrow navigation now moves REAL DOM focus onto the row
      // it selects. That is what gives this check something true to test on
      // the second and subsequent presses, and it is also the a11y fix: an
      // option in a listbox that never receives focus and has no
      // `aria-activedescendant` pointing at it is not announced at all.
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!sidebarOwnsListKey(target)) return;

        const next =
          e.key === 'ArrowDown'
            ? focusedIndex < totalItems - 1
              ? focusedIndex + 1
              : focusedIndex
            : focusedIndex > 0
              ? focusedIndex - 1
              : 0;

        e.preventDefault();
        setFocusedIndex(next);
        focusConversationRow(conversationIds[next]);
        return;
      }

      // Enter: open focused conversation
      //
      // FINISH.md P3-97, P3-137, P3-143 and P3-86(2) — four rows, one line.
      // This branch used to call `e.preventDefault()` BEFORE deciding whether
      // the sidebar wanted the key. It is a window-level listener, so that
      // cancelled every Enter in the application; and `focusedIndex` starts at
      // -1, so on a fresh window it cancelled the key and then did nothing.
      //
      // A native <button> is activated by the browser from the keydown default
      // action for Enter and the keyUP default action for Space, which is why
      // all four rows measured the same signature — *Space works, Enter does
      // nothing* — in four unrelated components: the composer's ＋ menu, its
      // menu items, the model picker trigger and the sidebar nav.
      //
      // Scoped by the FOCUS OWNER rather than by a list of element types.
      // Nothing in the sidebar calls `.focus()` on a row (conversation-item.tsx
      // sets `tabIndex={isFocused ? 0 : -1}` and stops there), so on the real
      // arrow-key path the keydown target is still <body> — that is the case
      // this handler was written for and the only one it now claims. A row is
      // accepted too, in case it ever does take DOM focus. Anything else that
      // holds focus owns its own Enter: a button has the browser's activation,
      // and a widget like model-selector's `role="option"` has its own React
      // onKeyDown, which runs first and would otherwise be doubled by this one.
      // P0-246 NOTE — the `document.body` case is KEPT, deliberately.
      // The brief for that row proposed dropping it once arrow navigation
      // gives rows real DOM focus. It cannot be dropped: `focusedIndex` is
      // also set programmatically (restore, search, click), and in those
      // states no row has DOM focus, so body IS the owner. The existing
      // regression guard 'Enter still opens the focused conversation when
      // nothing else holds focus' sets the index through the store and
      // asserts exactly that, and it fails if this case is removed.
      if (e.key === 'Enter') {
        // Same predicate as the arrows. It used to be the bare
        // `[data-conversation-id]` attribute, which the conversation CONTEXT
        // MENU also carries — see CONVERSATION_ROW_SELECTOR above.
        const ownsEnter = sidebarOwnsListKey(target);
        if (!ownsEnter) return;

        if (focusedIndex >= 0 && focusedIndex < conversationIds.length) {
          const id = conversationIds[focusedIndex];
          if (id) {
            // Cancelled only once this handler is actually acting on the key,
            // so one Enter cannot both open a conversation and do something
            // else. With no conversation focused there is nothing to open and
            // therefore nothing to justify consuming the key.
            e.preventDefault();
            setActiveConversation(id).catch(() => {
              // Error captured in store
            });
          }
        }
        return;
      }

      // S: toggle pin status
      //
      // FINISH.md P0-270 — the third instance of the class, and it was gated
      // ONLY on `focusedIndex >= 0`. `focusedIndex` says which row the sidebar
      // has selected; it says nothing about who is holding the keyboard. So
      // with a conversation selected, `s` typed anywhere that is not an
      // <input>/<textarea>/contentEditable toggled a pin — including into a
      // native <select>, where `s` is the type-ahead that jumps to the first
      // option beginning with s, a default action `preventDefault` removes.
      // Same predicate as the arrows and Enter above.
      if (e.key === 's' || e.key === 'S') {
        if (!sidebarOwnsListKey(target)) return;
        if (focusedIndex >= 0 && focusedIndex < conversationIds.length) {
          const id = conversationIds[focusedIndex];
          if (id) {
            e.preventDefault();
            onTogglePin(id);
          }
        }
        return;
      }

      // F-65: Delete/Backspace requires two presses within 2 seconds.
      // First press sets pendingDeleteId, second press within 2s confirms.
      //
      // FINISH.md P0-270, and this is the destructive one, so the reasoning is
      // recorded rather than assumed. The row asked whether the fix should be
      // "require the owner AND confirm" rather than just "require the owner".
      // MEASURED FIRST: a confirmation already exists twice over — the two-
      // press window below, and `sidebar.tsx:428` routing `onDelete` into
      // `useUndoDelete`'s soft delete, which shows an undo toast. So the
      // missing half really is only ownership, and adding a third confirmation
      // would be guarding a key this handler should never have seen.
      //
      // THE INVISIBLE WINDOW IS FIXED NOW (P0-283, the adjacent item). The
      // note that used to sit here read: "the two-press window is INVISIBLE.
      // `pendingDeleteId` is local state that this hook never returns, so the
      // first press produces no feedback at all." It is returned below, and
      // `sidebar.tsx` renders it into an `aria-live` region naming the
      // conversation — so the first press now says what the second one will
      // do, which is the entire point of a confirmation.
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (!sidebarOwnsListKey(target)) return;
        if (focusedIndex >= 0 && focusedIndex < conversationIds.length) {
          const id = conversationIds[focusedIndex];
          if (id) {
            e.preventDefault();

            if (pendingDeleteId === id) {
              // Second press on same item -- confirm delete
              if (pendingDeleteTimerRef.current) {
                clearTimeout(pendingDeleteTimerRef.current);
                pendingDeleteTimerRef.current = null;
              }
              setPendingDeleteId(null);
              onDelete(id);
            } else {
              // First press -- set pending and start 2-second timer
              if (pendingDeleteTimerRef.current) {
                clearTimeout(pendingDeleteTimerRef.current);
              }
              setPendingDeleteId(id);
              pendingDeleteTimerRef.current = setTimeout(() => {
                setPendingDeleteId(null);
                pendingDeleteTimerRef.current = null;
              }, 2000);
            }
          }
        }
      }
    },
    [
      focusedIndex,
      totalItems,
      conversationIds,
      onOpenCommandPalette,
      onDelete,
      onTogglePin,
      toggleCollapsed,
      setFocusedIndex,
      setActiveConversation,
      pendingDeleteId,
    ],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  // Clean up pending delete timer on unmount
  useEffect(() => {
    return () => {
      if (pendingDeleteTimerRef.current) {
        clearTimeout(pendingDeleteTimerRef.current);
      }
    };
  }, []);

  // F-65 / FINISH.md P0-283. The hook returned NOTHING, so the two-press
  // delete window existed entirely inside this closure: the first Delete press
  // armed a 2-second timer and produced no thumbnail of feedback anywhere, and
  // the user's only signal that something had happened was the undo toast
  // AFTER the second press. A confirmation nobody can see is not a
  // confirmation; it is a key that works differently on alternate presses.
  //
  // This is the same shape as [[P0-286]] in the composer and [[P3-32]] in the
  // + menu: state that is written, correct, and has no reader.
  return { pendingDeleteId };
}