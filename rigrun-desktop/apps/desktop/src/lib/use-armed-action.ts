// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A destructive action that asks twice, in the app, without a native dialog.
 *
 * WHY THIS EXISTS. Four destructive actions called `window.confirm`:
 * deleting a project, archiving a project, deleting a project document, and
 * deleting a model. In an Electron app a native modal is the wrong instrument
 * for three separate reasons, and the parity sweep hit all three:
 *
 *  1. It is not the product. It renders in the OS chrome, ignores the theme,
 *     cannot say anything the product knows, and cannot offer an Undo.
 *  2. It blocks the renderer completely. PARITY row 5.6 has been BLOCKED for
 *     the life of this audit because `window.confirm` at
 *     project-dashboard.tsx:122 freezes browser automation -- so the one
 *     destructive path in Projects has never been driven by any harness, which
 *     is the worst possible thing to leave untested.
 *  3. The product already had a better answer. The conversation row menu arms
 *     on the first press and confirms on the second, and that pattern is what
 *     this generalises rather than inventing a third convention.
 *
 * THE ACCESSIBLE NAME MUST NOT CHANGE, and that is not a detail.
 * `e2e/helpers/crawl.ts` documents FINISH.md P1-37 at length: the Account tab's
 * sign-out button rewrote its own aria-label when armed, so the armed control
 * hashed to a different key in the crawler's `tested` set, de-duplication broke,
 * the crawler pressed it twice inside the arming window and signed the session
 * out. P3-10 fixed the app side by keeping one accessible name. So this hook
 * hands back `armed` for the VISIBLE label and nothing else -- callers change
 * what a person reads and leave `aria-label` alone.
 *
 * IT DISARMS ITSELF. An armed destructive control left armed is a trap for the
 * next person to click near it, and a timer is also what makes the two presses
 * a deliberate pair rather than an accident of double-clicking.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/** How long an armed action stays armed. */
export const ARMED_WINDOW_MS = 4000;

export interface ArmedAction {
  /** True while the action is waiting for its second press. */
  armed: boolean;
  /**
   * Press it. Arms on the first call and runs `onConfirm` on the second.
   *
   * Returns what it did, so a caller can report it without re-deriving the
   * state it just changed.
   */
  press: () => 'armed' | 'confirmed';
  /** Put it back, e.g. when a menu closes or the row unmounts. */
  disarm: () => void;
}

export function useArmedAction(
  onConfirm: () => void,
  windowMs: number = ARMED_WINDOW_MS,
): ArmedAction {
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  // A component that unmounts while armed must not leave a timer behind that
  // calls setState on it afterwards.
  useEffect(() => clear, [clear]);

  const disarm = useCallback(() => {
    clear();
    setArmed(false);
  }, [clear]);

  const press = useCallback((): 'armed' | 'confirmed' => {
    if (armed) {
      clear();
      setArmed(false);
      onConfirm();
      return 'confirmed';
    }
    setArmed(true);
    clear();
    timer.current = setTimeout(() => {
      timer.current = null;
      setArmed(false);
    }, windowMs);
    return 'armed';
  }, [armed, clear, onConfirm, windowMs]);

  return { armed, press, disarm };
}

/**
 * The same two-step arm, for a LIST where each row has its own destructive
 * control.
 *
 * One `armed` boolean cannot serve a list: arming row three would light up
 * row five's label too. The armed TARGET is held instead, which is the shape
 * `use-keyboard-navigation.ts` already uses for its two-press Delete
 * (`pendingDeleteId`), so the sidebar and these panels now agree.
 *
 * Arming a different row disarms the previous one, because two armed
 * destructive controls on one screen is a worse trap than none.
 */
export interface ArmedTarget {
  /** The id currently armed, or null. */
  armedId: string | null;
  /** Press the control for `id`. Arms it, or runs `onConfirm(id)` if it was armed. */
  press: (id: string) => 'armed' | 'confirmed';
  disarm: () => void;
}

export function useArmedTarget(
  onConfirm: (id: string) => void,
  windowMs: number = ARMED_WINDOW_MS,
): ArmedTarget {
  const [armedId, setArmedId] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  useEffect(() => clear, [clear]);

  const disarm = useCallback(() => {
    clear();
    setArmedId(null);
  }, [clear]);

  const press = useCallback(
    (id: string): 'armed' | 'confirmed' => {
      if (armedId === id) {
        clear();
        setArmedId(null);
        onConfirm(id);
        return 'confirmed';
      }
      setArmedId(id);
      clear();
      timer.current = setTimeout(() => {
        timer.current = null;
        setArmedId(null);
      }, windowMs);
      return 'armed';
    },
    [armedId, clear, onConfirm, windowMs],
  );

  return { armedId, press, disarm };
}
