// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useRef } from 'react';

// ---------------------------------------------------------------------------
// Modal layer registry
//
// P0-91 / P3-148 / P3-49 are one bug wearing three coats: keyboard handlers
// attached to `document`/`window` that fire no matter what the user was
// actually looking at or aiming for.
//
//   P0-91  the tool-approval dialog bound Enter on `document`, so Enter typed
//          into the chat composer approved a shell command the user never
//          read. The dialog's own safety work — focus on Reject, focus trap,
//          aria-modal — was all defeated by that one line.
//   P3-148 the chat shortcut hook called preventDefault() on every Escape from
//          a document listener, which cancels the browser's own <dialog>
//          close request, so Escape stopped closing modals app-wide.
//   P3-49  Ctrl+K reached both the sidebar search and the command palette, so
//          the second press focused a field underneath the palette backdrop.
//
// The fix is not three patches. It is one rule with two halves:
//
//   1. A dialog owns its own keys. It must not reach out to `document` and
//      claim a key for the whole page.
//   2. A global handler must not act while a modal is open. It asks this
//      registry first.
//
// Nesting is real here (Settings opens the connectors overlay on top of
// itself), so this is a stack, not a boolean: only the topmost layer responds
// to Escape, and it stops propagation so the layer beneath it keeps its state.
// ---------------------------------------------------------------------------

type Listener = () => void;

let stack: number[] = [];
let nextLayerId = 1;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Register a new topmost modal layer. Returns its id. */
export function pushModalLayer(): number {
  const id = nextLayerId++;
  stack.push(id);
  emit();
  return id;
}

/** Remove a modal layer by id. Safe to call for an id already removed. */
export function popModalLayer(id: number): void {
  const index = stack.indexOf(id);
  if (index === -1) return;
  stack.splice(index, 1);
  emit();
}

/**
 * True while any modal is open.
 *
 * Global (document/window) keyboard handlers call this and return early. They
 * must return WITHOUT calling preventDefault — swallowing the key is what
 * broke Escape in the first place (P3-148).
 */
export function isModalOpen(): boolean {
  return stack.length > 0;
}

/** True if `id` is the topmost open layer. */
export function isTopModalLayer(id: number): boolean {
  return stack.length > 0 && stack[stack.length - 1] === id;
}

/** Number of open layers. Exposed for tests and diagnostics. */
export function modalLayerCount(): number {
  return stack.length;
}

export function subscribeModalLayers(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Test-only reset. Not called by application code — a layer that leaks in the
 * app is a bug we want to see, not paper over.
 */
export function __resetModalLayersForTest(): void {
  stack = [];
  emit();
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/**
 * Register a modal layer for as long as `isActive` is true.
 *
 * Returns `isTop()`, a stable function reporting whether this layer is the
 * topmost one. It is a getter rather than a value on purpose: callers use it
 * inside event handlers, where a stale render-time boolean would be wrong.
 */
export interface ModalLayerHandle {
  /** Whether this layer is currently the topmost open modal. */
  isTop: () => boolean;
}

export function useModalLayer(isActive: boolean): ModalLayerHandle {
  const idRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isActive) return;
    const id = pushModalLayer();
    idRef.current = id;
    return () => {
      popModalLayer(id);
      idRef.current = null;
    };
  }, [isActive]);

  const isTop = useCallback(
    () => idRef.current !== null && isTopModalLayer(idRef.current),
    [],
  );

  return { isTop };
}

/**
 * Escape-to-dismiss for a modal, owned by the modal itself.
 *
 * Bound to `document` rather than to a DOM subtree deliberately: P3-148
 * measured Escape dying on the sidebar dialogs the moment the user clicked the
 * preview pane, because those dialogs used a React `onKeyDown` on a div and
 * focus had moved to `body`. Dismissing is the fail-safe direction, so it
 * should work from anywhere -- but only when this modal is the topmost layer,
 * so a dialog stacked above gets the key instead.
 *
 * `layer` must be the modal's OWN layer -- the value returned by
 * `useFocusTrap`, or by `useModalLayer` for a native <dialog> that has no
 * trap. It is a parameter rather than something this hook allocates for
 * itself, because a modal that registered twice would sit at two depths in the
 * stack: template-picker deactivates its focus trap while the template editor
 * is open, and on the editor's close the re-pushed trap layer would land ABOVE
 * a separately-owned escape layer, leaving the picker's own Escape dead.
 * One modal, one layer.
 *
 * Nothing here binds a key that *commits* an action. Committing requires
 * activating a control inside the dialog.
 */
export function useModalEscape(
  isActive: boolean,
  onEscape: () => void,
  layer: ModalLayerHandle,
): void {
  const onEscapeRef = useRef(onEscape);
  // Written in an effect, not during render: react-hooks/refs forbids the latter,
  // and the keydown listener below only ever reads `.current` from an event
  // handler, so it always sees the value committed by the most recent render.
  useEffect(() => {
    onEscapeRef.current = onEscape;
  });
  const isTop = layer.isTop;

  useEffect(() => {
    if (!isActive) return;

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (!isTop()) return;
      e.preventDefault();
      e.stopPropagation();
      onEscapeRef.current();
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isActive, isTop]);
}
