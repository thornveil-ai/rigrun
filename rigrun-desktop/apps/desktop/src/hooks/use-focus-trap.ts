// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef, type RefObject } from 'react';
import { useModalLayer } from './use-modal-layer';

/**
 * Focus trap hook for dialogs and modals.
 * Keeps Tab focus cycling within the container element when active, hides
 * everything outside it from assistive technology, and restores focus to the
 * previously focused element on deactivation.
 *
 * While active, the container is also registered as a modal layer. Every modal
 * in the app already calls this hook, which makes it the one place where "a
 * modal is open" becomes knowable to the global keyboard handlers that used to
 * fire straight through an open dialog (P0-91, P3-148, P3-49). The returned
 * `isTop()` reports whether this is the topmost layer.
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  isActive: boolean,
): { isTop: () => boolean } {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const layer = useModalLayer(isActive);

  useEffect(() => {
    if (!isActive) return;

    // Save currently focused element to restore later. This has to happen
    // BEFORE hideOutside(), because `inert` blurs whatever it encloses: after
    // the hide there is nothing left to read here but <body>.
    previousFocusRef.current = document.activeElement as HTMLElement | null;

    const container = containerRef.current;
    if (!container) return;

    const revealOutside = hideOutside(container);

    // Focus first focusable element
    // BUG FIX: Track the rAF ID so it can be cancelled on cleanup. Without this,
    // if the trap is deactivated quickly (before the next animation frame), the
    // rAF callback would fire and focus an element inside the now-closed dialog,
    // stealing focus from the restored element.
    const focusable = getFocusableElements(container);
    let rafId: number | undefined;
    if (focusable.length > 0) {
      rafId = requestAnimationFrame(() => focusable[0].focus());
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Tab' || !container) return;

      const elements = getFocusableElements(container);
      if (elements.length === 0) return;

      const first = elements[0];
      const last = elements[elements.length - 1];

      if (e.shiftKey) {
        // Shift+Tab: if at first element, wrap to last
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else {
        // Tab: if at last element, wrap to first
        if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
      }
      document.removeEventListener('keydown', handleKeyDown);
      // Before the focus restore, not after: the element about to be focused
      // is outside the dialog, and an element inside an `inert` subtree cannot
      // take focus.
      revealOutside();
      // Restore focus to previously focused element
      if (previousFocusRef.current && previousFocusRef.current.focus) {
        previousFocusRef.current.focus();
      }
    };
  }, [isActive, containerRef]);

  return layer;
}

// FINISH.md P3-120. Every entry excludes `tabindex="-1"`, and the last line
// always did. The first five did not, so a control deliberately taken OUT of
// the tab order still counted as the trap's first or last element -- and the
// trap uses those two to decide where Tab wraps and what gets focus when a
// dialog opens.
//
// It stopped being hypothetical when the Settings tablist got its roving tab
// stop: twelve of its thirteen tabs are `tabIndex={-1}` at any moment, and
// without this the dialog opened focused on whichever tab happened to be
// first in the DOM rather than on the selected one, and Shift+Tab wrapped to
// an element the browser will not Tab to.
//
// A `<li role="option" tabindex="-1">` was already handled, because an `li`
// only matched through the last entry. A `<button tabindex="-1">` was not.
const FOCUSABLE_SELECTOR = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
}

// ---------------------------------------------------------------------------
// FINISH.md P0-2602 — the other half of a modal, which this file did not have
// ---------------------------------------------------------------------------
//
// The Tab cycle above is a real trap and has been for a long time. It is also
// only half of what "modal" means, and the two halves are not the same thing:
//
//   KEYBOARD.   Tab and Shift+Tab move focus. The loop above catches them at
//               the ends and wraps. Solved, and solved well.
//   ASSISTIVE   A screen reader does NOT navigate with Tab. VoiceOver reads by
//   TECHNOLOGY  element with VO+arrow; NVDA and JAWS have a browse mode that
//               walks the whole document, plus a headings list, a links list
//               and a landmarks list built from everything on the page. None
//               of those go through `keydown`, so none of them ever reached
//               the handler above. Someone using a screen reader could open
//               Settings and read — and act on — the entire application behind
//               it, with no signal that a dialog was open at all.
//
// `role="dialog" aria-modal="true"` is widely believed to do this on its own.
// It does not: it describes the dialog, and removes nothing else from the
// tree. The ARIA specification's own note on aria-modal says authors must hide
// the content outside the modal, and the property exists because the technique
// below was being skipped.
//
// The technique: walk down from <body> along the path to the dialog and hide
// everything not on it, with `inert` (which takes the subtree out of the a11y
// tree, out of hit-testing and out of the tab order, and blurs anything
// focused inside it) and with `aria-hidden="true"` for assistive technology
// older than `inert`.
//
// THREE THINGS THIS HAS TO GET RIGHT, each a bug of its own if it does not:
//
//   1. NESTING. Settings opens the connectors overlay on top of itself, and
//      template-picker opens the template editor. The second dialog hides the
//      first — correctly — and when it closes, the first must come BACK. A
//      boolean cannot express that, so `hiddenElements` holds a refcount and
//      an element is restored only when the last trap holding it lets go.
//   2. WHAT WAS ALREADY THERE. Elements in this app carry their own
//      `aria-hidden`, including `AnimatedOverlay`'s explicit
//      `ariaHidden={false}`. The prior value is recorded per element and put
//      back exactly, the absent case included. A trap that leaves
//      `aria-hidden="true"` on an element that said `false` is a worse defect
//      than the one it was fixing.
//   3. LIVE REGIONS. `aria-hidden` is inherited and a descendant cannot cancel
//      it, so hiding the app root also silences the toast container inside it
//      — and toasts are how this app reports a failure that happened while a
//      dialog was open. `[data-rr-modal-exempt]` marks a subtree that stays
//      reachable, and the path down to it is kept open exactly as the path to
//      the dialog is. `components/Toast.tsx` carries the one marker.
//
// The backdrop needs no special case: in every modal here it is an ANCESTOR of
// the dialog, so it is on the path and is never hidden. That is also why
// click-outside-to-close still works — an inert backdrop would swallow it.

/** Elements this module has hidden, with a refcount and their prior state. */
const hiddenElements = new Map<
  Element,
  { count: number; hadInert: boolean; priorAriaHidden: string | null }
