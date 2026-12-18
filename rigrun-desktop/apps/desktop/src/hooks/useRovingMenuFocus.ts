// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// useRovingMenuFocus -- FINISH.md P0-291.
//
// WHY THIS EXISTS, AND WHY IT IS NOT TIDYING
// ------------------------------------------
// `toggle-menu.tsx` and `conversation-context-menu.tsx` each carried their own
// copy of the same three mechanisms: a roving tabindex, focus restored to the
// invoker on close, and a rescue that pulls focus back into the menu when a
// re-render drops the focused node. The row's point was never the duplication
// itself -- it is that a fix applied to ONE copy and believed of BOTH is
// exactly how [[P3-435]] happened.
//
// THE PREDICTION ARRIVED. By the time this was extracted the two had already
// diverged in a way nothing in the tree could notice: `toggle-menu` selected
// its rows with `[data-menu-item="<scope>"]` and filtered out disabled ones,
// while `conversation-context-menu` selected `[role="menuitem"]` and filtered
// nothing. Two contracts, one behaviour, and the next change to either would
// have been made in one file.
//
// WHAT IS SHARED AND WHAT IS NOT, deliberately
// --------------------------------------------
// The MECHANISM is shared. The SELECTOR is not: it stays with the component,
// because which elements are rows is a fact about that menu's markup and
// pretending otherwise would force one of the two to change its DOM to suit
// the other. `getItems` is the seam. What the caller can no longer do is get
// the wrap-around, the tabindex bookkeeping, the invoker restore or the rescue
// subtly different from its sibling.
//
// THE DISABLED-ROW RULE MOVED UP WITH IT. `toggle-menu` excluded disabled rows
// because a policy-blocked row is inert and focusing it puts the user in a
// dead end with no way to act (P0-283). That is a property of roving focus in
// a menu, not of that one menu, so it is applied here for every caller --
// which is a real behaviour change for the context menu and the right one.

import { useCallback, useEffect, useRef, type RefObject } from 'react';

/** Whether focus is effectively nowhere, and so may be taken or restored. */
function focusIsUnowned(active: Element | null): boolean {
  return active === null || active === document.body || active === document.documentElement;
}

export interface RovingMenuFocus {
  /** The rows the arrows move through, in DOM (= visual) order. */
  getItems: () => HTMLElement[];
  /** Focus row `index`, wrapping in both directions, and update the tab order. */
  focusItem: (index: number) => void;
  /** Put exactly one row in the tab order. Call after a render replaces rows. */
  applyRovingTabIndex: () => void;
  /** ArrowUp/Down, Home/End and Tab, for the menu container's `onKeyDown`. */
  handleKeyDown: (e: React.KeyboardEvent) => void;
}

export interface RovingMenuFocusOptions {
  /** The menu root. Rows are looked up inside it. */
  containerRef: RefObject<HTMLElement | null>;
  /**
   * The CSS selector for a row, evaluated on every read.
   *
   * A FUNCTION, not a string, because `toggle-menu` changes it while the menu
   * is open: with a submenu showing, the arrows move through the SUBMENU's
   * rows and not the parent's. A string parameter would have forced that
   * caller to keep its own copy of everything below.
   */
  itemSelector: () => string;
  /**
   * Keys that change WHICH rows exist -- a submenu opening, a list arriving.
   *
   * On any change the hook re-runs the rescue. Separate from the
   * render-time re-apply below because "the rows were replaced" and
   * "React re-rendered" are different events with different correct
   * responses.
   */
  itemSetKeys?: readonly unknown[];
  // NOTE: there is deliberately NO "focus the first row when a submenu
  // opens" option here. That is the APG rule for a SUBMENU, and whether a
  // given state change counts as one opening is a fact about the caller's
  // state machine -- `toggle-menu` tracks a false->true transition per
  // submenu, and a change-detector in this hook would also fire when one
  // CLOSES, which is a behaviour change nobody asked for. The caller keeps
  // that policy and calls `focusItem(0)`; this hook keeps the mechanism.
  /** Tab dismisses the menu. See the note in `handleKeyDown`. */
  onDismiss: () => void;
}