>();

/** Tags that are not rendered and not in the a11y tree; hiding them is noise. */
const NOT_RENDERED = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE']);

function hideElement(el: Element): void {
  const existing = hiddenElements.get(el);
  if (existing) {
    existing.count += 1;
    return;
  }
  hiddenElements.set(el, {
    count: 1,
    hadInert: el.hasAttribute('inert'),
    priorAriaHidden: el.getAttribute('aria-hidden'),
  });
  el.setAttribute('inert', '');
  el.setAttribute('aria-hidden', 'true');
}

function revealElement(el: Element): void {
  const existing = hiddenElements.get(el);
  if (!existing) return;
  existing.count -= 1;
  if (existing.count > 0) return;
  hiddenElements.delete(el);
  if (!existing.hadInert) el.removeAttribute('inert');
  if (existing.priorAriaHidden === null) {
    el.removeAttribute('aria-hidden');
  } else {
    el.setAttribute('aria-hidden', existing.priorAriaHidden);
  }
}

/**
 * Hide everything outside `container` from assistive technology and from the
 * tab order. Returns the function that puts it all back.
 *
 * Exported so a test can drive it without a component, and so a native
 * <dialog> that does not need the Tab cycle can still get this half.
 */
export function hideOutside(container: HTMLElement): () => void {
  const doc = container.ownerDocument;
  const body = doc.body;
  if (!body || !body.contains(container)) return () => {};

  // A dialog can be raised while another one is already open, and neither of
  // them portals — `tool-approval-dialog.tsx` and `ExportDialog.tsx` both
  // render where they sit in the tree. So this container may have mounted
  // INSIDE a subtree the earlier trap already made inert, and `inert` and
  // `aria-hidden` are both inherited: the new dialog would be unfocusable and
  // absent from the accessibility tree from the moment it appeared, which is a
  // worse failure than the one this whole mechanism exists to fix.
  //
  // (Found by `modal-keyboard-safety.test.tsx`, which raises a tool approval
  // over an open export dialog and could no longer find the approval dialog by
  // role — `getByRole` reads the accessibility tree, so it saw exactly what a
  // screen reader would have seen.)
  //
  // Lift those ancestors for the duration. Nothing else becomes reachable by
  // doing so: the walk below starts at <body> and re-hides everything that is
  // not on the path to this container, including the other children of the
  // subtree just lifted.
  const lifted: Element[] = [];
  for (let p = container.parentElement; p && p !== body; p = p.parentElement) {
    if (hiddenElements.has(p)) {
      p.removeAttribute('inert');
      p.removeAttribute('aria-hidden');
      lifted.push(p);
    }
  }

  // Nodes that must stay reachable: the dialog itself, and any opted-out
  // subtree such as the live region that announces toasts.
  const stop = new Set<Element>([container]);
  for (const exempt of Array.from(doc.querySelectorAll('[data-rr-modal-exempt]'))) {
    stop.add(exempt);
  }

  // Every strict ancestor of a stop node, up to <body>. These get walked
  // through rather than hidden.
  const onPath = new Set<Element>();
  for (const node of stop) {
    let parent = node.parentElement;
    while (parent && parent !== body) {
      onPath.add(parent);
      parent = parent.parentElement;
    }
  }

  const hidden: Element[] = [];
  const walk = (parent: Element): void => {
    for (const child of Array.from(parent.children)) {
      if (stop.has(child)) continue;
      if (onPath.has(child)) {
        walk(child);
        continue;
      }
      if (NOT_RENDERED.has(child.tagName)) continue;
      hideElement(child);
      hidden.push(child);
    }
  };
  walk(body);

  let revealed = false;
  return () => {
    if (revealed) return;
    revealed = true;
    for (const el of hidden) revealElement(el);
    // Put back what was lifted, but only where the trap that owns it is still
    // holding it. If the outer dialog closed first, its own cleanup has already
    // restored the element's prior state and re-hiding it here would strand it.
    for (const el of lifted) {
      if (hiddenElements.has(el)) {
        el.setAttribute('inert', '');
        el.setAttribute('aria-hidden', 'true');
      }
    }
  };
}

/**
 * Test-only reset. The refcount map is module state, and a test that mounts
 * two traps must not inherit the first one's bookkeeping. Application code
 * never calls it — a leak in the app is a bug we want to see rather than paper
 * over, which is the rule `__resetModalLayersForTest` already states next door.
 */
export function __resetHiddenElementsForTest(): void {
  for (const el of Array.from(hiddenElements.keys())) {
    el.removeAttribute('inert');
    el.removeAttribute('aria-hidden');
  }
  hiddenElements.clear();
}