export function useRovingMenuFocus(options: RovingMenuFocusOptions): RovingMenuFocus {
  const { containerRef, itemSelector, onDismiss } = options;
  const itemSetKeys = options.itemSetKeys ?? [];

  /**
   * The row focus is on, so the rescue can return to it rather than to row 0.
   *
   * Held in a ref rather than state: every reader of it runs inside an effect
   * or an event handler, and making it state would re-render the menu on every
   * arrow key for no visible change.
   */
  const activeIndexRef = useRef(0);

  // Read through refs so the callbacks below are stable across renders. A
  // caller passing an inline arrow for `itemSelector` -- which both of them do
  // -- would otherwise rebuild every callback and every effect on every
  // render, and the mount-only effect is the one that must not re-run.
  const selectorRef = useRef(itemSelector);
  selectorRef.current = itemSelector;
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  const getItems = useCallback((): HTMLElement[] => {
    const root = containerRef.current;
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>(selectorRef.current())).filter(
      // A disabled row is inert; focusing it is a dead end with no way to act.
      // P0-283 established this for the toggle menu and it is true of any menu.
      (el) => !(el as HTMLButtonElement).disabled,
    );
  }, [containerRef]);

  const applyRovingTabIndex = useCallback(() => {
    const items = getItems();
    if (items.length === 0) return;
    // Prefer the row that actually holds focus over the remembered index: if
    // the two disagree, the DOM is right and the memory is stale.
    const activeIdx = items.indexOf(document.activeElement as HTMLElement);
    const target = activeIdx >= 0 ? activeIdx : Math.min(activeIndexRef.current, items.length - 1);
    items.forEach((item, i) => {
      item.tabIndex = i === target ? 0 : -1;
    });
  }, [getItems]);

  const focusItem = useCallback(
    (index: number) => {
      const items = getItems();
      if (items.length === 0) return;
      const wrapped = ((index % items.length) + items.length) % items.length;
      activeIndexRef.current = wrapped;
      items[wrapped]?.focus();
      items.forEach((item, i) => {
        item.tabIndex = i === wrapped ? 0 : -1;
      });
    },
    [getItems],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const items = getItems();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLElement);
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          e.stopPropagation();
          focusItem(current + 1);
          break;
        case 'ArrowUp':
          e.preventDefault();
          e.stopPropagation();
          focusItem(current <= 0 ? items.length - 1 : current - 1);
          break;
        case 'Home':
          e.preventDefault();
          e.stopPropagation();
          focusItem(0);
          break;
        case 'End':
          e.preventDefault();
          e.stopPropagation();
          focusItem(items.length - 1);
          break;
        case 'Tab':
          // Both menus are portalled to the end of <body>, so there is nothing
          // sensible after them in the tab order. Tab dismisses rather than
          // escaping into browser chrome and leaving an open menu with no
          // focus owner; the unmount effect below puts focus back on the
          // invoker, which is where tabbing onward should continue from
          // (P3-448).
          e.preventDefault();
          e.stopPropagation();
          dismissRef.current();
          break;
        default:
          break;
      }
      // Enter and Space are deliberately NOT handled. Every row is a real
      // <button> that really holds focus, so the browser activates the row the
      // user can see. Re-implementing them here is what made the old `focused`
      // highlight and the actual activation two different things.
    },
    [getItems, focusItem],
  );

  // Take focus on open, give it back on close.
  //
  // WHY BOTH HALVES ARE REQUIRED, and why they fail differently. Taking focus
  // is what makes "the sidebar does not own this key" true of the DOM rather
  // than true by accident -- without it, no key the user presses reaches the
  // menu's handler at all, because the invoker is outside the portal. Giving
  // it back is a separate failure: a menu that closes leaving focus on <body>
  // hands the window-level handlers the keyboard again, because `<body>`
  // counts as an owner there (use-keyboard-navigation.ts). Removing either one
  // alone leaves a real bug.
  //
  // Restored ONLY when nothing else has claimed focus. Clicking a row closes
  // the menu, and clicking elsewhere closes it too; in the second case that
  // click's target legitimately holds focus and taking it back is worse than
  // not restoring.
  const invokerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    invokerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusItem(0);
    return () => {
      const invoker = invokerRef.current;
      if (invoker && invoker.isConnected && focusIsUnowned(document.activeElement)) {
        invoker.focus();
      }
    };
    // Mount/unmount only -- "on open" and "on close", not "on every render".
    // `focusItem` is stable by construction above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The row set changed: a submenu opened, or a list arrived mid-life. React
  // can drop the focused node when it does, and leaving focus on <body> is the
  // defect above.
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (active && root.contains(active)) return;
    if (!focusIsUnowned(active)) return;
    focusItem(activeIndexRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, focusItem, ...itemSetKeys]);

  // Re-applied after EVERY render, with no dependency array on purpose: React
  // replaces these buttons whenever a submenu toggles or a list arrives, and a
  // fresh <button> comes back with the default tab order -- which would put
  // every row in the tab sequence again.
  useEffect(() => {
    applyRovingTabIndex();
    const root = containerRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (active && root.contains(active)) return;
    if (!focusIsUnowned(active)) return;
    focusItem(activeIndexRef.current);
  });

  return { getItems, focusItem, applyRovingTabIndex, handleKeyDown };
}
